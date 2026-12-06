const { test, describe } = require("node:test");
const assert = require("node:assert");
const { validateRun } = require("../scripts/lib/validate");
const { computeStateData, buildSiteSummary } = require("../scripts/lib/bill-status");

const YEAR = 2026;
const entry = (category) => ({ category, summary: "Summary.", source: "2025 report", citation: "2025 report" });
const published = {
  state: {
    "US-ID": entry("ENACTED_ANTI_PERSONHOOD"),
    "US-UT": entry("ENACTED_ANTI_PERSONHOOD"),
    "US-CA": entry("NO_SPECIFIC_ACTION")
  }
};
const passedBill = {
  bill_id: 10,
  state: "CA",
  bill_number: "SB1159",
  kind: "ANTI_PERSONHOOD",
  summary: "AI is not a person.",
  source: "https://legiscan.com/CA/bill/SB1159/2025",
  status: 4,
  status_date: "2026-09-30",
  session: { year_end: 2026 }
};

function candidateFrom(state, bills = {}, reportOverrides = {}) {
  return {
    state,
    bills,
    siteSummary: buildSiteSummary(state),
    report: { started_at: "2026-12-06T00:00:00Z", search_total: 200, error_count: 0, errors: [], ...reportOverrides }
  };
}

describe("validateRun", () => {
  test("a small, backed change publishes", () => {
    const bills = { 10: passedBill };
    const state = computeStateData(published.state, bills, YEAR);
    const outcome = validateRun({ published, candidate: candidateFrom(state, bills), currentYear: YEAR });
    assert.strictEqual(outcome.result, "pass", outcome.problems.join("; "));
    assert.deepStrictEqual(outcome.changes, [
      { state: "US-CA", from: "NO_SPECIFIC_ACTION", to: "ENACTED_ANTI_PERSONHOOD" }
    ]);
  });

  test("an enacted entry without a passed bill is held", () => {
    const state = { ...published.state, "US-CA": { ...entry("ENACTED_ANTI_PERSONHOOD"), basis: "bill", bill_id: 10 } };
    const bills = { 10: { ...passedBill, status: 1 } };
    const outcome = validateRun({ published, candidate: candidateFrom(state, bills), currentYear: YEAR });
    assert.strictEqual(outcome.result, "hold");
    assert.ok(outcome.problems.some((p) => p.includes("not passed in LegiScan")));
  });

  test("errors, removed states and bad categories are held", () => {
    const state = { "US-ID": entry("ENACTED_ANTI_PERSONHOOD"), "US-UT": entry("MAYBE") };
    const outcome = validateRun({
      published,
      candidate: candidateFrom(state, {}, { error_count: 1, errors: [{ bill_id: 1, message: "x" }] }),
      currentYear: YEAR
    });
    assert.strictEqual(outcome.result, "hold");
    const text = outcome.problems.join("\n");
    assert.match(text, /failed to fetch or classify/);
    assert.match(text, /US-CA: removed/);
    assert.match(text, /US-UT: unknown category/);
  });

  test("an empty search is held", () => {
    const outcome = validateRun({
      published,
      candidate: candidateFrom(published.state, {}, { search_total: 0 }),
      currentYear: YEAR
    });
    assert.strictEqual(outcome.result, "hold");
  });

  test("more changes than the limit are held, then pass when reproduced or accepted", () => {
    const state = {
      ...published.state,
      "US-MO": entry("FAILED_ATTEMPTS"),
      "US-OH": entry("FAILED_ATTEMPTS"),
      "US-SC": entry("FAILED_ATTEMPTS"),
      "US-TN": entry("FAILED_ATTEMPTS")
    };
    const candidate = candidateFrom(state);
    assert.strictEqual(validateRun({ published, candidate, currentYear: YEAR }).result, "hold");
    assert.strictEqual(validateRun({ published, candidate, held: { state }, currentYear: YEAR }).result, "pass");
    assert.strictEqual(validateRun({ published, candidate, acceptChanges: true, currentYear: YEAR }).result, "pass");
    const different = { state: { ...state, "US-TN": entry("PENDING_LEGISLATION") } };
    assert.strictEqual(validateRun({ published, candidate, held: different, currentYear: YEAR }).result, "hold");
  });

  test("a site summary that disagrees with the map is held", () => {
    const candidate = candidateFrom(published.state);
    candidate.siteSummary.counts.ENACTED_ANTI_PERSONHOOD = 5;
    assert.strictEqual(validateRun({ published, candidate, currentYear: YEAR }).result, "hold");
  });
});
