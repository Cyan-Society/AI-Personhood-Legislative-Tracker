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

const readCalls = (dir) =>
  fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

// Runs the update against the stubs and returns the logged API calls. Throws if the run exits nonzero.
function runUpdate(dir, fixture, env = {}) {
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
      MOCK_API_LOG: logPath,
      ...env
    },
    stdio: "pipe"
  });
  return readCalls(dir);
}

function validate(publishedDir, candidateDir) {
  return execFileSync(process.execPath, [
    path.join(REPO, "scripts", "validate-run.js"),
    "--published", publishedDir,
    "--candidate", candidateDir
  ], { env: { PATH: process.env.PATH } }).toString();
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
  const firstFixture = { search: [caLaw, ohOpen, nyFunctional, njOff].map(searchRow), bills, classifications };
  // The same search after Ohio's session has ended.
  const laterFixture = { ...firstFixture, bills: { ...bills, 300: { ...ohOpen, session: session({ sine_die: 1 }) } } };
  const ALL_BILLS = ["CA SB1159", "MO HB721", "NJ A1374", "NY A06545", "OH HB469"];
  // Five replies, each reporting the stub's default usage (200 in, 30 out, 500 thinking, 730 total).
  const FIVE_REPLIES = { requests: 5, input_tokens: 1000, output_tokens: 150, thinking_tokens: 2500, total_tokens: 3650, requests_without_usage: 0 };
  const NO_REPLIES = { requests: 0, input_tokens: 0, output_tokens: 0, thinking_tokens: 0, total_tokens: 0, requests_without_usage: 0 };
  const geminiCalls = (calls) => calls.filter((c) => c.api === "gemini");
  let dir;
  let firstCalls;

  // A repository as the first run finds it: a baseline, a published map and one older bill in history.
  function seededRepo() {
    const repo = makeRepo();
    write(repo, "baseline-2025-report.json", baseline);
    write(repo, "state-legislation.json", {
      ...baseline,
      "US-MO": { category: "PENDING_LEGISLATION", summary: "HB721.", source: moOld.url, citation: moOld.url },
      "US-OH": { category: "PENDING_LEGISLATION", summary: "HB469.", source: ohOpen.url, citation: ohOpen.url }
    });
    write(repo, "legiscan-personhood-history.json", { bills: { 100: { ...searchRow(moOld), change_hash: "old" } } });
    return repo;
  }

  before(() => {
    dir = seededRepo();
    firstCalls = runUpdate(dir, firstFixture);
  });

  test("the first run classifies searched bills and older bills from history", () => {
    const classified = geminiCalls(firstCalls).map((c) => c.bill).sort();
    assert.deepStrictEqual(classified, ALL_BILLS);
    assert.strictEqual(read(dir, "run-report.json").bootstrap, true);
  });

  test("requests go to gemini-4-hydrogen at thinking level HIGH by default", () => {
    geminiCalls(firstCalls).forEach((call) => {
      assert.strictEqual(call.model, "gemini-4-hydrogen");
      assert.strictEqual(call.method, "generateContent");
      assert.strictEqual(call.thinking, "HIGH");
    });
    const report = read(dir, "run-report.json");
    assert.strictEqual(report.model, "gemini-4-hydrogen");
    assert.strictEqual(report.thinking_level, "HIGH");
    // No earlier report, so there is no model to compare with.
    assert.strictEqual(report.previous_model, null);
    assert.strictEqual(report.model_changed, false);
  });

  test("the report adds up the tokens Gemini used", () => {
    assert.deepStrictEqual(read(dir, "run-report.json").usage, FIVE_REPLIES);
    const markdown = fs.readFileSync(path.join(dir, "data", "run-report.md"), "utf8");
    assert.match(markdown, /^- Gemini replies: 5 \(0 without token counts\)$/m);
    assert.match(markdown, /^- Gemini tokens: 1000 input, 150 output, 2500 thinking, 3650 total$/m);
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
    const out = validate(published, path.join(dir, "data"));
    assert.match(out, /Result: published/);
    assert.match(out, /US-CA: NO_SPECIFIC_ACTION → ENACTED_ANTI_PERSONHOOD/);
    assert.match(out, /US-MO: PENDING_LEGISLATION → FAILED_ATTEMPTS/);
  });

  test("a later run re-checks open bills and moves a state when its session ends", () => {
    const calls = runUpdate(dir, laterFixture);
    // Unchanged hashes and the same model: no Gemini calls. Only the open bills are re-fetched.
    assert.deepStrictEqual(geminiCalls(calls), []);
    const fetchedIds = calls.filter((c) => c.op === "getBill").map((c) => c.id).sort();
    assert.deepStrictEqual(fetchedIds, ["300", "400"]);
    const report = read(dir, "run-report.json");
    assert.deepStrictEqual(report.stage_changes, [{ state: "OH", bill_number: "HB469", from: "PENDING", to: "FAILED" }]);
    assert.deepStrictEqual(report.state_changes, [{ state: "OH", from: "PENDING_LEGISLATION", to: "FAILED_ATTEMPTS" }]);
    assert.strictEqual(read(dir, "state-legislation.json")["US-OH"].category, "FAILED_ATTEMPTS");
    assert.strictEqual(report.previous_model, "gemini-4-hydrogen");
    assert.strictEqual(report.model_changed, false);
    // Nothing went to Gemini, so nothing was used.
    assert.deepStrictEqual(report.usage, NO_REPLIES);
  });

  test("a run after a model change classifies every search result and every tracked bill again", () => {
    // The published report names another model, as it does on the first run after a switch.
    const published = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-published-"));
    fs.copyFileSync(path.join(dir, "data", "state-legislation.json"), path.join(published, "state-legislation.json"));
    write(dir, "run-report.json", { ...read(dir, "run-report.json"), model: "gemini-3.8-flash" });

    const calls = runUpdate(dir, laterFixture);
    // MO HB721 is tracked, final and from an older session: no search returns it and the
    // weekly re-check skips it, so only the model change sends it to Gemini.
    assert.deepStrictEqual(geminiCalls(calls).map((c) => c.bill).sort(), ALL_BILLS);
    geminiCalls(calls).forEach((call) => assert.strictEqual(call.model, "gemini-4-hydrogen"));
    const fetchedIds = calls.filter((c) => c.op === "getBill").map((c) => c.id).sort();
    assert.deepStrictEqual(fetchedIds, ["100", "200", "300", "400", "500"]);

    const report = read(dir, "run-report.json");
    assert.strictEqual(report.model, "gemini-4-hydrogen");
    assert.strictEqual(report.previous_model, "gemini-3.8-flash");
    assert.strictEqual(report.model_changed, true);
    assert.strictEqual(report.force_review, false);
    assert.strictEqual(report.changed_considered, 5);
    assert.strictEqual(report.refreshed_count, 0);
    assert.strictEqual(report.error_count, 0);
    assert.match(fs.readFileSync(path.join(dir, "data", "run-report.md"), "utf8"), /Model changed: true \(was gemini-3\.8-flash;/);

    // Same answers from the new model: the same bills stay tracked and the run passes its checks.
    assert.deepStrictEqual(Object.keys(read(dir, "relevant-bills.json").bills), ["100", "200", "300", "400"]);
    assert.deepStrictEqual(report.state_changes, []);
    const out = validate(published, path.join(dir, "data"));
    assert.match(out, /Result: published/);
    assert.match(out, /State changes:\n- None/);
  });

  test("the run after that review is back to new or changed bills only", () => {
    const calls = runUpdate(dir, laterFixture);
    assert.deepStrictEqual(geminiCalls(calls), []);
    const report = read(dir, "run-report.json");
    assert.strictEqual(report.previous_model, "gemini-4-hydrogen");
    assert.strictEqual(report.model_changed, false);
    assert.match(fs.readFileSync(path.join(dir, "data", "run-report.md"), "utf8"), /Model changed: false/);
  });

  test("a bill the new model no longer finds relevant leaves the tracked bills, and the checks still decide", () => {
    const repo = seededRepo();
    runUpdate(repo, firstFixture);
    const published = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-published-"));
    fs.copyFileSync(path.join(repo, "data", "state-legislation.json"), path.join(published, "state-legislation.json"));
    write(repo, "run-report.json", { ...read(repo, "run-report.json"), model: "gemini-3.8-flash" });

    runUpdate(repo, {
      ...firstFixture,
      classifications: { ...classifications, "MO HB721": { relevant: false, category: "NO_SPECIFIC_ACTION", summary: "", reason: "not about AI" } }
    });
    const report = read(repo, "run-report.json");
    assert.strictEqual(report.model_changed, true);
    assert.deepStrictEqual(report.removed, [{ state: "MO", bill_number: "HB721", reason: "not about AI" }]);
    assert.deepStrictEqual(Object.keys(read(repo, "relevant-bills.json").bills), ["200", "300", "400"]);
    // Missouri had only that bill, so it leaves the map, and a state leaving the map is held.
    const out = validate(published, path.join(repo, "data"));
    assert.match(out, /Result: held/);
    assert.match(out, /US-MO: removed from the map/);
  });

  test("GEMINI_MODEL still overrides the default, and other models take the thinking level as given", () => {
    const repo = seededRepo();
    const calls = runUpdate(repo, firstFixture, { GEMINI_MODEL: "gemini-3.8-flash", GEMINI_THINKING_LEVEL: "minimal" });
    assert.strictEqual(geminiCalls(calls).length, 5);
    geminiCalls(calls).forEach((call) => {
      assert.strictEqual(call.model, "gemini-3.8-flash");
      assert.strictEqual(call.thinking, "MINIMAL");
    });
    assert.strictEqual(read(repo, "run-report.json").model, "gemini-3.8-flash");
  });

  test("a thinking level the model rejects stops the run before any request", () => {
    const repo = seededRepo();
    let failure = null;
    try {
      runUpdate(repo, firstFixture, { GEMINI_THINKING_LEVEL: "MINIMAL" });
    } catch (err) {
      failure = err;
    }
    assert.ok(failure, "the run should have stopped");
    assert.match(String(failure.stderr), /Thinking level "MINIMAL" is not valid for gemini-4-hydrogen/);
    assert.deepStrictEqual(readCalls(repo), []);
    assert.strictEqual(fs.existsSync(path.join(repo, "data", "run-report.json")), false);
  });

  test("the Batch API path classifies through one finished batch job", () => {
    const repo = seededRepo();
    const calls = runUpdate(repo, firstFixture, { GEMINI_BATCH: "1" });
    assert.deepStrictEqual(geminiCalls(calls).map((c) => c.bill).sort(), ALL_BILLS);
    geminiCalls(calls).forEach((call) => {
      assert.strictEqual(call.model, "gemini-4-hydrogen");
      assert.strictEqual(call.method, "batchGenerateContent");
      assert.strictEqual(call.thinking, "HIGH");
    });
    const report = read(repo, "run-report.json");
    assert.strictEqual(report.gemini_batch, true);
    assert.strictEqual(report.error_count, 0);
    // Usage is read from each response inside the finished batch job.
    assert.deepStrictEqual(report.usage, FIVE_REPLIES);
    assert.deepStrictEqual(Object.keys(read(repo, "relevant-bills.json").bills), ["100", "200", "300", "400"]);
    const state = read(repo, "state-legislation.json");
    assert.strictEqual(state["US-CA"].category, "ENACTED_ANTI_PERSONHOOD");
    assert.strictEqual(state["US-MO"].category, "FAILED_ATTEMPTS");
    assert.strictEqual(state["US-OH"].category, "PENDING_LEGISLATION");
  });

  for (const [name, batch] of [["direct calls", "0"], ["a batch job", "1"]]) {
    test(`token usage with ${name}: a reply without counts is not zero, and an unusable reply still counts`, () => {
      const repo = seededRepo();
      runUpdate(
        repo,
        {
          ...firstFixture,
          // Ohio's reply cannot be used, but it was still a reply.
          classifications: { ...classifications, "OH HB469": { relevant: "maybe" } },
          // New Jersey's reply reports no usage at all; Missouri's leaves the thinking count out.
          usage: { "NJ A1374": null, "MO HB721": { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 } }
        },
        { GEMINI_BATCH: batch }
      );
      const report = read(repo, "run-report.json");
      assert.strictEqual(report.error_count, 1);
      assert.deepStrictEqual(report.usage, {
        requests: 5,
        input_tokens: 3 * 200 + 10,
        output_tokens: 3 * 30 + 2,
        thinking_tokens: 3 * 500,
        total_tokens: 3 * 730 + 12,
        requests_without_usage: 1
      });
      assert.match(
        fs.readFileSync(path.join(repo, "data", "run-report.md"), "utf8"),
        /^- Gemini replies: 5 \(1 without token counts\)$/m
      );
    });
  }
});
