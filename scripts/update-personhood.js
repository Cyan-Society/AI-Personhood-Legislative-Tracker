#!/usr/bin/env node

/**
 * Automation to refresh the AI personhood choropleth. The workflow runs it once a day.
 * Steps:
 * 1) Pull LegiScan search results for "personhood" across all states.
 * 2) Diff against the prior run to isolate new/changed bills. When the last published
 *    run used another model, every search result and tracked bill is reviewed instead.
 * 3) Use Gemini to filter for AI-personhood context and assign a category
 *    (one Batch API job per run by default; GEMINI_BATCH=0 for direct calls).
 * 4) Keep every relevant bill in data/relevant-bills.json and re-check the ones still alive,
 *    so a bill that passes, fails or dies at session end moves its state on the map.
 * 5) Recompute data/state-legislation.json from those bills plus the 2025 report baseline,
 *    and write data/site-summary.json for the website.
 *
 * Requirements:
 * - Node 18+ (uses built-in fetch)
 * - ENV: LEGISCAN_API_KEY, GEMINI_API_KEY
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");
const { applyMigrations, getDb, resolveDbPath } = require("./db");
const { stateToGeoId, diffResults, parsePageCount } = require("./lib/personhood-logic");
const {
  kindFromCategory,
  billStage,
  billCategory,
  isFinal,
  computeStateData,
  buildSiteSummary
} = require("./lib/bill-status");
const {
  buildClassificationPrompt,
  resolveThinkingLevel,
  buildGenerateContentRequest,
  parseClassification,
  newUsageTotals,
  addUsage,
  buildBatchBody,
  readBatchStatus,
  readBatchResults
} = require("./lib/gemini");

// Resolve a 1Password op:// secret reference via the CLI
function resolveOpSecret(ref) {
  try {
    return execFileSync("op", ["read", ref], {
      encoding: "utf8",
      timeout: 10000,
      env: { ...process.env },
    }).trim();
  } catch (err) {
    throw new Error(
      `Failed to resolve 1Password secret: ${ref}\n` +
      `Ensure 'op' CLI is available in PATH and OP_SERVICE_ACCOUNT_TOKEN is set.\n` +
      `Original error: ${err.message}`
    );
  }
}

// Lightweight .env loader with op:// secret resolution (avoids external deps)
(function loadDotenv() {
  const envPath = path.resolve(__dirname, "..", ".env");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  lines.forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const eq = trimmed.indexOf("=");
    if (eq === -1) return;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (!key || process.env[key]) return;
    if (val.startsWith("op://")) val = resolveOpSecret(val);
    process.env[key] = val;
  });
})();

const LEGISCAN_API_KEY = process.env.LEGISCAN_API_KEY || process.env.LEGISCAN_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
const FORCE_REVIEW = ["1", "true", "yes"].includes(String(process.env.FORCE_REVIEW || "").toLowerCase());
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-4-hydrogen";
const GEMINI_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com";
// gemini-4-hydrogen takes LOW, MEDIUM, HIGH (its default) or XHIGH; an empty value leaves
// the model's default. Checked here for every gemini-4-* model, before any request, so a
// typo stops the run at once and not hours into a batch job. Other model names take the
// value as given.
const GEMINI_THINKING_LEVEL = resolveThinkingLevel(GEMINI_MODEL, process.env.GEMINI_THINKING_LEVEL ?? "HIGH");
// Batch API: half price, asynchronous (24-hour target, usually much faster).
const GEMINI_USE_BATCH = !["0", "false", "no"].includes(String(process.env.GEMINI_BATCH ?? "1").toLowerCase());
const GEMINI_BATCH_POLL_SECONDS = Math.max(5, Number(process.env.GEMINI_BATCH_POLL_SECONDS) || 30);
// Stays under GitHub Actions' 6-hour job limit.
const parsedBatchMaxWait = Number(process.env.GEMINI_BATCH_MAX_WAIT_MINUTES);
const GEMINI_BATCH_MAX_WAIT_MINUTES =
  Number.isFinite(parsedBatchMaxWait) && parsedBatchMaxWait > 0 ? parsedBatchMaxWait : 300;

const DATA_DIR = path.resolve(__dirname, "..", "data");
const STATE_DATA_PATH = path.join(DATA_DIR, "state-legislation.json");
const HISTORY_PATH = path.join(DATA_DIR, "legiscan-personhood-history.json");
const RUN_REPORT_JSON = path.join(DATA_DIR, "run-report.json");
const RUN_REPORT_MD = path.join(DATA_DIR, "run-report.md");
const RELEVANT_BILLS_PATH = path.join(DATA_DIR, "relevant-bills.json");
const BASELINE_PATH = path.join(DATA_DIR, "baseline-2025-report.json");
const SITE_SUMMARY_PATH = path.join(DATA_DIR, "site-summary.json");
const DEFAULT_EXPORT_PATH = process.env.LITESQL_EXPORT_PATH
  ? path.resolve(__dirname, "..", process.env.LITESQL_EXPORT_PATH)
  : STATE_DATA_PATH;

// TIER 1 Combined Query: Captures explicit AI personhood AND implicit "nonhuman" professional restrictions.
const PERSONHOOD_QUERY = `
  (
    (
      ("artificial intelligence" OR AI OR "AI system" OR "AI systems" OR "AI agent" OR "autonomous agent" OR "autonomous system")
      AND
      (personhood OR "legal person" OR "legal persons" OR "legal personhood" OR "legal personality" OR "electronic person" OR "digital person" OR "juridical person" OR "juristic person")
    )
    OR
    (
      (nonhuman OR "non-human" OR "non human" OR "nonhuman entity" OR "non-human entity" OR "non human entity")
      AND
      (title OR titles OR "professional title" OR license OR licensed OR licensure OR registered OR certified OR credentialed OR nurse OR nursing OR physician)
    )
  )
  AND NOT
  (
    unborn OR fetus OR foetus OR embryo OR zygote OR preborn OR "pre-born" OR "in utero" OR pregnancy OR conception OR fertilization OR fertilisation OR "assisted reproductive" OR "assisted reproduction" OR abortion OR miscarriage
  )
`.replace(/\s+/g, ' ').trim();
const SEARCH_YEAR = "2"; // LegiScan: 1=all, 2=current year, 3=recent, 4=prior

function loadJson(filePath, fallback = {}) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.warn(`Could not parse ${filePath}, falling back`, err);
    return fallback;
  }
}

function saveJson(filePath, data) {
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function checksum(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function loadHistoryFromDb(db) {
  const rows = db.prepare(
    `SELECT raw_bills.bill_id, raw_bills.change_hash
     FROM raw_bills
     JOIN runs ON runs.id = raw_bills.run_id
     WHERE runs.completed_at IS NOT NULL`
  ).all();
  if (!rows.length) return null;
  const map = {};
  rows.forEach((row) => {
    map[row.bill_id] = { change_hash: row.change_hash };
  });
  return map;
}

function createRun(db, startedAt) {
  const stmt = db.prepare(
    "INSERT INTO runs (started_at, search_query, gemini_model, force_review_flag, notes) VALUES (?, ?, ?, ?, ?)"
  );
  const result = stmt.run(startedAt, PERSONHOOD_QUERY, GEMINI_MODEL, FORCE_REVIEW ? 1 : 0, "automation run");
  return result.lastInsertRowid;
}

function completeRun(db, runId, completedAt) {
  db.prepare("UPDATE runs SET completed_at = ? WHERE id = ?").run(completedAt, runId);
}

function recordRawBill(db, runId, bill, payload) {
  const stmt = db.prepare(
    "INSERT INTO raw_bills (run_id, bill_id, state, change_hash, payload_json, fetched_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  const result = stmt.run(
    runId,
    bill.bill_id,
    bill.state,
    bill.change_hash || payload?.change_hash || "",
    JSON.stringify(payload || bill),
    new Date().toISOString()
  );
  return result.lastInsertRowid;
}

// Drops a bill's raw row (and any classification, by cascade) so the next run retries it.
function forgetRawBill(db, rawBillId) {
  db.prepare("DELETE FROM raw_bills WHERE id = ?").run(rawBillId);
}

function recordClassification(db, runId, rawBillId, detail, decision) {
  const stmt = db.prepare(
    "INSERT INTO classifications (run_id, raw_bill_id, category, summary, rationale, citation, source_url, relevance_flag, reviewer, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );
  const citation = deriveCitation(detail);
  const summaryText =
    decision.summary || `${detail.bill_number} (${detail.status_date?.slice(0, 4) || "Unknown"}): ${detail.title}`;
  const result = stmt.run(
    runId,
    rawBillId,
    decision.category,
    summaryText,
    decision.reason || "",
    citation,
    detail.url,
    decision.relevant ? 1 : 0,
    "automation",
    new Date().toISOString()
  );
  return { classificationId: result.lastInsertRowid, summaryText, citation };
}

function persistSnapshots(db, runId, merged, stateBillLinks) {
  const deactivate = db.prepare("UPDATE state_snapshots SET published_flag = 0 WHERE published_flag = 1");
  const insertSnapshot = db.prepare(
    "INSERT INTO state_snapshots (run_id, state_code, category, summary, citation, source_url, published_flag) VALUES (?, ?, ?, ?, ?, ?, 1)"
  );
  const insertLink = db.prepare("INSERT INTO state_snapshot_bills (state_snapshot_id, raw_bill_id) VALUES (?, ?)");

  db.transaction(() => {
    deactivate.run();
    Object.entries(merged).forEach(([geoId, value]) => {
      const stateCode = geoId.replace("US-", "");
      const snapshotId = insertSnapshot.run(
        runId,
        stateCode,
        value.category,
        value.summary,
        value.citation,
        value.source
      ).lastInsertRowid;
      const links = stateBillLinks[stateCode] || [];
      links.forEach((rawId) => insertLink.run(snapshotId, rawId));
    });
  })();
}

function exportFromLiteSql(db, runId, payload, exportPath = DEFAULT_EXPORT_PATH) {
  saveJson(exportPath, payload);
  const content = fs.readFileSync(exportPath, "utf8");
  const hash = checksum(content);
  db.prepare("INSERT INTO exports (run_id, export_path, checksum) VALUES (?, ?, ?)").run(
    runId,
    path.relative(path.resolve(__dirname, ".."), exportPath),
    hash
  );
}

function requireEnvVars() {
  if (!LEGISCAN_API_KEY) {
    throw new Error("Missing LEGISCAN_API_KEY");
  }
  if (!GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY");
  }
}

async function fetchJson(url) {
  const res = await fetch(url);
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Request failed (${res.status}): ${text}`);
  }
  return res.json();
}

function buildSearchUrl(page) {
  const params = new URLSearchParams({
    key: LEGISCAN_API_KEY,
    op: "getSearch",
    query: PERSONHOOD_QUERY,
    year: SEARCH_YEAR,
    page: String(page)
  });
  return `https://api.legiscan.com/?${params.toString()}`;
}

function buildBillUrl(billId) {
  const params = new URLSearchParams({
    key: LEGISCAN_API_KEY,
    op: "getBill",
    id: String(billId)
  });
  return `https://api.legiscan.com/?${params.toString()}`;
}

function parseSearchResults(payload) {
  if (payload.status !== "OK") {
    throw new Error(`LegiScan search error: ${payload.status}`);
  }
  const root = payload.searchresult || {};
  const summary = root.summary || {};
  const bills = Object.entries(root)
    .filter(([key]) => key !== "summary")
    .map(([, value]) => value);
  return { summary, bills };
}

async function getLegiscanSearchResults() {
  const combined = [];
  let page = 1;
  let totalPages = 1;

  while (page <= totalPages) {
    const pageData = await fetchJson(buildSearchUrl(page));
    const { summary, bills } = parseSearchResults(pageData);
    combined.push(...bills);
    totalPages = Math.max(totalPages, parsePageCount(summary));
    page += 1;
  }

  return combined;
}

function toHistoryMap(history) {
  if (!history || !history.bills) return {};
  return history.bills;
}

async function getBillDetails(billId) {
  const payload = await fetchJson(buildBillUrl(billId));
  if (payload.status !== "OK" || !payload.bill) {
    throw new Error(`LegiScan getBill error for ${billId}`);
  }
  return payload.bill;
}

async function geminiRequest(resource, { method = "GET", body } = {}) {
  const res = await fetch(`${GEMINI_BASE}/v1beta/${resource}`, {
    method,
    headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
    body: body ? JSON.stringify(body) : undefined
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Gemini request failed (${res.status}): ${text}`);
  }

  return res.json();
}

function buildClassificationRequest(bill) {
  return buildGenerateContentRequest(buildClassificationPrompt(bill), GEMINI_THINKING_LEVEL);
}

// Every reply is added to `usage` before it is parsed: a reply that cannot be used was billed too.
async function classifyWithGemini(bill, usage) {
  const data = await geminiRequest(`models/${GEMINI_MODEL}:generateContent`, {
    method: "POST",
    body: buildClassificationRequest(bill)
  });
  addUsage(usage, data);
  return parseClassification(data);
}

// Classifies every bill in one Batch API job. Returns Map(key -> { decision } | { error }).
// Throws if the job fails, is cancelled or expires, or runs past GEMINI_BATCH_MAX_WAIT_MINUTES.
async function classifyBatchWithGemini(items, displayName, usage) {
  const body = buildBatchBody(
    items.map(({ key, bill }) => ({ key, request: buildClassificationRequest(bill) })),
    displayName
  );
  let operation = await geminiRequest(`models/${GEMINI_MODEL}:batchGenerateContent`, { method: "POST", body });
  const name = operation.name;
  console.log(`Submitted Gemini batch ${name} with ${items.length} request(s); waiting for results...`);

  const deadline = Date.now() + GEMINI_BATCH_MAX_WAIT_MINUTES * 60 * 1000;
  let status = readBatchStatus(operation);
  let lastState = status.state;
  while (!status.done) {
    if (Date.now() > deadline) {
      const cancelRequested = await geminiRequest(`${name}:cancel`, { method: "POST" }).then(
        () => true,
        () => false
      );
      throw new Error(
        `Gemini batch ${name} was not finished after ${GEMINI_BATCH_MAX_WAIT_MINUTES} minutes (state ${status.state || "unknown"}); ${
          cancelRequested ? "cancel requested" : "cancel request failed, so it may still be running; cancel it manually"
        }`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, GEMINI_BATCH_POLL_SECONDS * 1000));
    try {
      operation = await geminiRequest(name);
    } catch (err) {
      console.warn(`Gemini batch ${name}: status check failed, retrying: ${err.message}`);
      continue;
    }
    status = readBatchStatus(operation);
    if (status.state !== lastState) {
      console.log(`Gemini batch ${name}: ${status.state || "pending"}`);
      lastState = status.state;
    }
  }

  if (!status.succeeded) {
    throw new Error(
      `Gemini batch ${name} ended in ${status.state || "an unknown state"}: ${JSON.stringify(operation.error || {})}`
    );
  }

  const results = new Map();
  readBatchResults(operation).forEach((item) => {
    const key = item.key ?? items[item.index]?.key;
    if (item.error) {
      results.set(key, { error: new Error(`Gemini batch request failed: ${item.error.message || JSON.stringify(item.error)}`) });
      return;
    }
    if (item.response) addUsage(usage, item.response);
    try {
      results.set(key, { decision: parseClassification(item.response) });
    } catch (err) {
      results.set(key, { error: err });
    }
  });
  return results;
}

function deriveCitation(detail) {
  const candidates = [detail.state_link, detail.text_url, detail.url];
  return candidates.find(Boolean) || "";
}

function saveRunReport(report) {
  saveJson(RUN_REPORT_JSON, report);

  const lines = [];
  lines.push(`# AI Personhood Run Report`);
  lines.push(`- Run started: ${report.started_at}`);
  lines.push(`- Query: ${report.query}`);
  lines.push(`- Model: ${report.model}`);
  lines.push(
    report.model_changed
      ? `- Model changed: true (was ${report.previous_model}; every search result and tracked bill was classified again)`
      : `- Model changed: false`
  );
  lines.push(`- Force review: ${report.force_review}`);
  lines.push(`- First run with tracked bills: ${report.bootstrap}`);
  lines.push(`- Total results: ${report.search_total}`);
  lines.push(`- Reviewed (new or changed): ${report.changed_considered}`);
  lines.push(`- Tracked bills re-checked: ${report.refreshed_count}`);
  lines.push(`- Relevant: ${report.applied_count}`);
  lines.push(`- Skipped: ${report.skipped_count}`);
  lines.push(`- Errors: ${report.error_count}`);
  const usage = report.usage;
  lines.push(`- Gemini replies: ${usage.requests} (${usage.requests_without_usage} without token counts)`);
  lines.push(
    `- Gemini tokens: ${usage.input_tokens} input, ${usage.output_tokens} output, ${usage.thinking_tokens} thinking, ${usage.total_tokens} total`
  );

  const section = (title, items, format) => {
    lines.push(`\n## ${title}`);
    if (!items.length) lines.push(`- None`);
    else items.forEach((item) => lines.push(`- ${format(item)}`));
  };

  section("State changes", report.state_changes, (item) => `${item.state}: ${item.from || "none"} → ${item.to || "none"}`);
  section(
    "Bill stage changes",
    report.stage_changes,
    (item) => `${item.state} ${item.bill_number}: ${item.from} → ${item.to}`
  );
  section("Relevant bills reviewed", report.applied_updates, (item) => {
    const cite = item.citation ? ` | ${item.citation}` : "";
    return `${item.state} ${item.bill_number} (${item.kind}, ${item.stage}) → ${item.category || "no map effect"}: ${item.summary} (${item.source}${cite})`;
  });
  section("No longer tracked", report.removed, (item) => `${item.state} ${item.bill_number}: ${item.reason}`);
  section("Skipped (not AI-personhood)", report.skipped, (item) => `${item.state} ${item.bill_number}: ${item.reason}`);
  section("Errors", report.errors, (item) => `${item.bill_id || "unknown"}: ${item.message}`);

  fs.writeFileSync(RUN_REPORT_MD, `${lines.join("\n")}\n`, "utf8");
}

const SESSION_FIELDS = ["session_id", "session_name", "year_start", "year_end", "sine_die", "prior", "special"];

function pickSession(session) {
  if (!session) return null;
  return Object.fromEntries(SESSION_FIELDS.filter((key) => key in session).map((key) => [key, session[key]]));
}

// The LegiScan facts that decide a bill's stage. Gemini's answer never changes these.
function statusFields(detail) {
  const history = Array.isArray(detail.history) ? detail.history : [];
  const last = history[history.length - 1] || {};
  return {
    status: Number(detail.status) || 0,
    status_date: detail.status_date || null,
    last_action: last.action || "",
    last_action_date: last.date || null,
    introduced_date: history[0]?.date || null,
    session: pickSession(detail.session),
    change_hash: detail.change_hash || "",
    checked_at: new Date().toISOString()
  };
}

function toBillRecord(detail, decision, kind, citation) {
  return {
    bill_id: detail.bill_id,
    state: detail.state,
    bill_number: detail.bill_number,
    title: detail.title,
    kind,
    summary: decision.summary || detail.title,
    source: detail.url,
    citation,
    ...statusFields(detail),
    classified_at: new Date().toISOString()
  };
}

function loadRelevantBills() {
  if (!fs.existsSync(RELEVANT_BILLS_PATH)) return null;
  const payload = JSON.parse(fs.readFileSync(RELEVANT_BILLS_PATH, "utf8"));
  return payload.bills || {};
}

function saveRelevantBills(bills) {
  const sorted = Object.keys(bills)
    .sort((a, b) => Number(a) - Number(b))
    .reduce((acc, key) => {
      acc[key] = bills[key];
      return acc;
    }, {});
  saveJson(RELEVANT_BILLS_PATH, { updated_at: new Date().toISOString(), bills: sorted });
}

function loadBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) {
    throw new Error(`Missing ${BASELINE_PATH}; it holds the 2025 report entries every run builds on`);
  }
  return JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
}

function diffStates(previous, next) {
  const changes = [];
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  [...keys].sort().forEach((geoId) => {
    const from = previous[geoId]?.category || null;
    const to = next[geoId]?.category || null;
    if (from !== to) changes.push({ state: geoId.replace(/^US-/, ""), from, to });
  });
  return changes;
}

async function main() {
  requireEnvVars();
  applyMigrations();
  const db = getDb();
  const currentYear = new Date().getUTCFullYear();
  const report = {
    started_at: new Date().toISOString(),
    query: PERSONHOOD_QUERY,
    model: GEMINI_MODEL,
    previous_model: null,
    model_changed: false,
    thinking_level: GEMINI_THINKING_LEVEL || null,
    gemini_batch: GEMINI_USE_BATCH,
    force_review: FORCE_REVIEW,
    bootstrap: false,
    search_total: 0,
    changed_considered: 0,
    refreshed_count: 0,
    applied_count: 0,
    skipped_count: 0,
    error_count: 0,
    usage: newUsageTotals(),
    applied_updates: [],
    stage_changes: [],
    removed: [],
    state_changes: [],
    skipped: [],
    errors: [],
    database: resolveDbPath()
  };
  const previousHistory = loadJson(HISTORY_PATH, {});
  const previousMap = loadHistoryFromDb(db) || toHistoryMap(previousHistory);
  const publishedState = loadJson(STATE_DATA_PATH, {});
  const baseline = loadBaseline();
  const storedBills = loadRelevantBills();
  const relevantBills = { ...(storedBills || {}) };
  // First run with this file: every known bill gets classified once.
  report.bootstrap = storedBills === null;
  // The model named in the report this run starts from, which is the published one.
  // A different model now means the stored classifications are another model's work.
  const previousModel = loadJson(RUN_REPORT_JSON, {})?.model;
  report.previous_model = typeof previousModel === "string" && previousModel.trim() ? previousModel.trim() : null;
  report.model_changed = report.previous_model !== null && report.previous_model !== GEMINI_MODEL;
  const stateBillLinks = {};
  const runId = createRun(db, report.started_at);
  report.run_id = runId;

  console.log("Pulling LegiScan search results...");
  const searchResults = await getLegiscanSearchResults();
  report.search_total = searchResults.length;
  console.log(`Found ${searchResults.length} results for "${PERSONHOOD_QUERY}".`);

  const reviewAll = FORCE_REVIEW || report.bootstrap || report.model_changed;
  const toReview = new Map();
  (reviewAll ? searchResults : diffResults(searchResults, previousMap)).forEach((bill) => {
    toReview.set(String(bill.bill_id), bill);
  });
  if (report.bootstrap) {
    // Bills from earlier searches can be older than this year's search window.
    Object.values(toHistoryMap(previousHistory)).forEach((bill) => {
      if (!toReview.has(String(bill.bill_id))) toReview.set(String(bill.bill_id), bill);
    });
  }
  if (report.model_changed) {
    // One model for the whole data set: tracked bills are classified again too, including
    // those from older sessions that the search no longer returns and the re-check skips.
    Object.values(relevantBills).forEach((record) => {
      if (!toReview.has(String(record.bill_id))) toReview.set(String(record.bill_id), record);
    });
    console.log(`Model changed from ${report.previous_model} to ${GEMINI_MODEL}: reviewing every search result and tracked bill.`);
  }
  report.changed_considered = toReview.size;

  // Relevant bills that can still pass or die get re-checked every run, searched or not.
  const toRefresh = Object.values(relevantBills).filter(
    (record) => !toReview.has(String(record.bill_id)) && !isFinal(record, currentYear)
  );
  report.refreshed_count = toRefresh.length;
  console.log(`Reviewing ${toReview.size} bill(s); re-checking ${toRefresh.length} tracked bill(s).`);

  // 1) Fetch bill details and store the raw payloads.
  const fetched = [];
  const fetchTargets = [
    ...[...toReview.values()].map((bill) => ({ bill, review: true })),
    ...toRefresh.map((record) => ({ bill: record, review: false }))
  ];
  for (const { bill, review } of fetchTargets) {
    try {
      const detail = await getBillDetails(bill.bill_id);
      const rawBillId = recordRawBill(db, runId, { ...bill, change_hash: detail.change_hash }, detail);
      const prior = relevantBills[String(bill.bill_id)];
      // Changed text on a tracked bill means its kind may have changed too.
      const classify = review || (prior && prior.change_hash !== detail.change_hash);
      fetched.push({ key: String(bill.bill_id), bill, detail, rawBillId, classify });
    } catch (err) {
      console.error(`Failed to fetch bill ${bill.bill_id}:`, err.message);
      report.errors.push({ bill_id: bill.bill_id, message: err.message });
    }
  }

  // 2) Classify: one Batch API job, or one direct call per bill.
  const toClassify = fetched.filter((item) => item.classify);
  let results = new Map();
  if (GEMINI_USE_BATCH && toClassify.length) {
    results = await classifyBatchWithGemini(
      toClassify.map(({ key, detail }) => ({ key, bill: detail })),
      `ai-personhood-${report.started_at}`,
      report.usage
    );
  } else {
    for (const { key, detail } of toClassify) {
      try {
        results.set(key, { decision: await classifyWithGemini(detail, report.usage) });
      } catch (err) {
        results.set(key, { error: err });
      }
    }
  }

  // 3) Update the tracked bills: new classifications, then status-only refreshes.
  for (const { key, bill, detail, rawBillId, classify } of fetched) {
    const prior = relevantBills[key];
    try {
      if (!classify) {
        const next = { ...prior, ...statusFields(detail) };
        const before = billStage(prior, currentYear);
        const after = billStage(next, currentYear);
        if (before !== after) {
          report.stage_changes.push({ state: next.state, bill_number: next.bill_number, from: before, to: after });
        }
        relevantBills[key] = next;
        if (!stateBillLinks[next.state]) stateBillLinks[next.state] = [];
        stateBillLinks[next.state].push(rawBillId);
        continue;
      }

      const result = results.get(key);
      if (!result) throw new Error("No Gemini result returned for this bill");
      if (result.error) throw result.error;
      const decision = result.decision;
      const { citation } = recordClassification(db, runId, rawBillId, detail, decision);
      const kind = decision.relevant ? kindFromCategory(decision.category) : null;

      if (!kind) {
        const reason = decision.relevant
          ? `relevant but no anti-personhood or functional provision (${decision.reason || "no reason given"})`
          : decision.reason || "not relevant";
        console.log(`Skipping ${detail.state} ${detail.bill_number}: ${reason}`);
        report.skipped.push({ state: detail.state, bill_number: detail.bill_number, reason });
        if (prior) {
          delete relevantBills[key];
          report.removed.push({ state: detail.state, bill_number: detail.bill_number, reason });
        }
        continue;
      }

      const record = toBillRecord(detail, decision, kind, citation);
      if (prior) {
        const before = billStage(prior, currentYear);
        const after = billStage(record, currentYear);
        if (before !== after) {
          report.stage_changes.push({ state: record.state, bill_number: record.bill_number, from: before, to: after });
        }
      }
      relevantBills[key] = record;
      if (!stateBillLinks[record.state]) stateBillLinks[record.state] = [];
      stateBillLinks[record.state].push(rawBillId);

      report.applied_updates.push({
        state: record.state,
        bill_number: record.bill_number,
        kind,
        stage: billStage(record, currentYear),
        category: billCategory(record, currentYear),
        summary: record.summary,
        source: record.source,
        citation
      });
      console.log(`Tracked ${record.state} ${record.bill_number}: ${kind}, ${billStage(record, currentYear)}`);
    } catch (err) {
      console.error(`Failed to process bill ${bill.bill_id}:`, err.message);
      report.errors.push({ bill_id: bill.bill_id, message: err.message });
      forgetRawBill(db, rawBillId);
    }
  }

  // 4) Recompute every state from the bills and the baseline, then publish locally.
  const stateData = computeStateData(baseline, relevantBills, currentYear);
  report.state_changes = diffStates(publishedState, stateData);
  persistSnapshots(db, runId, stateData, stateBillLinks);
  exportFromLiteSql(db, runId, stateData, DEFAULT_EXPORT_PATH);
  saveRelevantBills(relevantBills);
  saveJson(SITE_SUMMARY_PATH, buildSiteSummary(stateData, { asOf: report.started_at, runId }));
  console.log(`Wrote ${Object.keys(stateData).length} states; ${report.state_changes.length} changed category.`);

  report.applied_count = report.applied_updates.length;
  report.skipped_count = report.skipped.length;
  report.error_count = report.errors.length;
  saveRunReport(report);

  // Bills that failed this run stay out of history so the next run retries them.
  const failedBillIds = new Set(report.errors.map((item) => String(item.bill_id)));
  const historyPayload = {
    last_run: new Date().toISOString(),
    query: PERSONHOOD_QUERY,
    year: SEARCH_YEAR,
    bills: Object.fromEntries(
      searchResults.filter((bill) => !failedBillIds.has(String(bill.bill_id))).map((bill) => [
        bill.bill_id,
        {
          bill_id: bill.bill_id,
          change_hash: bill.change_hash,
          state: bill.state,
          bill_number: bill.bill_number,
          title: bill.title,
          last_action: bill.last_action,
          last_action_date: bill.last_action_date,
          url: bill.url,
          relevance: bill.relevance
        }
      ])
    )
  };

  saveJson(HISTORY_PATH, historyPayload);
  console.log(`Saved history to ${HISTORY_PATH}`);

  completeRun(db, runId, new Date().toISOString());
  console.log(`LiteSQL database updated at ${resolveDbPath()}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});