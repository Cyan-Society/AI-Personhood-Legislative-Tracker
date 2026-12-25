const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");
const { billLabel } = require("../scripts/lib/bill-status");
const { STAGE_WORDS } = require("../scripts/lib/validate");
const { formatBillNumber, buildStateBills, categoryFromEntries } = require("../scripts/lib/state-bills");

const YEAR = 2026;
const data = (name) => JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "data", name), "utf8"));
const bill = (overrides) => ({
  bill_id: 1,
  state: "CA",
  bill_number: "SB1",
  title: "A bill",
  kind: "ANTI_PERSONHOOD",
  scope: "ALL_LAW",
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
const handKept = (overrides) => ({
  state: "ID",
  bill_number: "H0720",
  title: "Personhood",
  session: { year_start: 2022, year_end: 2022 },
  stage: "PASSED",
  stage_year: 2022,
  kind: "ANTI_PERSONHOOD",
  scope: "ALL_LAW",
  law: "Idaho Code § 5-346",
  summary: "Bars AI personhood.",
  state_link: "https://legislature.example/H0720",
  checked_on: "2026-12-25",
  ...overrides
});
const build = (bills, hand = []) =>
  buildStateBills(Object.fromEntries(bills.map((record) => [record.bill_id, record])), hand, { currentYear: YEAR });
const numbers = (list, geoId) => list.states[geoId].bills.map((entry) => entry.number);

describe("formatBillNumber", () => {
  test("drops the padding and keeps a suffix", () => {
    assert.strictEqual(formatBillNumber("HB0249"), "HB 249");
    assert.strictEqual(formatBillNumber("A06545"), "A 6545");
    assert.strictEqual(formatBillNumber("SCR20"), "SCR 20");
    assert.strictEqual(formatBillNumber("HB12A"), "HB 12A");
    assert.strictEqual(formatBillNumber("B26-0123"), "B26-0123");
  });
});

describe("billLabel", () => {
  test("a bill that runs out of time fails in the year its session ends", () => {
    const stale = bill({ last_action_date: "2025-01-28", session: { year_start: 2025, year_end: 2026, sine_die: 1 } });
    assert.strictEqual(billLabel(stale, YEAR), "Failed 2026");
  });
  test("a bill that is voted down or vetoed fails in the year of that action", () => {
    assert.strictEqual(billLabel(bill({ status: 6, last_action_date: "2025-03-01" }), YEAR), "Failed 2025");
  });
});

describe("buildStateBills", () => {
  test("lists every bill of a state: those that take a side first, then by stage and date", () => {
    const list = build([
      bill({ bill_id: 1, bill_number: "SB1", kind: "FUNCTIONAL", status: 4 }),
      bill({ bill_id: 2, bill_number: "SB2", status: 6 }),
      bill({ bill_id: 3, bill_number: "SB3", last_action_date: "2026-03-01" }),
      bill({ bill_id: 4, bill_number: "SB4", last_action_date: "2026-05-01" }),
      bill({ bill_id: 5, bill_number: "SB5", status: 4 }),
      bill({ bill_id: 6, bill_number: "SB6", kind: "PRO_PERSONHOOD", last_action_date: "2026-04-01" })
    ]);
    assert.deepStrictEqual(numbers(list, "US-CA"), ["SB 5", "SB 4", "SB 6", "SB 3", "SB 2", "SB 1"]);
    assert.deepStrictEqual(
      list.states["US-CA"].bills.map((entry) => entry.direction),
      ["DENIES", "DENIES", "PROTECTS", "DENIES", "DENIES", "NEITHER"]
    );
    assert.deepStrictEqual(list.counts, {
      states: 1,
      bills: 6,
      by_stage: { PASSED: 2, PENDING: 3, FAILED: 1 },
      by_direction: { DENIES: 4, PROTECTS: 1, NEITHER: 1 }
    });
  });

  test("names the states with a law or an open bill on either side, in alphabetical order", () => {
    const list = build(
      [
        bill({ bill_id: 1, state: "WA" }),
        bill({ bill_id: 2, state: "MO" }),
        bill({ bill_id: 3, state: "CA", status: 4, scope: "SOME_LAWS" }),
        bill({ bill_id: 4, state: "NY", kind: "PRO_PERSONHOOD" }),
        bill({ bill_id: 5, state: "OH", kind: "FUNCTIONAL" })
      ],
      [handKept()]
    );
    assert.deepStrictEqual(list.states_with, {
      enacted_denies: [
        { code: "CA", name: "California", scope: "SOME_LAWS" },
        { code: "ID", name: "Idaho", scope: "ALL_LAW" }
      ],
      pending_denies: [
        { code: "MO", name: "Missouri", scope: "ALL_LAW" },
        { code: "WA", name: "Washington", scope: "ALL_LAW" }
      ],
      enacted_protects: [],
      pending_protects: [{ code: "NY", name: "New York" }]
    });
  });

  test("a state's scope covers all law as soon as one of its laws does, and is unknown while one is", () => {
    const law = (id, scope) => bill({ bill_id: id, bill_number: `SB${id}`, status: 4, scope });
    const scopeOf = (...laws) => build(laws).states_with.enacted_denies[0].scope;
    assert.strictEqual(scopeOf(law(1, "SOME_LAWS"), law(2, "ALL_LAW")), "ALL_LAW");
    assert.strictEqual(scopeOf(law(1, "SOME_LAWS"), law(2, "SOME_LAWS")), "SOME_LAWS");
    assert.strictEqual(scopeOf(law(1, "SOME_LAWS"), law(2, undefined)), null);
  });

  test("a tracked bill replaces the hand-kept record of the same bill, but not of the same number in another session", () => {
    const tracked = bill({ state: "ID", bill_number: "H720", session: { year_start: 2021, year_end: 2022 } });
    const list = build([tracked], [handKept(), handKept({ session: { year_start: 2024, year_end: 2024 }, stage_year: 2024 })]);
    assert.deepStrictEqual(list.states["US-ID"].bills.map((entry) => [entry.basis, entry.session.year_end]), [["hand", 2024], ["bill", 2022]]);
  });

  test("a bill that became law through its companion says so", () => {
    const [house] = build([bill({ state: "TN", bill_number: "HB0849", status: 4, last_action: "Comp. became Pub. Ch. 781" })]).states["US-TN"].bills;
    assert.strictEqual(house.label, "Enacted 2026, through its companion bill");
  });

  test("federal bills are not listed, and only a bill that denies has a scope", () => {
    const list = build([bill({ bill_id: 1, state: "US" }), bill({ bill_id: 2, kind: "FUNCTIONAL", scope: "ALL_LAW" })]);
    assert.deepStrictEqual(Object.keys(list.states), ["US-CA"]);
    assert.strictEqual(list.states["US-CA"].bills[0].scope, null);
  });
});

describe("data/hand-kept-bills.json", () => {
  const { bills } = data("hand-kept-bills.json");

  test("each record is complete, settled and checked against the state's own page", () => {
    bills.forEach((record) => {
      const name = `${record.state} ${record.bill_number}`;
      assert.ok(["PASSED", "FAILED"].includes(record.stage), `${name}: nobody updates a stage here, so it must be final`);
      assert.ok(Number.isInteger(record.stage_year), name);
      assert.match(record.state_link, /^https:\/\//, name);
      assert.match(record.checked_on, /^\d{4}-\d{2}-\d{2}$/, name);
      assert.ok(record.title && record.summary, name);
      assert.doesNotMatch(record.summary, STAGE_WORDS, name);
      assert.strictEqual(record.kind === "ANTI_PERSONHOOD", Boolean(record.scope), name);
    });
  });

  test("the bills behind each hand-kept map entry are listed", () => {
    const list = buildStateBills({}, bills, { currentYear: YEAR });
    // Washington's entry is HB 2029 of 2025, which the daily run tracks.
    Object.entries(data("baseline-2025-report.json")).forEach(([geoId, entry]) => {
      if (entry.category === "NO_SPECIFIC_ACTION" || geoId === "US-WA") return;
      assert.strictEqual(categoryFromEntries(list.states[geoId]?.bills || []), entry.category, geoId);
    });
  });
});
