const { test, describe } = require("node:test");
const assert = require("node:assert");
const {
  kindFromCategory,
  billStage,
  billLabel,
  billCategory,
  isFinal,
  computeStateData,
  buildSiteSummary,
  joinNames
} = require("../scripts/lib/bill-status");

const YEAR = 2026;
const bill = (overrides) => ({
  bill_id: 1,
  state: "CA",
  bill_number: "SB1",
  kind: "ANTI_PERSONHOOD",
  summary: "Says AI is not a person.",
  source: "https://legiscan.com/CA/bill/SB1/2026",
  citation: "https://leginfo.example/SB1",
  status: 1,
  status_date: "2026-02-01",
  last_action: "Introduced",
  last_action_date: "2026-02-01",
  introduced_date: "2026-02-01",
  session: { year_start: 2025, year_end: 2026, sine_die: 0, prior: 0 },
  ...overrides
});

describe("kindFromCategory", () => {
  test("anti-personhood categories share one kind", () => {
    ["ENACTED_ANTI_PERSONHOOD", "PENDING_LEGISLATION", "FAILED_ATTEMPTS"].forEach((category) => {
      assert.strictEqual(kindFromCategory(category), "ANTI_PERSONHOOD");
    });
  });
  test("functional and none", () => {
    assert.strictEqual(kindFromCategory("FUNCTIONAL_REGULATION"), "FUNCTIONAL");
    assert.strictEqual(kindFromCategory("NO_SPECIFIC_ACTION"), null);
  });
});

describe("billStage", () => {
  test("passed, vetoed and failed come from LegiScan status", () => {
    assert.strictEqual(billStage(bill({ status: 4 }), YEAR), "PASSED");
    assert.strictEqual(billStage(bill({ status: 5 }), YEAR), "FAILED");
    assert.strictEqual(billStage(bill({ status: 6 }), YEAR), "FAILED");
  });
  test("an open bill is pending", () => {
    assert.strictEqual(billStage(bill({ status: 2 }), YEAR), "PENDING");
  });
  test("a session that adjourned sine die ends an open bill", () => {
    assert.strictEqual(billStage(bill({ session: { year_end: 2026, sine_die: 1 } }), YEAR), "FAILED");
    assert.strictEqual(billStage(bill({ session: { year_end: 2025 } }), YEAR), "FAILED");
    assert.strictEqual(billStage(bill({ last_action: "Died in committee at sine die adjournment" }), YEAR), "FAILED");
  });
  test("a session known to be over ends an open bill, though LegiScan still shows the session as open", () => {
    const alaska = { session_id: 2171, year_start: 2025, year_end: 2026, sine_die: 0, prior: 0 };
    const open = bill({ state: "AK", last_action_date: "2026-01-20", session: alaska });
    assert.strictEqual(billStage(open, YEAR), "FAILED");
    assert.strictEqual(billLabel(open, YEAR), "Failed 2026");
    assert.strictEqual(billStage(bill({ session: { ...alaska, session_id: 2172 } }), YEAR), "PENDING");
  });
  test("an enrolled bill can still be signed after adjournment", () => {
    const enrolled = bill({ status: 3, session: { year_end: 2026, sine_die: 1 } });
    assert.strictEqual(billStage(enrolled, YEAR), "PENDING");
    assert.strictEqual(isFinal(enrolled, YEAR), false);
  });
  test("final stages stop re-checks", () => {
    assert.strictEqual(isFinal(bill({ status: 4 }), YEAR), true);
    assert.strictEqual(isFinal(bill({ status: 1 }), YEAR), false);
  });
});

describe("billCategory", () => {
  test("anti-personhood bills follow their stage", () => {
    assert.strictEqual(billCategory(bill({ status: 4 }), YEAR), "ENACTED_ANTI_PERSONHOOD");
    assert.strictEqual(billCategory(bill({ status: 6 }), YEAR), "FAILED_ATTEMPTS");
    assert.strictEqual(billCategory(bill({ status: 1 }), YEAR), "PENDING_LEGISLATION");
  });
  test("functional bills count only once passed", () => {
    assert.strictEqual(billCategory(bill({ kind: "FUNCTIONAL", status: 4 }), YEAR), "FUNCTIONAL_REGULATION");
    assert.strictEqual(billCategory(bill({ kind: "FUNCTIONAL", status: 1 }), YEAR), null);
    assert.strictEqual(billCategory(bill({ kind: "FUNCTIONAL", status: 6 }), YEAR), null);
  });
});

describe("computeStateData", () => {
  const baseline = {
    "US-CA": { category: "NO_SPECIFIC_ACTION", summary: "None in 2025.", source: "2025 report", citation: "2025 report" },
    "US-WA": { category: "FAILED_ATTEMPTS", summary: "HB 2029 failed.", source: "2025 report", citation: "2025 report" }
  };

  test("a passed bill outranks the baseline and cites the bill", () => {
    const result = computeStateData(baseline, { 1: bill({ status: 4, status_date: "2026-09-30" }) }, YEAR);
    assert.strictEqual(result["US-CA"].category, "ENACTED_ANTI_PERSONHOOD");
    assert.strictEqual(result["US-CA"].basis, "bill");
    assert.strictEqual(result["US-CA"].bill_id, 1);
    assert.match(result["US-CA"].summary, /^SB1 \(Enacted 2026\): /);
  });

  test("a bill entry says what it was judged from and links the state's copy of the text", () => {
    const fromText = bill({ judged_from: "text", text_state_link: "https://leginfo.example/SB1/text", text_url: "https://legiscan.com/CA/text/SB1/id/11" });
    const result = computeStateData(baseline, { 1: fromText }, YEAR);
    assert.strictEqual(result["US-CA"].judged_from, "text");
    assert.strictEqual(result["US-CA"].text_link, "https://leginfo.example/SB1/text");

    const fromTitle = computeStateData(baseline, { 1: bill({ judged_from: "title", text_state_link: null }) }, YEAR);
    assert.strictEqual(fromTitle["US-CA"].judged_from, "title");
    assert.strictEqual("text_link" in fromTitle["US-CA"], false);
  });

  test("a record written before the text was read, and a baseline entry, get neither field", () => {
    const result = computeStateData(baseline, { 1: bill() }, YEAR);
    assert.strictEqual("judged_from" in result["US-CA"], false);
    assert.strictEqual("text_link" in result["US-CA"], false);
    assert.deepStrictEqual(Object.keys(result["US-WA"]).sort(), ["basis", "category", "citation", "source", "summary"]);
  });

  test("a state falls back when its pending bill dies", () => {
    const pending = computeStateData(baseline, { 2: bill({ bill_id: 2, state: "WA" }) }, YEAR);
    assert.strictEqual(pending["US-WA"].category, "PENDING_LEGISLATION");
    const died = computeStateData(
      baseline,
      { 2: bill({ bill_id: 2, state: "WA", session: { year_end: 2026, sine_die: 1 } }) },
      YEAR
    );
    assert.strictEqual(died["US-WA"].category, "FAILED_ATTEMPTS");
    assert.strictEqual(died["US-WA"].basis, "report");
  });

  test("a state with only a dead bill shows a failed attempt", () => {
    const result = computeStateData({}, { 3: bill({ bill_id: 3, state: "TN", status: 6 }) }, YEAR);
    assert.strictEqual(result["US-TN"].category, "FAILED_ATTEMPTS");
  });

  test("the newest bill wins within a category", () => {
    const result = computeStateData(
      {},
      {
        4: bill({ bill_id: 4, state: "MO", bill_number: "HB1", last_action_date: "2026-01-01" }),
        5: bill({ bill_id: 5, state: "MO", bill_number: "HB2", last_action_date: "2026-12-01" })
      },
      YEAR
    );
    assert.strictEqual(result["US-MO"].bill_number, "HB2");
  });

  test("unknown states and bills without a map effect are ignored", () => {
    const result = computeStateData(
      {},
      { 6: bill({ bill_id: 6, state: "US" }), 7: bill({ bill_id: 7, state: "NY", kind: "FUNCTIONAL" }) },
      YEAR
    );
    assert.deepStrictEqual(result, {});
  });
});

describe("buildSiteSummary", () => {
  test("counts states and names the enacted ones", () => {
    const summary = buildSiteSummary(
      {
        "US-UT": { category: "ENACTED_ANTI_PERSONHOOD" },
        "US-ID": { category: "ENACTED_ANTI_PERSONHOOD" },
        "US-CA": { category: "ENACTED_ANTI_PERSONHOOD" },
        "US-OH": { category: "PENDING_LEGISLATION" }
      },
      { asOf: "2026-12-06T00:00:00Z", runId: 9 }
    );
    assert.strictEqual(summary.counts.ENACTED_ANTI_PERSONHOOD, 3);
    assert.strictEqual(summary.counts.PENDING_LEGISLATION, 1);
    assert.strictEqual(summary.counts.FAILED_ATTEMPTS, 0);
    assert.strictEqual(summary.enacted_names_text, "California, Idaho, and Utah");
    assert.deepStrictEqual(summary.states.PENDING_LEGISLATION, [{ code: "OH", name: "Ohio" }]);
    assert.strictEqual(summary.states_tracked, 4);
  });
  test("joinNames", () => {
    assert.strictEqual(joinNames([]), "");
    assert.strictEqual(joinNames(["Idaho"]), "Idaho");
    assert.strictEqual(joinNames(["Idaho", "Utah"]), "Idaho and Utah");
  });
});
