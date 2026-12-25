/**
 * bill-status.js
 * Works out each state's map category from its tracked bills and the 2025 report baseline.
 *
 * Gemini decides two things about a bill: whether it is relevant, and its kind
 * (anti-personhood, pro-personhood or functional regulation). LegiScan decides the stage
 * (passed, failed or pending). The category follows from both, so a state moves
 * when a bill's status moves, including downward when a session ends.
 */

const { CATEGORY_PRIORITY, STATE_ABBRS, stateToGeoId } = require("./personhood-logic");

const STATE_NAMES = {
  AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado",
  CT: "Connecticut", DE: "Delaware", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho",
  IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana",
  ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota",
  MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada",
  NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina",
  ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania",
  RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas",
  UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia",
  WI: "Wisconsin", WY: "Wyoming", DC: "District of Columbia", PR: "Puerto Rico",
  VI: "U.S. Virgin Islands", GU: "Guam", AS: "American Samoa", MP: "Northern Mariana Islands"
};

// LegiScan bill status codes.
const LEGISCAN_STATUS = { INTRODUCED: 1, ENGROSSED: 2, ENROLLED: 3, PASSED: 4, VETOED: 5, FAILED: 6 };

const KIND = { ANTI_PERSONHOOD: "ANTI_PERSONHOOD", PRO_PERSONHOOD: "PRO_PERSONHOOD", FUNCTIONAL: "FUNCTIONAL" };

// How much of a state's law an anti-personhood bill covers.
const SCOPES = ["ALL_LAW", "SOME_LAWS"];

// Gemini's category carries the bill's kind; its stage guess is ignored.
function kindFromCategory(category) {
  if (["ENACTED_ANTI_PERSONHOOD", "PENDING_LEGISLATION", "FAILED_ATTEMPTS"].includes(category)) {
    return KIND.ANTI_PERSONHOOD;
  }
  if (category === "PRO_PERSONHOOD") return KIND.PRO_PERSONHOOD;
  if (category === "FUNCTIONAL_REGULATION") return KIND.FUNCTIONAL;
  return null;
}

// Sessions that ended while LegiScan still shows them as open, by LegiScan's session id. A
// bill left over from one is dead, though LegiScan calls it introduced. An entry can go once
// the session's last year is past, because the year then decides.
const ENDED_SESSIONS = {
  // Alaska, 34th Legislature: both houses adjourned sine die on May 20, 2026.
  // https://www.akleg.gov/pdf/34/J/H2026-05-20.PDF (page 3003) and S2026-05-20.PDF
  2171: "2026-05-20"
};

function sessionEnded(session, currentYear) {
  if (!session) return false;
  if (Object.hasOwn(ENDED_SESSIONS, String(session.session_id))) return true;
  if (Number(session.sine_die) === 1 || Number(session.prior) === 1) return true;
  const yearEnd = Number(session.year_end);
  return Number.isFinite(yearEnd) && yearEnd > 0 && yearEnd < currentYear;
}

// PASSED, FAILED or PENDING, from LegiScan's own record of the bill.
function billStage(record, currentYear = new Date().getUTCFullYear()) {
  const status = Number(record.status);
  if (status === LEGISCAN_STATUS.PASSED) return "PASSED";
  if (status === LEGISCAN_STATUS.VETOED || status === LEGISCAN_STATUS.FAILED) return "FAILED";
  // An enrolled bill can still be signed after adjournment.
  if (status === LEGISCAN_STATUS.ENROLLED) return "PENDING";
  if (sessionEnded(record.session, currentYear)) return "FAILED";
  if (/sine die/i.test(record.last_action || "")) return "FAILED";
  return "PENDING";
}

// A stage that cannot change again, so the bill no longer needs re-fetching.
function isFinal(record, currentYear) {
  const status = Number(record.status);
  if (status === LEGISCAN_STATUS.ENROLLED) return false;
  return billStage(record, currentYear) !== "PENDING";
}

// Functional regulation counts once it is law; a pending or failed one moves nothing,
// because the map's pending and failed categories describe anti-personhood bills. A
// pro-personhood bill has no category on the map; data/state-bills.json lists it.
function billCategory(record, currentYear) {
  const stage = billStage(record, currentYear);
  if (record.kind === KIND.ANTI_PERSONHOOD) {
    if (stage === "PASSED") return "ENACTED_ANTI_PERSONHOOD";
    if (stage === "FAILED") return "FAILED_ATTEMPTS";
    return "PENDING_LEGISLATION";
  }
  if (record.kind === KIND.FUNCTIONAL && stage === "PASSED") return "FUNCTIONAL_REGULATION";
  return null;
}

function yearOf(date) {
  const match = String(date || "").match(/^(\d{4})/);
  return match ? match[1] : null;
}

function billLabel(record, currentYear) {
  const stage = billStage(record, currentYear);
  if (stage === "PASSED") return `Enacted ${yearOf(record.status_date) || ""}`.trim();
  if (stage === "FAILED") {
    // A bill that nobody voted down dies when its session ends, which can be the year
    // after its last action.
    const ruled = [LEGISCAN_STATUS.VETOED, LEGISCAN_STATUS.FAILED].includes(Number(record.status));
    const year =
      (!ruled && yearOf(record.session?.year_end)) || yearOf(record.last_action_date) || yearOf(record.status_date);
    return `Failed ${year || ""}`.trim();
  }
  const introduced = yearOf(record.introduced_date);
  return introduced ? `Pending, introduced ${introduced}` : "Pending";
}

function billEntry(record, currentYear) {
  return {
    category: billCategory(record, currentYear),
    summary: `${record.bill_number} (${billLabel(record, currentYear)}): ${record.summary}`,
    source: record.source,
    citation: record.citation || record.source,
    basis: "bill",
    bill_id: record.bill_id,
    bill_number: record.bill_number,
    legiscan_status: Number(record.status) || null,
    status_date: record.status_date || null,
    ...(record.judged_from ? { judged_from: record.judged_from } : {}),
    ...(record.text_state_link ? { text_link: record.text_state_link } : {})
  };
}

function sortKeys(object) {
  return Object.keys(object)
    .sort()
    .reduce((acc, key) => {
      acc[key] = object[key];
      return acc;
    }, {});
}

// Most recent activity first, so a state shows its newest bill within a category.
function activityDate(record) {
  return String(record.last_action_date || record.status_date || "");
}

/**
 * Recomputes every state from scratch: the best-ranked of its baseline entry and its bills.
 * baseline: { "US-XX": entry } from the 2025 report. bills: { bill_id: record }.
 */
function computeStateData(baseline, bills, currentYear = new Date().getUTCFullYear()) {
  const result = {};
  Object.entries(baseline || {}).forEach(([geoId, entry]) => {
    result[geoId] = { ...entry, basis: entry.basis || "report" };
  });

  const ordered = Object.values(bills || {}).sort((a, b) => activityDate(b).localeCompare(activityDate(a)));
  ordered.forEach((record) => {
    const state = String(record.state || "").toUpperCase();
    if (!STATE_ABBRS.includes(state)) return;
    const category = billCategory(record, currentYear);
    if (!category) return;
    const geoId = stateToGeoId(state);
    const current = result[geoId];
    const currentPriority = current ? CATEGORY_PRIORITY[current.category] ?? Infinity : Infinity;
    // Strictly better only, so the newest bill wins a tie.
    if (CATEGORY_PRIORITY[category] < currentPriority) {
      result[geoId] = billEntry(record, currentYear);
    }
  });
  return sortKeys(result);
}

function joinNames(names) {
  if (names.length <= 1) return names.join("");
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
}

// The derived numbers and phrases the website shows, so no page carries typed counts.
function buildSiteSummary(stateData, { asOf, runId } = {}) {
  const byCategory = {};
  Object.keys(CATEGORY_PRIORITY).forEach((key) => {
    byCategory[key] = [];
  });
  Object.entries(stateData).forEach(([geoId, entry]) => {
    const code = geoId.replace(/^US-/, "");
    if (!byCategory[entry.category]) return;
    byCategory[entry.category].push({ code, name: STATE_NAMES[code] || code });
  });
  Object.values(byCategory).forEach((list) => list.sort((a, b) => a.name.localeCompare(b.name)));

  const counts = Object.fromEntries(Object.entries(byCategory).map(([key, list]) => [key, list.length]));
  const enactedNames = byCategory.ENACTED_ANTI_PERSONHOOD.map((item) => item.name);
  return {
    as_of: asOf || null,
    run_id: runId ?? null,
    states_tracked: Object.keys(stateData).length,
    counts,
    states: byCategory,
    enacted_names_text: joinNames(enactedNames)
  };
}

module.exports = {
  STATE_NAMES,
  LEGISCAN_STATUS,
  KIND,
  SCOPES,
  kindFromCategory,
  sessionEnded,
  billStage,
  isFinal,
  billCategory,
  billLabel,
  billEntry,
  computeStateData,
  buildSiteSummary,
  joinNames
};
