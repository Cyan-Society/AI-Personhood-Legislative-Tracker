const { test, describe, before } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, "data", name), "utf8"));
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, "data", name), `${JSON.stringify(value, null, 2)}\n`);

const session = (overrides = {}) => ({ session_id: 1, year_start: 2025, year_end: 2026, sine_die: 0, prior: 0, ...overrides });
const detail = (id, state, number, overrides = {}) => ({
  bill_id: id,
  state,
  bill_number: number,
  title: `${state} ${number}`,
  description: "",
  change_hash: `h${id}`,
  url: `https://legiscan.com/${state}/bill/${number}/2025`,
  state_link: `https://legislature.example/${state}/${number}`,
  status: 1,
  status_date: "2025-02-01",
  session: session(),
  history: [{ date: "2025-02-01", action: "Introduced" }],
  ...overrides
});
const searchRow = (bill) => ({ bill_id: bill.bill_id, state: bill.state, bill_number: bill.bill_number, change_hash: bill.change_hash, title: bill.title });
const relevant = (category) => ({ relevant: true, category, summary: "Denies AI legal personhood.", reason: "on topic" });

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-e2e-"));
  fs.cpSync(path.join(REPO, "scripts"), path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"));
  fs.mkdirSync(path.join(dir, "data"));
  return dir;
}

function runUpdate(dir, fixture) {
  const fixturePath = path.join(dir, "fixture.json");
  const logPath = path.join(dir, "calls.log");
  fs.writeFileSync(fixturePath, JSON.stringify(fixture));
  fs.writeFileSync(logPath, "");
  execFileSync(process.execPath, ["-r", path.join(__dirname, "fixtures", "mock-apis.js"), "scripts/update-personhood.js"], {
    cwd: dir,
    env: {
      PATH: process.env.PATH,
      LEGISCAN_API_KEY: "test",
      GEMINI_API_KEY: "test",
      GEMINI_BATCH: "0",
      LITESQL_URL: path.join(dir, "test.db"),
      MOCK_API_FIXTURE: fixturePath,
      MOCK_API_LOG: logPath
    },
    stdio: "pipe"
  });
  return fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("weekly update, end to end with stubbed APIs", () => {
  const baseline = {
    "US-CA": { category: "NO_SPECIFIC_ACTION", summary: "None in 2025.", source: "2025 report", citation: "2025 report" },
    "US-ID": { category: "ENACTED_ANTI_PERSONHOOD", summary: "I.C. 5-346.", source: "2025 report", citation: "2025 report" },
    "US-UT": { category: "ENACTED_ANTI_PERSONHOOD", summary: "H.B. 249.", source: "2025 report", citation: "2025 report" },
    "US-WA": { category: "FAILED_ATTEMPTS", summary: "H.B. 2029 failed.", source: "2025 report", citation: "2025 report" }
  };
  const moOld = detail(100, "MO", "HB721", { session: session({ year_start: 2025, year_end: 2025, sine_die: 1 }) });
  const caLaw = detail(200, "CA", "SB1159", { status: 4, status_date: "2026-09-30" });
  const ohOpen = detail(300, "OH", "HB469");
  const nyFunctional = detail(400, "NY", "A06545");
  const njOff = detail(500, "NJ", "A1374");
  const classifications = {
    "MO HB721": relevant("PENDING_LEGISLATION"),
    "CA SB1159": relevant("ENACTED_ANTI_PERSONHOOD"),
    "OH HB469": relevant("PENDING_LEGISLATION"),
    "NY A06545": relevant("FUNCTIONAL_REGULATION"),
    "NJ A1374": { relevant: false, category: "NO_SPECIFIC_ACTION", summary: "", reason: "immigration terms" }
  };
  const bills = { 100: moOld, 200: caLaw, 300: ohOpen, 400: nyFunctional, 500: njOff };
  let dir;
  let firstCalls;

  before(() => {
    dir = makeRepo();
    write(dir, "baseline-2025-report.json", baseline);
    write(dir, "state-legislation.json", {
      ...baseline,
      "US-MO": { category: "PENDING_LEGISLATION", summary: "HB721.", source: moOld.url, citation: moOld.url },
      "US-OH": { category: "PENDING_LEGISLATION", summary: "HB469.", source: ohOpen.url, citation: ohOpen.url }
    });
    write(dir, "legiscan-personhood-history.json", { bills: { 100: { ...searchRow(moOld), change_hash: "old" } } });
    firstCalls = runUpdate(dir, {
      search: [caLaw, ohOpen, nyFunctional, njOff].map(searchRow),
      bills,
      classifications
    });
  });

  test("the first run classifies searched bills and older bills from history", () => {
    const classified = firstCalls.filter((c) => c.api === "gemini").map((c) => c.bill).sort();
    assert.deepStrictEqual(classified, ["CA SB1159", "MO HB721", "NJ A1374", "NY A06545", "OH HB469"]);
    assert.strictEqual(read(dir, "run-report.json").bootstrap, true);
  });

  test("states follow LegiScan status, not Gemini's stage guess", () => {
    const state = read(dir, "state-legislation.json");
    assert.strictEqual(state["US-CA"].category, "ENACTED_ANTI_PERSONHOOD");
    assert.strictEqual(state["US-CA"].bill_id, 200);
    assert.strictEqual(state["US-MO"].category, "FAILED_ATTEMPTS");
    assert.strictEqual(state["US-OH"].category, "PENDING_LEGISLATION");
    assert.strictEqual(state["US-WA"].category, "FAILED_ATTEMPTS");
    assert.strictEqual(state["US-NY"], undefined);
    assert.strictEqual(state["US-NJ"], undefined);
  });

  test("relevant bills and the site summary are written", () => {
    assert.deepStrictEqual(Object.keys(read(dir, "relevant-bills.json").bills), ["100", "200", "300", "400"]);
    const summary = read(dir, "site-summary.json");
    assert.strictEqual(summary.enacted_names_text, "California, Idaho, and Utah");
    assert.strictEqual(summary.counts.PENDING_LEGISLATION, 1);
  });

  test("the run passes validation against what was published", () => {
    const published = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-published-"));
    fs.writeFileSync(
      path.join(published, "state-legislation.json"),
      JSON.stringify({
        ...baseline,
        "US-MO": { category: "PENDING_LEGISLATION", summary: "x", source: "x" },
        "US-OH": { category: "PENDING_LEGISLATION", summary: "x", source: "x" }
      })
    );
    const out = execFileSync(process.execPath, [
      path.join(REPO, "scripts", "validate-run.js"),
      "--published", published,
      "--candidate", path.join(dir, "data")
    ], { env: { PATH: process.env.PATH } }).toString();
    assert.match(out, /Result: published/);
    assert.match(out, /US-CA: NO_SPECIFIC_ACTION → ENACTED_ANTI_PERSONHOOD/);
    assert.match(out, /US-MO: PENDING_LEGISLATION → FAILED_ATTEMPTS/);
  });

  test("a later run re-checks open bills and moves a state when its session ends", () => {
    const calls = runUpdate(dir, {
      search: [caLaw, ohOpen, nyFunctional, njOff].map(searchRow),
      bills: { ...bills, 300: { ...ohOpen, session: session({ sine_die: 1 }) } },
      classifications
    });
    // Unchanged hashes: no Gemini calls. Only the open bills are re-fetched.
    assert.deepStrictEqual(calls.filter((c) => c.api === "gemini"), []);
    const fetchedIds = calls.filter((c) => c.op === "getBill").map((c) => c.id).sort();
    assert.deepStrictEqual(fetchedIds, ["300", "400"]);
    const report = read(dir, "run-report.json");
    assert.deepStrictEqual(report.stage_changes, [{ state: "OH", bill_number: "HB469", from: "PENDING", to: "FAILED" }]);
    assert.deepStrictEqual(report.state_changes, [{ state: "OH", from: "PENDING_LEGISLATION", to: "FAILED_ATTEMPTS" }]);
    assert.strictEqual(read(dir, "state-legislation.json")["US-OH"].category, "FAILED_ATTEMPTS");
  });
});
