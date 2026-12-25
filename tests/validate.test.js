const { test, describe } = require("node:test");
const assert = require("node:assert");
const { validateRun, formatNotes, STAGE_WORDS } = require("../scripts/lib/validate");
const { computeStateData, buildSiteSummary } = require("../scripts/lib/bill-status");
const { buildStateBills } = require("../scripts/lib/state-bills");
const { handKeptFor } = require("./fixtures/hand-kept");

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
    stateBills: buildStateBills(bills, handKeptFor(state), { currentYear: YEAR }),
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

  describe("the list of every bill", () => {
    const older = { ...passedBill, bill_id: 11, bill_number: "SB9", status: 1, session: { year_end: 2024 }, summary: "AI has no rights." };
    const bills = { 10: passedBill, 11: older };
    const state = computeStateData(published.state, bills, YEAR);
    const problemsWith = (change) => {
      const candidate = candidateFrom(state, bills);
      change(candidate.stateBills);
      return validateRun({ published, candidate, currentYear: YEAR }).problems;
    };

    test("passes when it is whole, and a run without it is held", () => {
      assert.deepStrictEqual(problemsWith(() => {}), []);
      const candidate = { ...candidateFrom(state, bills), stateBills: null };
      assert.deepStrictEqual(validateRun({ published, candidate, currentYear: YEAR }).problems, ["state-bills.json is missing"]);
    });

    test("a tracked bill that is left out, or shown at another stage, is held", () => {
      const left = problemsWith((list) => list.states["US-CA"].bills.pop());
      assert.ok(left.some((p) => p.includes("US-CA: SB9 is tracked but not in state-bills.json")), left.join("; "));
      const moved = problemsWith((list) => (list.states["US-CA"].bills[1].stage = "PENDING"));
      assert.ok(moved.some((p) => p.includes("SB9 is PENDING in state-bills.json")), moved.join("; "));
    });

    test("a list that does not add up to the map is held, in both directions", () => {
      const without = problemsWith((list) => delete list.states["US-ID"]);
      assert.ok(without.some((p) => p === "US-ID: the map shows ENACTED_ANTI_PERSONHOOD but state-bills.json lists no bill"));
      const turned = problemsWith((list) => (list.states["US-UT"].bills[0].direction = "NEITHER"));
      assert.ok(turned.some((p) => p.includes("US-UT: the map shows ENACTED_ANTI_PERSONHOOD but its listed bills add up to FUNCTIONAL_REGULATION")));
    });

    test("a stage word in the summary of a bill the map does not show is held", () => {
      const worded = { ...bills, 11: { ...older, summary: "Is a failed bill about AI." } };
      const outcome = validateRun({ published, candidate: candidateFrom(state, worded), currentYear: YEAR });
      assert.deepStrictEqual(outcome.problems, ['US-CA: SB9\'s summary says "failed"; the stage must come only from LegiScan']);
    });

    test("a stage word is held when a later bill has the same number, from another session", () => {
      const twice = { ...bills, 11: { ...older, summary: "Is a failed bill about AI." }, 12: { ...older, bill_id: 12 } };
      const outcome = validateRun({ published, candidate: candidateFrom(state, twice), currentYear: YEAR });
      assert.ok(outcome.problems.includes('US-CA: SB9\'s summary says "failed"; the stage must come only from LegiScan'));
    });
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

describe("bills the classifier could not tell about", () => {
  const uncertain = [
    { bill_id: 20, state: "TX", bill_number: "HB1", reason: "the text does not say what a person is", cause: "model", text_available: true, tracked: false },
    { bill_id: 30, state: "OH", bill_number: "HB469", reason: "the amendment is unclear", cause: "model", text_available: false, tracked: true }
  ];
  const text_stats = { from_text: 5, from_title: 3, excerpts: 1, no_document: 2, requested: 7, cache_hits: 0, fetch_failed: 1, unreadable: 1 };

  test("they do not hold a run, however many there are", () => {
    const bills = { 10: passedBill };
    const state = computeStateData(published.state, bills, YEAR);
    const many = Array.from({ length: 40 }, (_, index) => ({ ...uncertain[0], bill_id: 100 + index, bill_number: `HB${index}` }));
    const candidate = candidateFrom(state, bills, { uncertain: many, uncertain_count: many.length, text_stats });
    const outcome = validateRun({ published, candidate, currentYear: YEAR });
    assert.strictEqual(outcome.result, "pass", outcome.problems.join("; "));
    assert.deepStrictEqual(outcome.problems, []);
  });

  test("the notes count what was read and list each bill with its reason", () => {
    assert.strictEqual(
      formatNotes({ text_stats, uncertain }),
      [
        "Classifier input:",
        "- Judged from the bill text: 5 (1 from an excerpt)",
        "- Judged from the title and description only: 3 (2 with no text document)",
        "- Text fetches that failed: 1; documents that could not be read: 1",
        "",
        "Could not tell (no claim made; tried again on the next run): 2",
        "- TX HB1: the text does not say what a person is [bill text read]",
        "- OH HB469 (tracked; its record is kept): the amendment is unclear [bill text not available]",
        ""
      ].join("\n")
    );
  });

  test("a report from before these fields existed gives a count of none", () => {
    assert.strictEqual(formatNotes({}), "Could not tell (no claim made; tried again on the next run): 0\n");
    assert.strictEqual(formatNotes(undefined), "Could not tell (no claim made; tried again on the next run): 0\n");
  });
});
