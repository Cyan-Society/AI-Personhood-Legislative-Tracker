/**
 * state-bills.js
 * Lists every bill the tracker has found for each state, with its stage and which way it
 * points. data/state-legislation.json shows one entry a state; data/state-bills.json,
 * built here, shows them all.
 *
 * Two sources: the tracked bills (data/relevant-bills.json, kept by the daily run) and
 * data/hand-kept-bills.json, for bills the search does not return, such as laws from
 * sessions before the tracker began. Federal bills are tracked but not listed here.
 */

const { STATE_ABBRS, stateToGeoId } = require("./personhood-logic");
const { KIND, SCOPES, STATE_NAMES, billStage, billLabel } = require("./bill-status");

// Which way a bill points on the legal status of AI.
//   DENIES    denies AI legal personhood, or excludes AI from a legal definition of "person"
//   PROTECTS  recognizes legal personhood in AI, or gives AI legal protections in AI's own right
//   NEITHER   regulates AI, or keeps a role for humans, without deciding AI's legal status
const DIRECTION = { DENIES: "DENIES", PROTECTS: "PROTECTS", NEITHER: "NEITHER" };

const DIRECTION_OF_KIND = {
  [KIND.ANTI_PERSONHOOD]: DIRECTION.DENIES,
  [KIND.PRO_PERSONHOOD]: DIRECTION.PROTECTS,
  [KIND.FUNCTIONAL]: DIRECTION.NEITHER
};

const STAGES = ["PASSED", "PENDING", "FAILED"];

function directionOf(record) {
  return DIRECTION_OF_KIND[record.kind] || null;
}

// "HB0249" -> "HB 249". A number in another form is left as LegiScan gives it.
function formatBillNumber(billNumber) {
  const match = /^([A-Z]+)0*(\d+)([A-Z]*)$/.exec(String(billNumber || ""));
  return match ? `${match[1]} ${match[2]}${match[3]}` : String(billNumber || "");
}

// Only a bill that denies has a scope: whether it covers all of the state's law or some laws.
function scopeOf(record) {
  return record.kind === KIND.ANTI_PERSONHOOD && SCOPES.includes(record.scope) ? record.scope : null;
}

function sessionYears(session) {
  const start = Number(session?.year_start) || null;
  return { year_start: start, year_end: Number(session?.year_end) || start };
}

// Tennessee passes one of two companion bills, and LegiScan gives both the status "passed".
function trackedLabel(record, currentYear) {
  const label = billLabel(record, currentYear);
  const byCompanion = billStage(record, currentYear) === "PASSED" && /^comp\. became pub\. ch\./i.test(record.last_action || "");
  return byCompanion ? `${label}, through its companion bill` : label;
}

function trackedEntry(record, currentYear) {
  return {
    number: formatBillNumber(record.bill_number),
    bill_number: record.bill_number,
    title: record.title || "",
    session: sessionYears(record.session),
    stage: billStage(record, currentYear),
    label: trackedLabel(record, currentYear),
    direction: directionOf(record),
    scope: scopeOf(record),
    summary: record.summary,
    state_link: record.citation && record.citation !== record.source ? record.citation : null,
    text_link: record.text_state_link || null,
    legiscan_link: record.source || null,
    introduced_date: record.introduced_date || null,
    status_date: record.status_date || null,
    last_action_date: record.last_action_date || null,
    basis: "bill",
    bill_id: record.bill_id
  };
}

function handKeptEntry(record) {
  return {
    number: formatBillNumber(record.bill_number),
    bill_number: record.bill_number,
    title: record.title,
    session: sessionYears(record.session),
    stage: record.stage,
    label: `${record.stage === "PASSED" ? "Enacted" : "Failed"} ${record.stage_year}`,
    direction: directionOf(record),
    scope: scopeOf(record),
    ...(record.law ? { law: record.law } : {}),
    summary: record.summary,
    state_link: record.state_link,
    text_link: record.text_link || null,
    legiscan_link: null,
    introduced_date: null,
    status_date: null,
    last_action_date: null,
    basis: "hand",
    checked_on: record.checked_on
  };
}

// The same bill, however its number is padded: same state, number and overlapping session.
function sameBill(a, b) {
  return (
    a.number === b.number &&
    a.session.year_start <= b.session.year_end &&
    b.session.year_start <= a.session.year_end
  );
}

function lastYear(entry) {
  return /\d{4}/.exec(entry.label)?.[0] || "";
}

// Bills that take a side come first, then laws, open bills and failed ones, newest first.
function compareEntries(a, b) {
  const side = (entry) => (entry.direction === DIRECTION.NEITHER ? 1 : 0);
  const date = (entry) => entry.last_action_date || entry.status_date || lastYear(entry);
  return (
    side(a) - side(b) ||
    STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) ||
    date(b).localeCompare(date(a)) ||
    a.number.localeCompare(b.number)
  );
}

// ALL_LAW when one law in force covers all of the state's law; SOME_LAWS when each covers
// only some; null when a bill's scope is not known yet.
function widestScope(entries) {
  if (entries.some((entry) => entry.scope === "ALL_LAW")) return "ALL_LAW";
  return entries.every((entry) => entry.scope === "SOME_LAWS") ? "SOME_LAWS" : null;
}

/**
 * bills: { bill_id: record } from relevant-bills.json. handKept: the list in
 * hand-kept-bills.json. A tracked bill replaces a hand-kept record of the same bill.
 */
function buildStateBills(bills, handKept, { asOf, runId, currentYear = new Date().getUTCFullYear() } = {}) {
  const byState = {};
  const add = (state, entry) => {
    const geoId = stateToGeoId(state);
    if (!byState[geoId]) byState[geoId] = { name: STATE_NAMES[state] || state, bills: [] };
    byState[geoId].bills.push(entry);
  };

  Object.values(bills || {}).forEach((record) => {
    const state = String(record.state || "").toUpperCase();
    if (STATE_ABBRS.includes(state)) add(state, trackedEntry(record, currentYear));
  });
  (handKept || []).forEach((record) => {
    const entry = handKeptEntry(record);
    const listed = byState[stateToGeoId(record.state)]?.bills || [];
    if (!listed.some((other) => sameBill(other, entry))) add(record.state, entry);
  });

  const states = {};
  Object.keys(byState)
    .sort()
    .forEach((geoId) => {
      states[geoId] = { name: byState[geoId].name, bills: byState[geoId].bills.sort(compareEntries) };
    });

  const all = Object.values(states).flatMap((state) => state.bills);
  const statesWith = (stage, direction) =>
    Object.entries(states)
      .map(([geoId, state]) => ({
        code: geoId.replace(/^US-/, ""),
        name: state.name,
        matching: state.bills.filter((entry) => entry.stage === stage && entry.direction === direction)
      }))
      .filter((state) => state.matching.length)
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ code, name, matching }) => ({
        code,
        name,
        ...(direction === DIRECTION.DENIES ? { scope: widestScope(matching) } : {})
      }));

  return {
    as_of: asOf || null,
    run_id: runId ?? null,
    counts: {
      states: Object.keys(states).length,
      bills: all.length,
      by_stage: Object.fromEntries(STAGES.map((key) => [key, all.filter((entry) => entry.stage === key).length])),
      by_direction: Object.fromEntries(
        Object.values(DIRECTION).map((key) => [key, all.filter((entry) => entry.direction === key).length])
      )
    },
    states_with: {
      enacted_denies: statesWith("PASSED", DIRECTION.DENIES),
      pending_denies: statesWith("PENDING", DIRECTION.DENIES),
      enacted_protects: statesWith("PASSED", DIRECTION.PROTECTS),
      pending_protects: statesWith("PENDING", DIRECTION.PROTECTS)
    },
    states
  };
}

// The map category that a state's listed bills add up to. The map and the list are built
// apart, so validate.js uses this to check that they agree.
function categoryFromEntries(entries) {
  const has = (direction, stage) => entries.some((entry) => entry.direction === direction && entry.stage === stage);
  if (has(DIRECTION.DENIES, "PASSED")) return "ENACTED_ANTI_PERSONHOOD";
  if (has(DIRECTION.NEITHER, "PASSED")) return "FUNCTIONAL_REGULATION";
  if (has(DIRECTION.DENIES, "PENDING")) return "PENDING_LEGISLATION";
  if (has(DIRECTION.DENIES, "FAILED")) return "FAILED_ATTEMPTS";
  return "NO_SPECIFIC_ACTION";
}

module.exports = { DIRECTION, STAGES, formatBillNumber, buildStateBills, categoryFromEntries };
