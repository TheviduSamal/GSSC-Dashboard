"use strict";
/*
|--------------------------------------------------------------------------
| QAT Netlify Serverless API  (direct Grafana / BigQuery, NO Render server)
|--------------------------------------------------------------------------
| Routes (use /api/<route> via netlify.toml redirect):
|   health | diag | team-leaders | staff-ids | staff-lookup | project-task-lookup
|   denominator-lookup | cancellation-columns
|   fetch-all[?shift_sup=&team_leader=&tl_names=&mode=staff&staff_ids=&date=]
|   fetch[?tl_name= | staff_id=&date=]
|   fetch-filtered?project=&task=&date=
|   fetch-outflow[?range=yesterday|day_before|last_week | from=&to= | date=]
|   fetch-cancellation[?staff_ids=&date=]
|   queue-monitor | queue-monitor/status | queue-monitor/refresh
|   planning (GET/POST/DELETE) | planning-fetch
|   tl-hourly | staff | filtered | outflow | queue | cancellation  (stored Firebase data)
|
| Add  ?debug=1  to any call to see per-step timings in the response.
| /api/diag tests every dependency (Grafana login, sheets, BigQuery, Firebase).
|
| IMPORTANT: this function ALWAYS answers before the platform timeout kills it
| (JSON 504 instead of an opaque 502). Budget = FUNCTION_BUDGET_MS.
|--------------------------------------------------------------------------
*/
const crypto = require("crypto");
const env = process.env;

/* ----------------------------- CONFIG ----------------------------- */
const FIREBASE_URL = env.FIREBASE_URL || "https://qat-output-default-rtdb.firebaseio.com";
const FB = {
  tl: env.TL_FIREBASE_URL || `${FIREBASE_URL}/TL%20Hourly.json`,
  staff: env.STAFF_FIREBASE_URL || `${FIREBASE_URL}/QAT2%20Output.json`,
  filtered: env.FILTERED_FIREBASE_URL || `${FIREBASE_URL}/qat_filtered.json`,
  planning: env.PLANNING_FIREBASE_URL || `${FIREBASE_URL}/planning.json`,
  outflow: env.OUTFLOW_FIREBASE_URL || "https://projectgap-4b7d9-default-rtdb.firebaseio.com/project-gaps.json",
  queue: env.QUEUE_FIREBASE_URL || "https://thevindu-8fe8b-default-rtdb.firebaseio.com/queue_monitor.json",
  cancellation: env.CANCELLATION_FIREBASE_URL || "https://cancellation-7294a-default-rtdb.firebaseio.com/qat_cancelation_data.json",
  serverProjects: env.SERVER_PROJECTS_URL || `${FIREBASE_URL}/Server%20Projects.json`,
};

const GRAFANA_HOST = "https://monitor-public.trax-cloud.com";
const QUERY_URL = `${GRAFANA_HOST}/api/datasources/proxy/133/bigquery/v2/projects/trax-ortal-prod/queries`;
const RENDER_URL = `${GRAFANA_HOST}/api/datasources/proxy/29/render`;
const GRAFANA_USER = env.GRAFANA_USER || "gss.kurunegala@gssintl.biz";
const GRAFANA_PASS = env.GRAFANA_PASS || "Gssk@2021";

const STAFF_SHEET_URL = env.STAFF_SHEET_URL ||
  "https://docs.google.com/spreadsheets/d/e/2PACX-1vTcJSktGEdHycbjqLx-YD7-V1DUCH462h64XxaiuyKv9iK6n2FXgh6VAYvFEkS83DI76b2HJfppeuzd/pub?gid=1860286382&output=csv";
const PROJECT_TASK_SHEET_URL = () =>
  (env.PROJECT_TASK_SHEET_URL ||
    "https://docs.google.com/spreadsheets/d/e/2PACX-1vTcJSktGEdHycbjqLx-YD7-V1DUCH462h64XxaiuyKv9iK6n2FXgh6VAYvFEkS83DI76b2HJfppeuzd/pub?gid=822634964&output=csv") +
  `&_=${Date.now()}`;

const TEAM_LEADERS = ["G26658-OTL", "G25883-OTL", "G22371-OTL", "G23179-OTL"];

const STAFF_QUERY_CHUNK = Number(env.STAFF_QUERY_CHUNK ?? 400);
const CACHE_MS = Number(env.SHEET_CACHE_SEC ?? 300) * 1000;
const OUTFLOW_MAX_RANGE_DAYS = Number(env.OUTFLOW_MAX_RANGE_DAYS ?? 92);
const OUTFLOW_CACHE_SEC = Number(env.OUTFLOW_CACHE_SEC ?? 10);
const PREVIOUS_WEEK_MODE = (env.PREVIOUS_WEEK_MODE || "calendar").toLowerCase();
const QUEUE_CONCURRENCY = Math.max(1, Number(env.QUEUE_CONCURRENCY ?? 8) || 8);
const QUEUE_PROJECTS_CACHE_SEC = Number(env.QUEUE_PROJECTS_CACHE_SEC ?? 30);

/*
 Time budget (ms) for one request. Netlify sync functions: 10s by default in production
 (26s if the extended timeout is enabled for your site), 30s in `netlify dev`.
 Keep the budget a little BELOW the platform limit so we can answer with JSON.
*/
const IS_DEV = env.NETLIFY_DEV === "true" || env.NETLIFY_LOCAL === "true";
const DEFAULT_BUDGET = Number(env.FUNCTION_BUDGET_MS ?? (IS_DEV ? 28000 : 9000));
const SCHEDULED_BUDGET = Number(env.SCHEDULED_BUDGET_MS ?? 27000); // scheduled functions get 30s
let BUDGET = DEFAULT_BUDGET;

const CANCEL_TABLE = "trax-retail.backoffice.qat_cancelation_data";
const CANCEL_STAFF_COLUMN = env.CANCEL_STAFF_COLUMN || "user";
const CANCEL_DATE_COLUMN = env.CANCEL_DATE_COLUMN || "timestamp";
const COLUMN_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const ALLOWED_ORIGIN = env.ALLOWED_ORIGIN || "*";
const baseHeaders = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "access-control-allow-origin": ALLOWED_ORIGIN,
  "access-control-allow-methods": "GET,POST,DELETE,OPTIONS",
  "access-control-allow-headers": "Content-Type,Authorization",
};

/* ----------------------------- TIMING / DEBUG ----------------------------- */
let T0 = Date.now();
let DEBUG_ON = false;
let steps = [];
const running = [];

const budgetLeft = () => BUDGET - (Date.now() - T0);
// clamp a network timeout so it never outlives the remaining budget
const cap = (ms, reserve = 300) => Math.max(1000, Math.min(ms, budgetLeft() - reserve));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function timed(name, fn) {
  const t = Date.now();
  running.push(name);
  try {
    const r = await fn();
    steps.push(`${name}: ${Date.now() - t}ms`);
    console.log(`[${name}] ${Date.now() - t}ms`);
    return r;
  } catch (e) {
    steps.push(`${name}: FAILED after ${Date.now() - t}ms - ${e.message}`);
    console.error(`[${name}] FAILED after ${Date.now() - t}ms: ${e.message}`);
    throw e;
  } finally {
    const i = running.indexOf(name);
    if (i >= 0) running.splice(i, 1);
  }
}

const reply = (statusCode, body) => ({
  statusCode,
  headers: baseHeaders,
  body: JSON.stringify(DEBUG_ON ? { ...body, debug: { elapsed_ms: Date.now() - T0, budget_ms: BUDGET, steps } } : body),
});

/* ----------------------------- UTIL ----------------------------- */
async function runPool(items, limit, worker) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      await worker(items[i], i);
    }
  });
  await Promise.all(runners);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function parseYMD(raw) {
  const s = raw ? String(raw).trim() : "";
  if (!s || !DATE_RE.test(s)) return null;
  const [y, m, d] = s.split("-").map(Number);
  const c = new Date(Date.UTC(y, m - 1, d));
  if (c.getUTCFullYear() !== y || c.getUTCMonth() !== m - 1 || c.getUTCDate() !== d) return null;
  return s;
}
const parseDateParam = (q) => parseYMD(q && q.date);

function parseIdsParam(q) {
  const raw = q.staff_ids || q.staff_id || q.tl_names || q.tl_name;
  if (!raw) return [];
  return String(raw).split(",").map((s) => s.trim()).filter(Boolean);
}

/* ----------------------------- AUTH ----------------------------- */
const safeEq = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
function authorized(event) {
  if (!env.AUTH_USER && !env.AUTH_PASS) return true; // set both in Netlify env to protect the API
  const h = event.headers?.authorization || event.headers?.Authorization || "";
  if (!h.startsWith("Basic ")) return false;
  let raw = "";
  try { raw = Buffer.from(h.slice(6), "base64").toString(); } catch {}
  const i = raw.indexOf(":");
  if (i < 0) return false;
  return safeEq(raw.slice(0, i), env.AUTH_USER || "") && safeEq(raw.slice(i + 1), env.AUTH_PASS || "");
}

/* ----------------------------- FIREBASE ----------------------------- */
async function fb(url, method = "GET", body, timeout = 30000) {
  return timed(`firebase-${method}`, async () => {
    const target = new URL(url);
    if (env.FIREBASE_DATABASE_SECRET) target.searchParams.set("auth", env.FIREBASE_DATABASE_SECRET);
    const res = await fetch(target, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(cap(timeout, 200)),
    });
    const txt = await res.text();
    if (!res.ok) throw new Error(`Firebase returned ${res.status}: ${txt.slice(0, 300)}`);
    return txt ? JSON.parse(txt) : null;
  });
}
const fbChild = (url, id) => url.replace(/\.json(?:\?.*)?$/, "/" + encodeURIComponent(id) + ".json");
const fbKey = (s) => String(s || "UNASSIGNED").trim().replace(/[.$#\[\]\/]/g, "_") || "UNASSIGNED";

// Saving to Firebase must never break the data response
async function safeSave(fn) {
  if (budgetLeft() < 2500) return { saved: false, reason: "skipped: not enough time budget left" };
  try { await fn(); return { saved: true }; }
  catch (e) { console.error("Firebase save failed:", e.message); return { saved: false, reason: e.message }; }
}
const saveInfo = (s) => ({ saved_to_firebase: s.saved, ...(s.saved ? {} : { firebase_error: s.reason }) });

/* ----------------------------- GRAFANA SESSION ----------------------------- */
let gSession = null;
let gLogin = null;

async function loginToGrafana() {
  return timed("grafana-login", async () => {
    const res = await fetch(`${GRAFANA_HOST}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ user: GRAFANA_USER, password: GRAFANA_PASS }),
      redirect: "manual",
      signal: AbortSignal.timeout(cap(15000)),
    });
    const cookies = typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") || ""];
    for (const c of cookies) {
      const m = /grafana_session=([^;]+)/.exec(c || "");
      if (m) return m[1];
    }
    throw new Error(`Grafana login failed (status ${res.status}) - check GRAFANA_USER / GRAFANA_PASS`);
  });
}

async function getSession() {
  if (gSession) return gSession;
  if (!gLogin) gLogin = loginToGrafana().then((s) => (gSession = s)).finally(() => { gLogin = null; });
  return gLogin;
}

async function gFetch(url, { method = "GET", body, form = false, timeout = 20000 } = {}, retry = 0) {
  const used = await getSession();
  const res = await fetch(url, {
    method,
    headers: {
      "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json",
      Cookie: `grafana_session=${used}`,
    },
    body: body === undefined ? undefined : (form ? body : JSON.stringify(body)),
    signal: AbortSignal.timeout(cap(timeout)),
  });
  if ((res.status === 401 || res.status === 403) && retry < 2) {
    if (gSession === used) gSession = null;
    return gFetch(url, { method, body, form, timeout }, retry + 1);
  }
  return res;
}

async function gJson(url, opts) {
  const res = await gFetch(url, opts);
  const txt = await res.text();
  if (!res.ok) {
    let msg = txt.slice(0, 300);
    try { msg = JSON.parse(txt).error?.message || msg; } catch {}
    throw new Error(`Grafana/BigQuery ${res.status}: ${msg}`);
  }
  return JSON.parse(txt);
}

/* ----------------------------- BIGQUERY ----------------------------- */
const toObjs = (r) => {
  if (!r.rows) return [];
  const fields = r.schema.fields.map((f) => f.name);
  return r.rows.map((row) => {
    const o = {};
    row.f.forEach((c, i) => { o[fields[i]] = c.v; });
    return o;
  });
};
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// Runs a query, waits for completion, follows all pages -> array of raw row objects
async function bq(query, maxPages = 100, label = "bigquery") {
  return timed(label, async () => {
    const waitMs = clamp(budgetLeft() - 2500, 1000, 10000);
    let result = await gJson(QUERY_URL, { method: "POST", body: { ...query, timeoutMs: waitMs }, timeout: waitMs + 5000 });
    const { jobId, location } = result.jobReference;
    const resultUrl = `${QUERY_URL}/${jobId}?location=${location}`;

    while (!result.jobComplete) {
      if (budgetLeft() < 1500) throw new Error("BigQuery job not finished within the time budget");
      await sleep(500);
      const w = clamp(budgetLeft() - 1500, 500, 8000);
      result = await gJson(`${resultUrl}&timeoutMs=${w}`, { timeout: w + 4000 });
    }

    let rows = toObjs(result);
    let pageToken = result.pageToken;
    let pages = 1;
    while (pageToken && pages < maxPages) {
      if (budgetLeft() < 1500) throw new Error("Too many result pages for the time budget");
      result = await gJson(`${resultUrl}&pageToken=${encodeURIComponent(pageToken)}`);
      rows = rows.concat(toObjs(result));
      pageToken = result.pageToken;
      pages++;
    }
    return rows;
  });
}

/* ----------------------------- SQL HELPERS ----------------------------- */
const sqlEscape = (v) => String(v).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
const normalizeIdSql = (v) => sqlEscape(String(v).trim().toUpperCase());

function buildIdMatchSql(column, value) {
  const id = normalizeIdSql(value);
  const col = `UPPER(TRIM(${column}))`;
  return `(${col} = '${id}' OR STARTS_WITH(${col}, '${id}-'))`;
}
function buildIdListMatchSql(column, ids) {
  const list = ids.map((id) => `'${normalizeIdSql(id)}'`).join(", ");
  return `UPPER(TRIM(${column})) IN UNNEST([${list}])`;
}
function buildDateRangeClause(dateStr) {
  if (dateStr) {
    return `event_timestamp BETWEEN TIMESTAMP('${dateStr} 00:00:00') AND TIMESTAMP('${dateStr} 23:59:59.999999')`;
  }
  return `event_timestamp BETWEEN TIMESTAMP_TRUNC(CURRENT_TIMESTAMP(), DAY) AND CURRENT_TIMESTAMP()`;
}

const HOURLY_SELECT = `
      SELECT
        TIMESTAMP_TRUNC(event_timestamp, HOUR) AS timestamp,
        project_name,
        task_name,
        staff_id,
        template_name,
        SUM(
          CASE
            WHEN LOWER(TRIM(task_name)) = 'stitching' THEN number_of_probes
            ELSE count
          END
        ) AS value
      FROM \`trax-retail.backoffice.tl_hourly_report\``;

function hourlyQuery(dateStr, extraWhere) {
  return {
    query: `#standardSQL${HOURLY_SELECT}
      WHERE
        ${buildDateRangeClause(dateStr)}
        AND task_name    IS NOT NULL
        AND project_name IS NOT NULL
        AND ${extraWhere}
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY timestamp`,
    useLegacySql: false,
  };
}
const buildQueryByTeamLeader = (tl, d) => hourlyQuery(d, buildIdMatchSql("team_leader_staff_id", tl));
const buildQueryByStaffIdList = (ids, d) => hourlyQuery(d, buildIdListMatchSql("staff_id", ids));
const buildQueryByStaffId = (id, d) => hourlyQuery(d, buildIdMatchSql("staff_id", id));

function buildQueryByProjectTask(project, tasks, dateStr) {
  const taskList = (Array.isArray(tasks) ? tasks : [tasks])
    .map((t) => `'${sqlEscape(String(t).trim().toLowerCase())}'`)
    .join(", ");
  return {
    query: `#standardSQL
      SELECT
        TIMESTAMP_TRUNC(event_timestamp, HOUR) AS timestamp,
        project_name,
        task_name,
        staff_id,
        template_name,
        SUM(count) AS value
      FROM \`trax-retail.backoffice.tl_hourly_report\`
      WHERE
        ${buildDateRangeClause(dateStr)}
        AND task_name IS NOT NULL
        AND LOWER(TRIM(project_name)) = '${sqlEscape(String(project).trim().toLowerCase())}'
        AND LOWER(TRIM(task_name)) IN UNNEST([${taskList}])
      GROUP BY 1, 2, 3, 4, 5
      ORDER BY timestamp`,
    useLegacySql: false,
  };
}

function buildQueryOutflow(fromStr, toStr) {
  let dateClause;
  if (fromStr && toStr) {
    dateClause = fromStr === toStr
      ? `DATE(event_timestamp) = DATE('${fromStr}')`
      : `DATE(event_timestamp) BETWEEN DATE('${fromStr}') AND DATE('${toStr}')`;
  } else {
    dateClause = `DATE(event_timestamp) = CURRENT_DATE()`;
  }
  return {
    query: `#standardSQL
      SELECT project_name, task_name, center, SUM(count) AS value
      FROM \`trax-retail.backoffice.560_project_outflow\`
      WHERE ${dateClause}
      GROUP BY 1, 2, 3
      ORDER BY value DESC`,
    useLegacySql: false,
  };
}

function buildQueryCancellation(staffIds, dateStr) {
  if (!COLUMN_NAME_RE.test(CANCEL_STAFF_COLUMN) || !COLUMN_NAME_RE.test(CANCEL_DATE_COLUMN)) {
    throw new Error("Invalid CANCEL_STAFF_COLUMN / CANCEL_DATE_COLUMN");
  }
  const conditions = [];
  if (staffIds && staffIds.length) {
    const clauses = staffIds.map((id) => buildIdMatchSql("`" + CANCEL_STAFF_COLUMN + "`", id));
    conditions.push(`(${clauses.join(" OR ")})`);
  }
  if (dateStr) conditions.push(`DATE(\`${CANCEL_DATE_COLUMN}\`) = DATE('${dateStr}')`);
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  return {
    query: `#standardSQL\nSELECT * FROM \`${CANCEL_TABLE}\` ${where} ORDER BY \`${CANCEL_DATE_COLUMN}\``,
    useLegacySql: false,
  };
}

/* ----------------------------- ROW PROCESSING ----------------------------- */
const normKey = (s) => (s || "").toLowerCase().trim().replace(/\s+/g, " ");

const UF_PRIORITY_PROJECTS = new Set([
  "batru",
  "diageopl", "diageoes", "diageopebac", "diageoromania", "aneuae",
  "rjreynoldsus", "diageomx", "diageobenelux", "diageoga", "diageoza",
  "diageoug", "diageoca", "diageouk", "diageoit", "diageoco", "diageotz",
  "frucorau", "diageogr", "diageoin", "diageoie", "diageoar", "diageoke",
  "diageostr", "diageogtr",
].map(normKey));

const TEMPLATE_NAME_TASKS = new Set([
  "voting_engine", "offline_validation", "voting", "validation", "offline_voting",
]);

function processStaffRows(objs) {
  return objs
    .filter((o) => {
      const s = String(o.staff_id || "").trim().toLowerCase();
      return s !== "" && s !== "auto_stitch";
    })
    .map((o) => {
      const row = {
        timestamp: o.timestamp || "",
        project_name: o.project_name || "",
        task_name: o.task_name || "",
        staff_id: o.staff_id || "",
        value: Number(o.value || 0),
      };
      const isPges = normKey(o.project_name) === "pges";
      const isUF = UF_PRIORITY_PROJECTS.has(normKey(o.project_name));
      if ((TEMPLATE_NAME_TASKS.has(normKey(o.task_name)) || isPges || isUF) && o.template_name) {
        row.template_name = o.template_name;
      }
      return row;
    });
}

const processOutflowRows = (objs) => objs.map((o) => ({
  project: o.project_name || "N/A",
  task: o.task_name || "N/A",
  center: o.center || "N/A",
  value: Number(o.value || 0),
}));

/* ----------------------------- CSV ----------------------------- */
// keepSparse=true keeps lines like ",,," (only truly blank lines are dropped)
function parseCsvRows(csv, keepSparse = false) {
  const rows = [];
  const text = String(csv || "").replace(/^\uFEFF/, "");
  const keep = (r) => (keepSparse ? (r.length > 1 || r[0] !== "") : r.some((c) => c !== ""));
  let row = [], cell = "", inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else inQuotes = false;
      } else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ",") { row.push(cell.trim()); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim()); cell = "";
      if (keep(row)) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell.trim());
  if (keep(row)) rows.push(row);
  return rows;
}

async function fetchText(url, label = "sheet") {
  return timed(label, async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(cap(12000)) });
    if (!r.ok) throw new Error(`Sheet fetch failed: ${r.status}`);
    return r.text();
  });
}

/* ----------------------------- DENOMINATORS ----------------------------- */
const TASK_EQUIV_GROUPS = {
  voting: ["voting", "offline_voting"],
  offline_voting: ["voting", "offline_voting"],
  validation: ["validation", "offline_validation"],
  offline_validation: ["validation", "offline_validation"],
};
const taskEquivalents = (task) => { const t = normKey(task); return TASK_EQUIV_GROUPS[t] || [t]; };
const ufKey = (p, t, s) => `${normKey(p)}||${normKey(t)}||${normKey(s)}`;
const NON_TASK_HEADERS = new Set(["vlookup", "region"]);
const UF_COL_PROJECT = 26, UF_COL_TASK = 27, UF_COL_SUBTASK = 28, UF_COL_DENOMINATOR = 29;

const emptyDenoms = () => ({ byProjectTask: {}, byGID: {}, rows: [], uf: {}, ufRowsByProject: {} });
let denomCache = { data: null, ts: 0 };
let denomInflight = null;

async function fetchDenominatorSheet() {
  try {
    const csv = await fetchText(PROJECT_TASK_SHEET_URL(), "denominator-sheet");
    const lines = parseCsvRows(csv, true);
    if (lines.length < 3) return emptyDenoms();

    const headerCells = lines[1];
    let mainTableEnd = headerCells.length;
    for (let c = 1; c < headerCells.length; c++) {
      const h = normKey(headerCells[c]);
      if (!h || NON_TASK_HEADERS.has(h)) { mainTableEnd = c; break; }
    }
    const taskNames = headerCells.slice(1, mainTableEnd).map(normKey);
    const map = emptyDenoms();

    for (let i = 2; i < lines.length; i++) {
      const cells = lines[i];
      const project = normKey(cells[0] || "");
      if (project) {
        for (let j = 1; j <= taskNames.length; j++) {
          const taskName = taskNames[j - 1];
          if (!taskName) continue;
          const raw = (cells[j] || "").trim();
          if (!raw || raw === "-") continue;
          const d = parseFloat(raw);
          if (isNaN(d)) continue;
          map.byProjectTask[`${project}||${taskName}`] = d;
          map.rows.push({ project, task: taskName, denominator: d });
        }
      }
      const ufP = (cells[UF_COL_PROJECT] || "").trim();
      const ufT = (cells[UF_COL_TASK] || "").trim();
      const ufS = (cells[UF_COL_SUBTASK] || "").trim();
      const ufD = (cells[UF_COL_DENOMINATOR] || "").trim();
      if (ufP && ufT && ufS && ufD && ufD !== "-") {
        const d = parseFloat(ufD);
        if (!isNaN(d)) {
          const np = normKey(ufP);
          map.uf[ufKey(ufP, ufT, ufS)] = d;
          (map.ufRowsByProject[np] = map.ufRowsByProject[np] || []).push({ task: normKey(ufT), subtask: normKey(ufS), denominator: d });
        }
      }
    }
    return map;
  } catch (err) {
    console.error("Failed to fetch denominator sheet:", err.message);
    return emptyDenoms();
  }
}

async function getDenominatorData(force = false) {
  if (!force && denomCache.data && Date.now() - denomCache.ts < CACHE_MS) return denomCache.data;
  if (!denomInflight) {
    denomInflight = fetchDenominatorSheet()
      .then((data) => {
        if (Object.keys(data.byProjectTask).length || Object.keys(data.uf).length) denomCache = { data, ts: Date.now() };
        return data;
      })
      .finally(() => { denomInflight = null; });
  }
  return denomInflight;
}

const TASK_FALLBACK_035 = new Set([
  "offline_posm", "posm_masking", "posm_voting", "stitching", "stitching_edit",
  "scene_recognition", "scene_recognition_edit", "validation_warm_up",
]);
const TASK_FALLBACK_1 = new Set([
  "category_expert", "voting_engine", "masking", "masking_engine", "masking_menu_items",
  "masking_price_labels", "offline_pricing", "pricing_voting", "special_masking",
  "validation", "validation_edit", "offline_validation", "voting", "offline_voting",
]);
const taskFallback = (t) => (TASK_FALLBACK_035.has(t) ? 0.35 : TASK_FALLBACK_1.has(t) ? 1 : 0);

function findUFDenominator(project, task, byProject) {
  const rows = byProject[normKey(project)];
  if (!rows || !rows.length) return undefined;
  const nt = normKey(task);
  const eq = new Set(taskEquivalents(task));
  let exactMenu, exactAny, equivMenu, equivAny;
  for (const r of rows) {
    if (r.task === nt) {
      if (r.subtask === "menu") exactMenu = r.denominator;
      else if (exactAny === undefined) exactAny = r.denominator;
    } else if (eq.has(r.task)) {
      if (r.subtask === "menu") equivMenu = r.denominator;
      else if (equivAny === undefined) equivAny = r.denominator;
    }
  }
  return exactMenu ?? exactAny ?? equivMenu ?? equivAny;
}
function findUFDenominatorBySubtask(project, task, subtask, byProject) {
  const rows = byProject[normKey(project)];
  if (!rows || !rows.length) return undefined;
  const nt = normKey(task), ns = normKey(subtask);
  const eq = new Set(taskEquivalents(task));
  let exact, equiv;
  for (const r of rows) {
    if (r.subtask !== ns) continue;
    if (r.task === nt) exact = r.denominator;
    else if (eq.has(r.task) && equiv === undefined) equiv = r.denominator;
  }
  return exact !== undefined ? exact : equiv;
}
function findUFDenominatorByTaskAsSubtask(project, task, byProject) {
  const rows = byProject[normKey(project)];
  if (!rows || !rows.length) return undefined;
  const nt = normKey(task);
  const eq = new Set(taskEquivalents(task));
  let exact, equiv;
  for (const r of rows) {
    if (r.subtask === nt) exact = r.denominator;
    else if (eq.has(r.subtask) && equiv === undefined) equiv = r.denominator;
  }
  return exact !== undefined ? exact : equiv;
}

function lookupDenominator(project, task, data, templateName) {
  const np = normKey(project), nt = normKey(task);
  const byProject = data.ufRowsByProject || {};

  if (np === "pges") {
    const sub = normKey(templateName).includes("display") ? "Repair Only" : "Repair & Attribute";
    const v = findUFDenominatorBySubtask(np, nt, sub, byProject);
    if (v !== undefined) return v;
  } else if (UF_PRIORITY_PROJECTS.has(np)) {
    const tn = normKey(templateName);
    let uiSub = null;
    if (tn.includes("menu")) uiSub = "Menu";
    else if (tn.includes("posm")) uiSub = "offline_posm";
    if (uiSub) {
      const v = findUFDenominatorBySubtask(np, nt, uiSub, byProject);
      if (v !== undefined) return v;
    } else {
      const v = findUFDenominatorByTaskAsSubtask(np, nt, byProject);
      if (v !== undefined) return v;
    }
    const v = findUFDenominator(np, nt, byProject);
    if (v !== undefined) return v;
  }
  const exact = data.byProjectTask[`${np}||${nt}`];
  return exact !== undefined ? exact : taskFallback(nt);
}

function enrichRows(rows, data) {
  return rows.map((row) => {
    const denominator = lookupDenominator(row.project_name, row.task_name, data, row.template_name);
    return { ...row, denominator, wd: row.value * denominator, count: row.value };
  });
}

/* ----------------------------- STAFF ROSTER ----------------------------- */
const idKeyOf = (s) => String(s ?? "").replace(/[\u200B-\u200D\uFEFF]/g, "").trim().toUpperCase();
const lowerTrim = (s) => String(s ?? "").toLowerCase().trim();

function parseRosterCsv(csv) {
  const lines = parseCsvRows(csv);
  if (lines.length < 2) return [];
  const headers = lines[0].map((h) => h.toLowerCase().trim());
  const idIdx = headers.findIndex((h) => h === "qat id" || h === "gid" || h.includes("qat id") || (h.includes("staff") && h.includes("id")));
  const nameIdx = headers.findIndex((h) => h === "name");
  const shiftIdx = (() => {
    const e = headers.findIndex((h) => h === "shift sup");
    return e !== -1 ? e : headers.findIndex((h) => h.includes("shift sup"));
  })();
  const tlIdx = headers.findIndex((h) => h === "teamlead" || h === "team lead" || h === "team_lead" || h === "tl");
  if (idIdx < 0) return [];

  const entries = [], seen = new Set();
  for (let i = 1; i < lines.length; i++) {
    const c = lines[i];
    const id = String(c[idIdx] ?? "").replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
    if (!id) continue;
    const key = idKeyOf(id);
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({
      id, key,
      name: nameIdx >= 0 ? (c[nameIdx] || "").trim() : "",
      shiftSup: shiftIdx >= 0 ? (c[shiftIdx] || "").trim() : "",
      tl: tlIdx >= 0 ? (c[tlIdx] || "").trim() : "",
    });
  }
  return entries;
}

let rosterCache = { data: null, ts: 0 };
async function getStaffRoster(force = false) {
  if (!force && rosterCache.data && Date.now() - rosterCache.ts < CACHE_MS) return rosterCache.data;
  const data = parseRosterCsv(await fetchText(STAFF_SHEET_URL, "staff-sheet"));
  rosterCache = { data, ts: Date.now() };
  return data;
}
async function safeRoster() {
  try { return await getStaffRoster(); } catch (e) { console.error("Roster load failed:", e.message); return null; }
}

function buildScopeFromRoster(roster, { shiftSup, teamLeader }) {
  const ss = lowerTrim(shiftSup), tlWanted = lowerTrim(teamLeader);
  const useShift = ss && ss !== "all";
  const scope = new Map();
  for (const e of roster) {
    if (useShift && lowerTrim(e.shiftSup) !== ss) continue;
    if (tlWanted && lowerTrim(e.tl) !== tlWanted) continue;
    const tl = e.tl || "UNASSIGNED";
    if (!scope.has(tl)) scope.set(tl, []);
    scope.get(tl).push(e.id);
  }
  return scope;
}
function buildScopeForTLs(roster, tlList) {
  const wanted = new Map(tlList.map((t) => [lowerTrim(t), t]));
  const scope = new Map();
  for (const e of roster) {
    const hit = wanted.get(lowerTrim(e.tl));
    if (!hit) continue;
    if (!scope.has(hit)) scope.set(hit, []);
    scope.get(hit).push(e.id);
  }
  return scope;
}

/* ----------------------------- MODE 1: TL HOURLY ----------------------------- */
async function fetchByScopeMap(scopeMap, dateStr) {
  const staffToTL = new Map();
  const allIds = [];
  for (const [tl, ids] of scopeMap) {
    for (const id of ids) {
      const k = idKeyOf(id);
      if (staffToTL.has(k)) continue;
      staffToTL.set(k, tl);
      allIds.push(id);
    }
  }
  const rowsByTL = new Map(Array.from(scopeMap.keys()).map((tl) => [tl, []]));

  if (allIds.length) {
    const chunks = [];
    for (let i = 0; i < allIds.length; i += STAFF_QUERY_CHUNK) chunks.push(allIds.slice(i, i + STAFF_QUERY_CHUNK));
    const chunkRows = new Array(chunks.length);
    // denominators load in parallel with the BigQuery queries
    const denomP = getDenominatorData();
    await Promise.all([
      runPool(chunks, 4, async (c, i) => {
        chunkRows[i] = processStaffRows(await bq(buildQueryByStaffIdList(c, dateStr), 100, `bq-staff-chunk-${i + 1}`));
      }),
      denomP,
    ]);
    const rows = enrichRows([].concat(...chunkRows), await denomP);
    for (const r of rows) {
      const tl = staffToTL.get(idKeyOf(r.staff_id));
      if (tl) rowsByTL.get(tl).push(r);
    }
  }

  const now = new Date().toISOString();
  return Array.from(scopeMap.entries()).map(([tl, ids]) => {
    const rows = rowsByTL.get(tl) || [];
    return { tl_name: tl, staff_ids: ids, rows, total_rows: rows.length, fetched_at: now };
  });
}

async function fetchSingleTLLegacy(tlName, dateStr) {
  const [objs, denoms] = await Promise.all([
    bq(buildQueryByTeamLeader(tlName, dateStr), 100, `bq-legacy-${tlName}`),
    getDenominatorData(),
  ]);
  const rows = enrichRows(processStaffRows(objs), denoms);
  return { tl_name: tlName, rows, total_rows: rows.length, fetched_at: new Date().toISOString() };
}

async function fetchSingleTL(tlName, dateStr) {
  const [roster] = await Promise.all([safeRoster(), getSession().catch(() => null)]);
  if (roster) {
    const scope = buildScopeForTLs(roster, [tlName]);
    if (scope.size > 0) {
      const [entry] = await fetchByScopeMap(scope, dateStr);
      return { ...entry, tl_name: tlName };
    }
  }
  return fetchSingleTLLegacy(tlName, dateStr);
}

async function fetchAllTeamLeaders(list, dateStr) {
  const tlList = list && list.length ? list : TEAM_LEADERS;
  // warm-up: login + roster + denominators all at the same time
  const [roster] = await Promise.all([
    safeRoster(),
    getSession().catch(() => null),
    getDenominatorData().catch(() => null),
  ]);
  const resolved = roster ? buildScopeForTLs(roster, tlList) : new Map();
  const resolvedKeys = new Set(Array.from(resolved.keys()).map(lowerTrim));
  const missing = tlList.filter((t) => !resolvedKeys.has(lowerTrim(t)));
  const results = [];
  const errRow = (tl, e) => ({ tl_name: tl, error: e.message, rows: [], total_rows: 0, fetched_at: new Date().toISOString() });

  const jobs = [];
  if (resolved.size > 0) {
    jobs.push((async () => {
      try { results.push(...await fetchByScopeMap(resolved, dateStr)); }
      catch (e) { for (const tl of resolved.keys()) results.push(errRow(tl, e)); }
    })());
  }
  jobs.push(...missing.map(async (tl) => {
    try { results.push(await fetchSingleTLLegacy(tl, dateStr)); }
    catch (e) { results.push(errRow(tl, e)); }
  }));
  await Promise.all(jobs);
  return results;
}

async function fetchTeamLeadersByScope({ shiftSup, teamLeader }, dateStr) {
  const [roster] = await Promise.all([getStaffRoster(), getSession().catch(() => null), getDenominatorData().catch(() => null)]);
  const scope = buildScopeFromRoster(roster, { shiftSup, teamLeader });
  if (scope.size === 0) return [];
  return fetchByScopeMap(scope, dateStr);
}

async function saveTLHourly(allData, meta) {
  const team_leaders = {};
  for (const d of allData) {
    team_leaders[fbKey(d.tl_name)] = {
      tl_name: d.tl_name,
      staff_ids: d.staff_ids || [],
      total_rows: d.total_rows || 0,
      fetched_at: d.fetched_at,
      ...(d.error ? { error: d.error } : {}),
      rows: d.rows || [],
    };
  }
  await fb(FB.tl, "PUT", {
    updated_at: new Date().toISOString(),
    date: meta.date || "today",
    filter_config: meta.filter_config || {},
    total_leaders: allData.length,
    team_leaders,
    data: allData.map((d) => ({
      tl_name: d.tl_name,
      rows: d.rows || [],
      total_rows: d.total_rows || 0,
      fetched_at: d.fetched_at,
      ...(d.error ? { error: d.error } : {}),
    })),
  }, 60000);
}

/* ----------------------------- MODE 2: STAFF ----------------------------- */
async function fetchSingleStaff(staffId, dateStr) {
  const [objs, denoms] = await Promise.all([
    bq(buildQueryByStaffId(staffId, dateStr), 100, `bq-staff-${staffId}`),
    getDenominatorData(),
  ]);
  const rows = enrichRows(processStaffRows(objs), denoms);
  return { staff_id: staffId, rows, total_rows: rows.length, fetched_at: new Date().toISOString() };
}
async function fetchAllStaff(staffIds, dateStr) {
  const list = staffIds && staffIds.length ? staffIds : TEAM_LEADERS;
  await getSession().catch(() => null);
  const out = new Array(list.length);
  await runPool(list, 4, async (id, i) => {
    try { out[i] = await fetchSingleStaff(id, dateStr); }
    catch (e) { out[i] = { staff_id: id, error: e.message, rows: [], total_rows: 0, fetched_at: new Date().toISOString() }; }
  });
  return out;
}

/* ----------------------------- MODE 3/4: FILTERED + PLANNING ----------------------------- */
async function fetchFilteredByProjectTask(project, task, dateStr) {
  // task may be "voting" or "voting, masking, validation" (multi-select in the UI)
  const tasks = String(task).split(",").map((s) => s.trim()).filter(Boolean);
  return processStaffRows(await bq(buildQueryByProjectTask(project, tasks, dateStr), 100, `bq-filtered`));
}

async function fetchPlanningActual(entry, dateStr) {
  const rows = await fetchFilteredByProjectTask(entry.project_name, entry.task_name, dateStr);
  const actual = rows.reduce((s, r) => s + (Number(r.value) || 0), 0);
  const target = Number(entry.target) || 0;
  const percentage = target > 0 ? Math.round((actual / target) * 1000) / 10 : 0;
  const staffMap = {};
  rows.forEach((r) => { const sid = r.staff_id || "unknown"; staffMap[sid] = (staffMap[sid] || 0) + (Number(r.value) || 0); });
  const staff_breakdown = Object.entries(staffMap).map(([staff_id, value]) => ({ staff_id, value })).sort((a, b) => b.value - a.value);
  return { actual, percentage, staff_breakdown };
}

async function refreshAllPlanning(dateStr) {
  const planningMap = (await fb(FB.planning)) || {};
  const ids = Object.keys(planningMap);
  await getSession().catch(() => null);
  const updated = {};
  await runPool(ids, 4, async (id) => {
    const entry = planningMap[id] || {};
    try {
      const r = await fetchPlanningActual(entry, dateStr);
      updated[id] = { ...entry, ...r, date: dateStr || "today", last_fetched_at: new Date().toISOString() };
    } catch (e) {
      updated[id] = { ...entry, error: e.message, last_fetched_at: new Date().toISOString() };
    }
  });
  const save = await safeSave(() => fb(FB.planning, "PUT", updated));
  return { updated, save };
}

/* ----------------------------- MODE 5: OUTFLOW ----------------------------- */
const todayUTC = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())); };
const addDaysUTC = (d, n) => { const x = new Date(d.getTime()); x.setUTCDate(x.getUTCDate() + n); return x; };
const ymdUTC = (d) => d.toISOString().slice(0, 10);
const daysBetweenInclusive = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000) + 1;

function resolveOutflowRange(query) {
  const today = todayUTC();
  const todayStr = ymdUTC(today);
  const range = query.range ? String(query.range).trim().toLowerCase() : "";
  const fromRaw = query.from ? String(query.from).trim() : "";
  const toRaw = query.to ? String(query.to).trim() : "";
  let key, from, to;

  if (fromRaw || toRaw) {
    const f = parseYMD(fromRaw), t = parseYMD(toRaw);
    if (!f || !t) return { error: "from and to must both be valid YYYY-MM-DD dates" };
    key = "custom";
    from = f <= t ? f : t;
    to = f <= t ? t : f;
  } else if (range && range !== "today") {
    if (range === "yesterday") { key = range; from = to = ymdUTC(addDaysUTC(today, -1)); }
    else if (range === "day_before") { key = range; from = to = ymdUTC(addDaysUTC(today, -2)); }
    else if (range === "last_week") {
      key = range;
      if (PREVIOUS_WEEK_MODE === "rolling") {
        from = ymdUTC(addDaysUTC(today, -7));
        to = ymdUTC(addDaysUTC(today, -1));
      } else {
        const sinceMonday = (today.getUTCDay() + 6) % 7;
        const thisMonday = addDaysUTC(today, -sinceMonday);
        from = ymdUTC(addDaysUTC(thisMonday, -7));
        to = ymdUTC(addDaysUTC(thisMonday, -1));
      }
    } else return { error: "range must be one of: today, yesterday, day_before, last_week" };
  } else if (query.date) {
    const d = parseDateParam(query);
    if (!d) return { error: "date must be a valid YYYY-MM-DD date" };
    key = "date"; from = to = d;
  } else { key = "today"; from = to = todayStr; }

  if (from > todayStr) return { error: "The selected dates are in the future" };
  if (to > todayStr) to = todayStr;
  const span = daysBetweenInclusive(from, to);
  if (span > OUTFLOW_MAX_RANGE_DAYS) return { error: `Range too large (${span} days). Maximum is ${OUTFLOW_MAX_RANGE_DAYS} days` };
  return { key, from, to, isToday: from === todayStr && to === todayStr };
}

async function fetchOutflow(fromStr, toStr) {
  return processOutflowRows(await bq(buildQueryOutflow(fromStr, toStr), 50, "bq-outflow"));
}

async function refreshOutflow() {
  const rows = await fetchOutflow(null, null);
  const payload = { lastUpdated: new Date().toISOString(), date: "today", total_rows: rows.length, data: rows };
  const save = await safeSave(() => fb(FB.outflow, "PUT", payload));
  return { ...payload, saved_to_firebase: save.saved, ...(save.saved ? {} : { firebase_error: save.reason }) };
}

/* ----------------------------- MODE 7: CANCELLATION ----------------------------- */
async function fetchCancellation(staffIds, dateStr) {
  return bq(buildQueryCancellation(staffIds, dateStr), 100, "bq-cancellation");
}

/* ----------------------------- MODE 6: QUEUE MONITOR ----------------------------- */
const QUEUE_METRICS = [
  { path: "validation", name: "validation" },
  { path: "offline_posm", name: "offline posm" },
  { path: "voting", name: "voting" },
  { path: "stitching", name: "stitching" },
  { path: "Pricing_voting", name: "Pricing voting" },
  { path: "offline_pricing", name: "offline pricing" },
  { path: "Offline_Pricing_Voting", name: "Pricing voting" },
  { path: "scene_recognition", name: "scene recognition" },
  { path: "category_expert", name: "category expert" },
  { path: "offline_validation", name: "offline validation" },
  { path: "pricing_voting", name: "Pricing voting" },
  { path: "voting_engine", name: "Engine Voting" },
  { path: "offline_voting", name: "offline voting" },
];
const QUEUE_PROJECT_NAME_RE = /^[a-z0-9_-]+$/;

function formatDuration(seconds) {
  seconds = Math.floor(Number(seconds));
  if (isNaN(seconds)) return null;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60), secs = seconds % 60;
  if (minutes < 60) return `${minutes}m ${secs}s`;
  const hours = Math.floor(minutes / 60), mins = minutes % 60;
  if (hours < 24) return `${hours}h ${mins}m`;
  const days = Math.floor(hours / 24), hrs = hours % 24;
  if (days < 7) return `${days}d ${hrs}h`;
  return `${Math.floor(days / 7)}w ${days % 7}d`;
}

async function grafanaRender(body, retry = 0) {
  const res = await gFetch(RENDER_URL, { method: "POST", body, form: true });
  const txt = await res.text();
  let json = null;
  try { json = JSON.parse(txt); } catch {}
  if (!res.ok || !Array.isArray(json)) {
    if (retry < 1) { gSession = null; return grafanaRender(body, retry + 1); }
    throw new Error(`Grafana render failed (${res.status})`);
  }
  return json;
}

let queueProjectsCache = { list: [], ts: 0 };
async function getQueueProjects(force = false) {
  if (!force && queueProjectsCache.ts && Date.now() - queueProjectsCache.ts < QUEUE_PROJECTS_CACHE_SEC * 1000) {
    return queueProjectsCache.list;
  }
  const data = await fb(FB.serverProjects);
  const names = new Set();
  if (data && typeof data === "object") {
    for (const [key, val] of Object.entries(data)) {
      if (val === null || val === undefined) continue;
      let raw;
      if (typeof val === "string") raw = val;
      else if (typeof val === "object" && val.name) raw = String(val.name);
      else raw = key;
      const name = raw.trim().toLowerCase();
      if (name && QUEUE_PROJECT_NAME_RE.test(name)) names.add(name);
    }
  }
  const list = Array.from(names).sort();
  queueProjectsCache = { list, ts: Date.now() };
  return list;
}

async function fetchQueueProject(project) {
  const params = new URLSearchParams();
  for (const m of QUEUE_METRICS) {
    params.append("target", `alias(prod.gauges.selector.queue.${m.path}.${project}.total,'${m.name} - Total')`);
    params.append("target", `alias(aliasByNode(prod.gauges.selector.queue.${m.path}.${project}.oldestTask,4),'${m.name} - Oldest Task')`);
  }
  params.append("from", "-1h");
  params.append("until", "now");
  params.append("format", "json");

  const json = await grafanaRender(params.toString());
  const projectData = {};
  for (const series of json) {
    if (!series || !Array.isArray(series.datapoints)) continue;
    const last = series.datapoints.filter((dp) => dp[0] !== null).pop();
    if (!last) continue;
    const value = String(last[0]);
    const timestamp = new Date(last[1] * 1000).toISOString();
    const isOldest = series.target.includes("Oldest Task");
    const metricName = series.target.replace(" - Total", "").replace(" - Oldest Task", "");
    if (!projectData[metricName]) projectData[metricName] = { current: null, duration: null, durationRaw: null, lastUpdated: timestamp };
    if (isOldest) {
      projectData[metricName].duration = formatDuration(value);
      projectData[metricName].durationRaw = value;
    } else projectData[metricName].current = value;
  }
  return projectData;
}

function mergeQueueProject(oldProject, newData) {
  const old = oldProject || {};
  const merged = {};
  for (const [metric, nm] of Object.entries(newData)) {
    const om = old[metric];
    let previous = om ? (om.previous ?? null) : null;
    const oldCur = om ? (om.current ?? null) : null;
    const newCur = nm.current ?? null;
    if (om && oldCur !== newCur && oldCur !== null) previous = oldCur;
    merged[metric] = { current: newCur, duration: nm.duration, durationRaw: nm.durationRaw, previous, lastUpdated: nm.lastUpdated };
  }
  return merged;
}

// One cycle: Grafana -> Firebase (state is read from Firebase, so it works with cold starts)
async function runQueueCycle() {
  const started = Date.now();
  const [projects, mirrorRaw] = await Promise.all([getQueueProjects(true), fb(FB.queue), getSession().catch(() => null)]);
  if (!projects.length) return { projects: 0, pushed: 0, errors: 0, skipped: 0 };

  const mirror = mirrorRaw || {};
  const updates = {};
  let errors = 0, skipped = 0, lastError = null;

  await runPool(projects, QUEUE_CONCURRENCY, async (project) => {
    if (budgetLeft() < 5000) { skipped++; return; }
    try {
      const nd = await fetchQueueProject(project);
      const old = mirror[project];
      if (!Object.keys(nd).length) { if (old) updates[project] = null; return; }
      updates[project] = mergeQueueProject(old, nd);
    } catch (e) {
      errors++; lastError = e.message;
      console.error(`[QUEUE] ${project}:`, e.message);
    }
  });

  const set = new Set(projects);
  for (const k of Object.keys(mirror)) if (!set.has(k)) updates[k] = null;

  const keys = Object.keys(updates);
  if (keys.length) await fb(FB.queue, "PATCH", updates);
  return { projects: projects.length, pushed: keys.length, errors, skipped, last_error: lastError, duration_ms: Date.now() - started };
}

/* ----------------------------- ROUTING ----------------------------- */
function getRoute(event) {
  const segs = (event.path || "").split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  const i = segs.lastIndexOf("api");
  const rest = i >= 0 ? segs.slice(i + 1) : segs.slice(-1);
  return rest.join("/");
}

const STORED = { "tl-hourly": "tl", staff: "staff", filtered: "filtered", planning: "planning", outflow: "outflow", queue: "queue", cancellation: "cancellation" };

async function handle(event, q) {
  const method = event.httpMethod;
  const route = getRoute(event);
  const nowIso = () => new Date().toISOString();

  try {
    if (route === "" || route === "health") {
      return reply(200, { success: true, service: "QAT Netlify Serverless API (direct Grafana)", time: nowIso(), serverless: true, node: process.version, budget_ms: BUDGET, dev: IS_DEV });
    }

    /* ---- diagnostics: which dependency is slow / broken? ---- */
    if (route === "diag") {
      const checks = {};
      const probe = async (name, fn) => {
        const t = Date.now();
        try { const info = await fn(); checks[name] = { ok: true, ms: Date.now() - t, ...(info ? { info } : {}) }; }
        catch (e) { checks[name] = { ok: false, ms: Date.now() - t, error: e.message }; }
      };
      checks.node = { ok: typeof fetch === "function", info: `${process.version}${typeof fetch === "function" ? "" : " (needs Node 18+)"}` };
      await Promise.all([
        probe("grafana_login", async () => { await getSession(); return "session ok"; }),
        probe("staff_sheet", async () => `${(await getStaffRoster(true)).length} staff`),
        probe("denominator_sheet", async () => { const d = await getDenominatorData(true); return `${Object.keys(d.byProjectTask).length} project/task denominators`; }),
        probe("firebase_read", async () => { await fb(FB.planning); return "ok"; }),
      ]);
      await probe("bigquery_select_1", async () => `rows=${(await bq({ query: "#standardSQL SELECT 1 AS x", useLegacySql: false }, 1, "bq-select-1")).length}`);
      const ok = Object.values(checks).every((c) => c.ok);
      return reply(ok ? 200 : 500, { success: ok, budget_ms: BUDGET, elapsed_ms: Date.now() - T0, checks });
    }

    if (route === "team-leaders" || route === "staff-ids") {
      return reply(200, { team_leaders: TEAM_LEADERS, staff_ids: TEAM_LEADERS, count: TEAM_LEADERS.length });
    }
    if (route === "staff-lookup") return reply(200, { success: true, csv: await fetchText(STAFF_SHEET_URL, "staff-sheet") });

    if (route === "project-task-lookup") {
      const csv = await fetchText(PROJECT_TASK_SHEET_URL(), "project-task-sheet");
      const lines = parseCsvRows(csv);
      const headers = (lines[0] || []).map((h) => h.toLowerCase());
      const data = lines.slice(1).map((cells) => { const r = {}; headers.forEach((h, i) => { r[h] = cells[i] || ""; }); return r; });
      return reply(200, { success: true, data, count: data.length, csv });
    }
    if (route === "denominator-lookup") {
      const data = await getDenominatorData(true);
      return reply(200, {
        success: true, data,
        count: { byProjectTask: Object.keys(data.byProjectTask).length, byGID: Object.keys(data.byGID).length, uf: Object.keys(data.uf).length },
      });
    }
    if (route === "cancellation-columns") {
      const columns = await bq({
        query: `#standardSQL SELECT column_name, data_type FROM \`trax-retail.backoffice.INFORMATION_SCHEMA.COLUMNS\` WHERE table_name = 'qat_cancelation_data' ORDER BY ordinal_position`,
        useLegacySql: false,
      }, 10, "bq-columns");
      return reply(200, { success: true, staff_column: CANCEL_STAFF_COLUMN, date_column: CANCEL_DATE_COLUMN, columns });
    }

    /* ---- fetch-all (TL / staff) ---- */
    if (route === "fetch-all" && method === "GET") {
      const dateStr = parseDateParam(q);
      if (q.date && !dateStr) return reply(400, { success: false, error: "date must be a valid YYYY-MM-DD date" });

      if (q.mode === "staff") {
        const ids = parseIdsParam(q);
        const allData = await fetchAllStaff(ids, dateStr);
        const save = await safeSave(() => fb(FB.staff, "PUT", { updated_at: nowIso(), date: dateStr || "today", total_leaders: allData.length, data: allData }));
        return reply(200, { success: true, mode: "staff", date: dateStr || "today", data: allData, total_leaders: allData.length, staff_ids: ids.length ? ids : TEAM_LEADERS, updated_at: nowIso(), ...saveInfo(save) });
      }
      if (q.mode && q.mode !== "tl") return reply(400, { success: false, error: "mode must be 'tl' or 'staff'" });

      const shiftSup = q.shift_sup ? String(q.shift_sup).trim() : "";
      const teamLeader = q.team_leader ? String(q.team_leader).trim() : "";
      const requested = parseIdsParam(q);
      let allData, filterConfig;
      if (shiftSup || teamLeader) {
        allData = await fetchTeamLeadersByScope({ shiftSup, teamLeader }, dateStr);
        filterConfig = { shift_sup: shiftSup || "All", team_leader: teamLeader || "All", date: dateStr || "today" };
      } else {
        allData = await fetchAllTeamLeaders(requested, dateStr);
        filterConfig = { tl_names: requested.length ? requested : TEAM_LEADERS, date: dateStr || "today" };
      }
      const save = await safeSave(() => saveTLHourly(allData, { date: dateStr || "today", filter_config: filterConfig }));
      return reply(200, { success: true, mode: "tl", date: dateStr || "today", filter_config: filterConfig, data: allData, total_leaders: allData.length, updated_at: nowIso(), ...saveInfo(save) });
    }

    /* ---- single fetch ---- */
    if (route === "fetch" && method === "GET") {
      const dateStr = parseDateParam(q);
      if (q.date && !dateStr) return reply(400, { success: false, error: "date must be a valid YYYY-MM-DD date" });
      if (q.staff_id) {
        const staffId = String(q.staff_id).trim();
        const d = await fetchSingleStaff(staffId, dateStr);
        const save = await safeSave(() => fb(FB.staff, "PUT", { updated_at: nowIso(), date: dateStr || "today", total_rows: d.total_rows, filter_config: { staff_id: staffId, date: dateStr || "today" }, data: d.rows }));
        return reply(200, { success: true, mode: "staff", date: dateStr || "today", rows: d.rows, total: d.total_rows, staff_id: staffId, updated_at: nowIso(), ...saveInfo(save) });
      }
      const tlName = String(q.tl_name || TEAM_LEADERS[0]).trim();
      const d = await fetchSingleTL(tlName, dateStr);
      const save = await safeSave(() => saveTLHourly([d], { date: dateStr || "today", filter_config: { tl_name: tlName, date: dateStr || "today" } }));
      return reply(200, { success: true, mode: "tl", date: dateStr || "today", rows: d.rows, total: d.total_rows, tl_name: tlName, updated_at: nowIso(), ...saveInfo(save) });
    }

    /* ---- filtered ---- */
    if (route === "fetch-filtered" && method === "GET") {
      const project = (q.project || "").trim(), task = (q.task || "").trim();
      const dateStr = parseDateParam(q);
      if (!project || !task) return reply(400, { success: false, error: "project and task are both required" });
      if (q.date && !dateStr) return reply(400, { success: false, error: "date must be a valid YYYY-MM-DD date" });
      const rows = await fetchFilteredByProjectTask(project, task, dateStr);
      const save = await safeSave(() => fb(FB.filtered, "PUT", { updated_at: nowIso(), date: dateStr || "today", total_rows: rows.length, filter_config: { project, task, date: dateStr || "today" }, data: rows }));
      return reply(200, { success: true, mode: "filtered", date: dateStr || "today", rows, total: rows.length, project, task, updated_at: nowIso(), ...saveInfo(save) });
    }

    /* ---- outflow ---- */
    if (route === "fetch-outflow" && method === "GET") {
      const r = resolveOutflowRange(q);
      if (r.error) return reply(400, { success: false, error: r.error });
      const { key, from, to, isToday } = r;
      let rows, updatedAt;
      if (isToday) {
        const cached = await fb(FB.outflow).catch(() => null);
        if (cached && Array.isArray(cached.data) && cached.lastUpdated && Date.now() - Date.parse(cached.lastUpdated) < OUTFLOW_CACHE_SEC * 1000) {
          rows = cached.data; updatedAt = cached.lastUpdated;
        } else {
          const p = await refreshOutflow();
          rows = p.data; updatedAt = p.lastUpdated;
        }
      } else {
        rows = await fetchOutflow(from, to);
        updatedAt = nowIso();
      }
      return reply(200, { success: true, mode: "outflow", range: key, date: isToday ? "today" : (from === to ? from : `${from}..${to}`), from, to, rows, total: rows.length, updated_at: updatedAt, saved_to_firebase: isToday });
    }

    /* ---- cancellation ---- */
    if (route === "fetch-cancellation" && method === "GET") {
      const staffIds = parseIdsParam(q);
      const dateStr = parseDateParam(q);
      if (q.date && !dateStr) return reply(400, { success: false, error: "date must be a valid YYYY-MM-DD date" });
      const rows = await fetchCancellation(staffIds, dateStr);
      const payload = { updated_at: nowIso(), filter_config: { staff_ids: staffIds, date: dateStr || "all" }, total_rows: rows.length, data: rows };
      const save = await safeSave(() => fb(FB.cancellation, "PUT", payload, 60000));
      return reply(200, { success: true, mode: "cancellation", ...payload, ...saveInfo(save) });
    }

    /* ---- queue monitor ---- */
    if (route === "queue-monitor" && method === "GET") {
      const data = await fb(FB.queue);
      return reply(200, { success: true, mode: "queue-monitor", source: "firebase", fetched_at: nowIso(), data });
    }
    if (route === "queue-monitor/status" && method === "GET") {
      const projects = await getQueueProjects(true);
      return reply(200, { success: true, mode: "queue-monitor", config: { concurrency: QUEUE_CONCURRENCY, projects_source: FB.serverProjects, destination: FB.queue }, projects, project_count: projects.length });
    }
    if (route === "queue-monitor/refresh" && method === "GET") {
      const summary = await runQueueCycle();
      return reply(200, { success: true, mode: "queue-monitor", ...summary, updated_at: nowIso() });
    }

    /* ---- planning ---- */
    if (route === "planning" && method === "GET") {
      const data = (await fb(FB.planning)) || {};
      const list = Object.entries(data).map(([id, v]) => ({ id, ...v }));
      return reply(200, { success: true, data: list, count: list.length });
    }
    if (route === "planning" && method === "POST") {
      let b = {};
      try { b = JSON.parse(event.body || "{}"); } catch { return reply(400, { success: false, error: "Invalid JSON body" }); }
      const project_name = String(b.project_name || "").trim();
      const task_name = String(b.task_name || "").trim();
      const target = Number(b.target);
      if (!project_name || !task_name || !Number.isFinite(target) || target < 0) {
        return reply(400, { success: false, error: "project_name, task_name and target >= 0 are required" });
      }
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      const entry = { project_name, task_name, target, actual: 0, percentage: 0, created_at: nowIso() };
      await fb(fbChild(FB.planning, id), "PUT", entry);
      return reply(201, { success: true, id, data: entry });
    }
    if (route === "planning" && method === "DELETE") {
      if (!q.id) return reply(400, { success: false, error: "id is required" });
      await fb(fbChild(FB.planning, q.id), "DELETE");
      return reply(200, { success: true, id: q.id });
    }
    if (route === "planning-fetch" && method === "GET") {
      const dateStr = parseDateParam(q);
      if (q.date && !dateStr) return reply(400, { success: false, error: "date must be a valid YYYY-MM-DD date" });
      const { updated, save } = await refreshAllPlanning(dateStr);
      const list = Object.entries(updated).map(([id, v]) => ({ id, ...v }));
      return reply(200, { success: true, date: dateStr || "today", data: list, count: list.length, updated_at: nowIso(), ...saveInfo(save) });
    }

    /* ---- stored Firebase data ---- */
    if (method !== "GET") return reply(405, { success: false, error: "Method not allowed" });
    const stored = STORED[route];
    if (!stored) return reply(404, { success: false, error: "Unknown endpoint", available: ["health", "diag", "fetch-all", "fetch", "fetch-filtered", "fetch-outflow", "fetch-cancellation", "queue-monitor", "planning", "planning-fetch", ...Object.keys(STORED)] });
    const data = await fb(FB[stored]);
    return reply(200, { success: true, mode: route, data, updated_at: data?.updated_at || data?.lastUpdated || null });
  } catch (e) {
    console.error("API error", route, e);
    return reply(500, { success: false, error: e.message });
  }
}

exports.handler = async (event) => {
  T0 = Date.now();
  BUDGET = DEFAULT_BUDGET;
  steps = [];
  running.length = 0;
  const q = event.queryStringParameters || {};
  DEBUG_ON = q.debug === "1" || q.debug === "true";

  if (event.httpMethod === "OPTIONS") return { statusCode: 204, headers: baseHeaders, body: "" };
  if (!authorized(event)) return reply(401, { success: false, error: "Unauthorized. Check AUTH_USER/AUTH_PASS." });

  // Always answer BEFORE the platform kills the function (that kill is what shows up as 502)
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(reply(504, {
      success: false,
      error: `Timed out after ${BUDGET}ms. Still running: ${running.join(", ") || "n/a"}`,
      hint: "Narrow the request (e.g. &team_leader=...), raise the function timeout (netlify.toml [functions] timeout = 26) and FUNCTION_BUDGET_MS, or open /api/diag to see which step is slow.",
      steps,
    })), BUDGET);
  });
  try {
    return await Promise.race([handle(event, q), deadline]);
  } finally {
    clearTimeout(timer);
  }
};

// used by refresh.js (scheduled function, 30s limit)
function beginScheduled() { T0 = Date.now(); BUDGET = SCHEDULED_BUDGET; steps = []; running.length = 0; DEBUG_ON = false; }
exports.runQueueCycle = () => { beginScheduled(); return runQueueCycle(); };
exports.refreshOutflow = () => { beginScheduled(); return refreshOutflow(); };
