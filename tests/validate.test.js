const { test, describe } = require("node:test");
const assert = require("node:assert");
const { validateRun, STAGE_WORDS } = require("../scripts/lib/validate");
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

  test("the note about a limit that was not applied is true whether the run publishes or is held", () => {
    const state = {
      ...published.state,
      "US-MO": entry("FAILED_ATTEMPTS"),
      "US-OH": entry("FAILED_ATTEMPTS"),
      "US-SC": entry("FAILED_ATTEMPTS"),
      "US-TN": entry("FAILED_ATTEMPTS")
    };
    const overLimit = "4 states changed category, more than the limit of 3 for one run";
    const reproduced = validateRun({ published, candidate: candidateFrom(state), held: { state }, currentYear: YEAR });
    assert.strictEqual(reproduced.result, "pass");
    assert.strictEqual(reproduced.capNote, `${overLimit}. That is allowed here because this run came out the same as the last held run.`);
    const accepted = validateRun({ published, candidate: candidateFrom(state), acceptChanges: true, currentYear: YEAR });
    assert.strictEqual(accepted.capNote, `${overLimit}. That is allowed here because the run was started with accept_changes.`);

    // Reproduced, but a bill failed: the run is held for that, and the note must not say it published.
    const heldAnyway = validateRun({
      published,
      candidate: candidateFrom(state, {}, { error_count: 1 }),
      held: { state },
      currentYear: YEAR
    });
    assert.strictEqual(heldAnyway.result, "hold");
    assert.deepStrictEqual(heldAnyway.problems, ["1 bill(s) failed to fetch or classify"]);
    assert.strictEqual(heldAnyway.capNote, reproduced.capNote);
    assert.doesNotMatch(heldAnyway.capNote, /publish/);
  });

  test("a full review after a model change gets the same checks as any other run", () => {
    const modelChange = { model: "gemini-4-hydrogen", previous_model: "gemini-3.8-flash", model_changed: true };

    const bills = { 10: passedBill };
    const small = computeStateData(published.state, bills, YEAR);
    const smallOutcome = validateRun({ published, candidate: candidateFrom(small, bills, modelChange), currentYear: YEAR });
    assert.strictEqual(smallOutcome.result, "pass", smallOutcome.problems.join("; "));

    const many = {
      ...published.state,
      "US-MO": entry("FAILED_ATTEMPTS"),
      "US-OH": entry("FAILED_ATTEMPTS"),
      "US-SC": entry("FAILED_ATTEMPTS"),
      "US-TN": entry("FAILED_ATTEMPTS")
    };
    const candidate = candidateFrom(many, {}, modelChange);
    const held = validateRun({ published, candidate, currentYear: YEAR });
    assert.strictEqual(held.result, "hold");
    assert.ok(held.problems.some((p) => p.includes("more than the limit of 3 for one run")));
    assert.strictEqual(validateRun({ published, candidate, held: { state: many }, currentYear: YEAR }).result, "pass");
    assert.strictEqual(validateRun({ published, candidate, acceptChanges: true, currentYear: YEAR }).result, "pass");

    const worded = { 10: { ...passedBill, summary: "This enacted bill says AI is not a person." } };
    const wordedState = computeStateData(published.state, worded, YEAR);
    const wordedOutcome = validateRun({ published, candidate: candidateFrom(wordedState, worded, modelChange), currentYear: YEAR });
    assert.strictEqual(wordedOutcome.result, "hold");
    assert.ok(wordedOutcome.problems.some((p) => p.includes('summary says "enacted"')));
  });

  test("a report that carries token usage is accepted as before", () => {
    const usage = { requests: 5, input_tokens: 1000, output_tokens: 150, thinking_tokens: 2500, total_tokens: 3650, requests_without_usage: 1 };
    const bills = { 10: passedBill };
    const state = computeStateData(published.state, bills, YEAR);
    const outcome = validateRun({ published, candidate: candidateFrom(state, bills, { usage }), currentYear: YEAR });
    assert.strictEqual(outcome.result, "pass", outcome.problems.join("; "));
  });

  test("a site summary that disagrees with the map is held", () => {
    const candidate = candidateFrom(published.state);
    candidate.siteSummary.counts.ENACTED_ANTI_PERSONHOOD = 5;
    assert.strictEqual(validateRun({ published, candidate, currentYear: YEAR }).result, "hold");
  });

  test("a shown summary that names a stage is held (Oklahoma HB3546, Dec 2026)", () => {
    const okBill = {
      bill_id: 2080145,
      state: "OK",
      bill_number: "HB3546",
      kind: "ANTI_PERSONHOOD",
      summary: "Oklahoma House Bill 3546 is active legislation addressing the legal personhood status of artificial intelligence systems.",
      source: "https://legiscan.com/OK/bill/HB3546/2026",
      status: 2,
      status_date: "2026-03-24",
      last_action: "Placed on General Order",
      session: { year_end: 2026, sine_die: 1 }
    };
    const bills = { 2080145: okBill };
    const state = computeStateData(published.state, bills, YEAR);
    assert.strictEqual(state["US-OK"].category, "FAILED_ATTEMPTS");
    const outcome = validateRun({ published, candidate: candidateFrom(state, bills), currentYear: YEAR });
    assert.strictEqual(outcome.result, "hold");
    assert.ok(outcome.problems.some((p) => p.includes('US-OK: HB3546\'s summary says "active legislation"')));
  });

  test("stage words from the held Dec 2026 run are caught; digest-style summaries are not", () => {
    [
      "Oklahoma House Bill 3546 is active legislation addressing the legal personhood status of artificial intelligence systems.",
      "Missouri HB2286 is a pending bill that prohibits governmental entities from recognizing legal personhood.",
      "This enacted bill clarifies that the definition of a 'person' does not include artificial intelligence.",
      "Wisconsin Assembly Bill 959 sought to define the legal status of artificial intelligence, but failed to pass."
    ].forEach((summary) => assert.match(summary, STAGE_WORDS));
    [
      "Provides that artificial intelligence systems cannot be granted legal personhood.",
      "Prohibits a nonhuman entity, including AI, from using protected medical titles such as 'Registered nurse'.",
      "Requires active human supervision of AI systems used in hiring.",
      "Amends the definition of 'person' in the Government Code to exclude artificial intelligence."
    ].forEach((summary) => assert.doesNotMatch(summary, STAGE_WORDS));
  });
});
