/**
 * validate.js
 * Decides whether a run may publish. A run that fails any check is held
 * for a person to look at, and the site keeps the last published data.
 */

const { CATEGORY_KEYS, STATE_ABBRS } = require("./personhood-logic");
const { billCategory, LEGISCAN_STATUS } = require("./bill-status");

const DEFAULT_MAX_CHANGES = 3;

function categoryMap(state) {
  return Object.fromEntries(Object.entries(state || {}).map(([geoId, entry]) => [geoId, entry?.category || null]));
}

function stateChanges(previous, next) {
  const before = categoryMap(previous);
  const after = categoryMap(next);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .sort()
    .filter((geoId) => before[geoId] !== after[geoId])
    .map((geoId) => ({ state: geoId, from: before[geoId] || null, to: after[geoId] || null }));
}

function sameCategories(a, b) {
  return stateChanges(a, b).length === 0;
}

function checkSchema(state, problems) {
  const entries = Object.entries(state || {});
  if (!entries.length) {
    problems.push("state-legislation.json has no states");
    return;
  }
  entries.forEach(([geoId, entry]) => {
    const match = /^US-([A-Z]{2})$/.exec(geoId);
    if (!match || !STATE_ABBRS.includes(match[1])) problems.push(`${geoId}: not a known state key`);
    if (!entry || !CATEGORY_KEYS[entry.category]) problems.push(`${geoId}: unknown category ${entry?.category}`);
    if (!entry || typeof entry.summary !== "string" || !entry.summary.trim()) problems.push(`${geoId}: empty summary`);
    if (!entry || typeof entry.source !== "string" || !entry.source.trim()) problems.push(`${geoId}: empty source`);
  });
}

// A bill-based entry must match LegiScan's record of the bill; a law needs a passed bill.
function checkBillBacking(state, bills, currentYear, problems) {
  Object.entries(state || {}).forEach(([geoId, entry]) => {
    if (entry?.basis !== "bill") return;
    const record = (bills || {})[String(entry.bill_id)];
    if (!record) {
      problems.push(`${geoId}: cites bill ${entry.bill_id} that is not in relevant-bills.json`);
      return;
    }
    const expected = billCategory(record, currentYear);
    if (expected !== entry.category) {
      problems.push(`${geoId}: shows ${entry.category} but ${record.bill_number}'s LegiScan status gives ${expected}`);
    }
    const isLaw = ["ENACTED_ANTI_PERSONHOOD", "FUNCTIONAL_REGULATION"].includes(entry.category);
    if (isLaw && Number(record.status) !== LEGISCAN_STATUS.PASSED) {
      problems.push(`${geoId}: shows ${entry.category} but ${record.bill_number} is not passed in LegiScan`);
    }
  });
}

// The stage label in front of a bill summary comes from LegiScan. Stage words in
// Gemini's own sentence can contradict it, as "is active legislation" did on
// Oklahoma's dead HB3546, so a shown summary that carries them is held.
const STAGE_WORDS =
  /\b(active (?:bill|legislation|measure)|pending|introduced|passed|signed|enacted|chaptered|vetoed|failed|dead|died)\b/i;

function checkSummaryWording(state, bills, problems) {
  Object.entries(state || {}).forEach(([geoId, entry]) => {
    if (entry?.basis !== "bill") return;
    const record = (bills || {})[String(entry.bill_id)];
    const match = STAGE_WORDS.exec(record?.summary || "");
    if (match) {
      problems.push(
        `${geoId}: ${record.bill_number}'s summary says "${match[0]}"; the stage must come only from LegiScan`
      );
    }
  });
}

function checkSiteSummary(state, summary, problems) {
  if (!summary) {
    problems.push("site-summary.json is missing");
    return;
  }
  const counts = {};
  Object.values(state || {}).forEach((entry) => {
    counts[entry.category] = (counts[entry.category] || 0) + 1;
  });
  Object.keys(CATEGORY_KEYS).forEach((key) => {
    if ((summary.counts?.[key] || 0) !== (counts[key] || 0)) {
      problems.push(`site-summary.json count for ${key} does not match state-legislation.json`);
    }
  });
}

/**
 * published: { state } as the site serves it now.
 * candidate: { state, report, bills, siteSummary } from this run.
 * held: { state } from the last held run, or null.
 */
function validateRun({ published, candidate, held = null, acceptChanges = false, maxChanges = DEFAULT_MAX_CHANGES, currentYear }) {
  const year = currentYear || new Date().getUTCFullYear();
  const problems = [];
  const report = candidate.report || {};

  checkSchema(candidate.state, problems);
  if (!report.started_at) problems.push("run-report.json has no start time");
  if ((report.error_count || 0) > 0 || (report.errors || []).length > 0) {
    problems.push(`${report.error_count || report.errors.length} bill(s) failed to fetch or classify`);
  }
  if (!report.search_total) problems.push("the LegiScan search returned no bills");

  Object.keys(published.state || {}).forEach((geoId) => {
    if (!(geoId in (candidate.state || {}))) problems.push(`${geoId}: removed from the map`);
  });
  checkBillBacking(candidate.state, candidate.bills, year, problems);
  checkSummaryWording(candidate.state, candidate.bills, problems);
  checkSiteSummary(candidate.state, candidate.siteSummary, problems);

  const changes = stateChanges(published.state, candidate.state);
  const reproduced = Boolean(held?.state) && sameCategories(held.state, candidate.state);
  const capExceeded = changes.length > maxChanges;
  let capNote = null;
  if (capExceeded) {
    const overLimit = `${changes.length} states changed category, more than the limit of ${maxChanges} for one run`;
    if (acceptChanges) capNote = `${overLimit}. That is allowed here because the run was started with accept_changes.`;
    else if (reproduced) capNote = `${overLimit}. That is allowed here because this run came out the same as the last held run.`;
    else problems.push(overLimit);
  }

  return {
    result: problems.length ? "hold" : "pass",
    problems,
    changes,
    capExceeded,
    reproduced,
    capNote
  };
}

function formatSummary(outcome) {
  const lines = [];
  lines.push(outcome.result === "pass" ? "Result: published" : "Result: held, the site keeps the last published data");
  if (outcome.capNote) lines.push("", outcome.capNote);
  lines.push("", "State changes:");
  if (!outcome.changes.length) lines.push("- None");
  outcome.changes.forEach((item) => lines.push(`- ${item.state}: ${item.from || "none"} → ${item.to || "none"}`));
  if (outcome.problems.length) {
    lines.push("", "Problems:");
    outcome.problems.forEach((problem) => lines.push(`- ${problem}`));
  }
  return `${lines.join("\n")}\n`;
}

// What the run read and what it could not decide, from its report. None of this holds a
// run: a bill the classifier could not tell about makes no claim and is tried again.
function formatNotes(report = {}) {
  const lines = [];
  const text = report.text_stats;
  if (text) {
    lines.push(
      "Classifier input:",
      `- Judged from the bill text: ${text.from_text} (${text.excerpts} from an excerpt)`,
      `- Judged from the title and description only: ${text.from_title} (${text.no_document} with no text document)`,
      `- Text fetches that failed: ${text.fetch_failed}; documents that could not be read: ${text.unreadable}`,
      ""
    );
  }
  const uncertain = Array.isArray(report.uncertain) ? report.uncertain : [];
  lines.push(`Could not tell (no claim made; tried again on the next run): ${uncertain.length}`);
  uncertain.forEach((item) =>
    lines.push(
      `- ${item.state} ${item.bill_number}${item.tracked ? " (tracked; its record is kept)" : ""}: ${item.reason} [bill text ${
        item.text_available ? "read" : "not available"
      }]`
    )
  );
  return `${lines.join("\n")}\n`;
}

module.exports = { DEFAULT_MAX_CHANGES, STAGE_WORDS, stateChanges, validateRun, formatSummary, formatNotes };
