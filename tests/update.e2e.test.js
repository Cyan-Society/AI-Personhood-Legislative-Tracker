const { test, describe, before } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { makePdf } = require("./fixtures/make-pdf");
const { CLASSIFIER_INPUT_VERSION } = require("../scripts/lib/gemini");
const { handKeptFor } = require("./fixtures/hand-kept");

const CLOCK = path.join(__dirname, "fixtures", "clock.js");
const REPO = path.resolve(__dirname, "..");
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, "data", name), "utf8"));
const write = (dir, name, value) => fs.writeFileSync(path.join(dir, "data", name), `${JSON.stringify(value, null, 2)}\n`);

// Each bill has one text document, in HTML, whose doc_id is the bill_id followed by 1.
const EVIDENCE = "an artificial intelligence system shall not be granted the status of a legal person";
const billHtml = (state, number) =>
  `<html><head><title>${number}</title></head><body><h1>${state} ${number}</h1>` +
  `<p>SECTION 1. Notwithstanding any other provision of law, ${EVIDENCE} under the laws of this state.</p>` +
  "<p>SECTION 2. A court, agency or political subdivision of this state shall construe this act to give effect to that intent, " +
  "and shall apply it to every proceeding that begins on or after its effective date.</p></body></html>";
const textDoc = (id, state, number, overrides = {}) => ({
  doc_id: id * 10 + 1,
  date: "2025-02-01",
  type: "Introduced",
  type_id: 1,
  mime: "text/html",
  mime_id: 1,
  url: `https://legiscan.com/${state}/text/${number}/id/${id * 10 + 1}`,
  state_link: `https://legislature.example/${state}/${number}.html`,
  text_size: 600,
  text_hash: `t${id}`,
  ...overrides
});
const encoded = (content) => Buffer.from(content).toString("base64");
// The fixture's `texts`: what getBillText returns for each bill's document.
const textsFor = (bills) =>
  Object.fromEntries(
    Object.values(bills).flatMap((bill) =>
      (bill.texts || []).map((doc) => [doc.doc_id, { bill_id: bill.bill_id, date: doc.date, type: doc.type, mime: doc.mime, mime_id: doc.mime_id, doc: encoded(billHtml(bill.state, bill.bill_number)) }])
    )
  );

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
  texts: [textDoc(id, state, number)],
  ...overrides
});
const searchRow = (bill) => ({ bill_id: bill.bill_id, state: bill.state, bill_number: bill.bill_number, change_hash: bill.change_hash, title: bill.title });
const relevant = (category) => ({
  relevant: true,
  cannot_tell: false,
  category,
  summary: "Denies AI legal personhood.",
  evidence: EVIDENCE,
  reason: "on topic"
});

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-e2e-"));
  fs.cpSync(path.join(REPO, "scripts"), path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(REPO, "package.json"), path.join(dir, "package.json"));
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(dir, "node_modules"));
  fs.mkdirSync(path.join(dir, "data"));
  return dir;
}

// The two files kept by hand, which agree with each other.
function writeBaseline(dir, baseline) {
  write(dir, "baseline-2025-report.json", baseline);
  write(dir, "hand-kept-bills.json", { bills: handKeptFor(baseline) });
}

const readCalls = (dir) =>
  fs.readFileSync(path.join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));

// Runs the update against the stubs and returns the logged API calls. Throws if the run exits nonzero.
function runUpdate(dir, fixture, env = {}) {
  const fixturePath = path.join(dir, "fixture.json");
  const logPath = path.join(dir, "calls.log");
  fs.writeFileSync(fixturePath, JSON.stringify(fixture));
  fs.writeFileSync(logPath, "");
  execFileSync(process.execPath, ["-r", CLOCK, "-r", path.join(__dirname, "fixtures", "mock-apis.js"), "scripts/update-personhood.js"], {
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
    "-r", CLOCK,
    path.join(REPO, "scripts", "validate-run.js"),
    "--published", publishedDir,
    "--candidate", candidateDir
  ], { env: { PATH: process.env.PATH } }).toString();
}

describe("update, end to end with stubbed APIs", () => {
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
    "CA SB1159": { ...relevant("ENACTED_ANTI_PERSONHOOD"), scope: "SOME_LAWS" },
    "OH HB469": relevant("PENDING_LEGISLATION"),
    "NY A06545": relevant("FUNCTIONAL_REGULATION"),
    "NJ A1374": { relevant: false, category: "NO_SPECIFIC_ACTION", summary: "", reason: "immigration terms" }
  };
  const bills = { 100: moOld, 200: caLaw, 300: ohOpen, 400: nyFunctional, 500: njOff };
  const firstFixture = { search: [caLaw, ohOpen, nyFunctional, njOff].map(searchRow), bills, texts: textsFor(bills), classifications };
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
    writeBaseline(repo, baseline);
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

  test("every bill is listed for its state, hand-kept ones too, with its direction and scope", () => {
    const list = read(dir, "state-bills.json");
    const listed = Object.entries(list.states).flatMap(([geoId, state]) =>
      state.bills.map((bill) => [geoId, bill.number, bill.stage, bill.direction, bill.scope, bill.basis])
    );
    assert.deepStrictEqual(listed, [
      ["US-CA", "SB 1159", "PASSED", "DENIES", "SOME_LAWS", "bill"],
      ["US-ID", "HB 9999", "PASSED", "DENIES", null, "hand"],
      ["US-MO", "HB 721", "FAILED", "DENIES", null, "bill"],
      ["US-NY", "A 6545", "PENDING", "NEITHER", null, "bill"],
      ["US-OH", "HB 469", "PENDING", "DENIES", null, "bill"],
      ["US-UT", "HB 9999", "PASSED", "DENIES", null, "hand"],
      ["US-WA", "HB 9999", "FAILED", "DENIES", null, "hand"]
    ]);
    assert.strictEqual(list.as_of, read(dir, "site-summary.json").as_of);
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
    // re-check of open bills skips it, so only the model change sends it to Gemini.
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

describe("update, end to end: the bill text", () => {
  const baseline = {
    "US-ID": { category: "ENACTED_ANTI_PERSONHOOD", summary: "I.C. 5-346.", source: "2025 report", citation: "2025 report" }
  };
  const noText = detail(700, "KS", "SB1", {
    texts: [],
    description: "An Act prohibiting the granting of personhood to artificial intelligence systems."
  });
  const noTextNoClaim = detail(710, "KS", "SB2", { texts: [], title: "Artificial intelligence; state agencies." });
  const scanThenHtml = detail(720, "UT", "HB249", {
    texts: [
      textDoc(720, "UT", "HB249"),
      textDoc(720, "UT", "HB249", { doc_id: 7202, date: "2025-03-01", type: "Enrolled", type_id: 5, mime: "application/pdf", mime_id: 2 })
    ]
  });
  const pdfBill = detail(730, "WA", "HB2029", { texts: [textDoc(730, "WA", "HB2029", { mime: "application/pdf", mime_id: 2 })] });
  const longBill = detail(740, "NE", "LB1");
  const fetchFails = detail(750, "IA", "HF1");
  const modelUnsure = detail(760, "TX", "HB1");
  const quoteMissing = detail(770, "FL", "HB1");
  const bills = { 700: noText, 710: noTextNoClaim, 720: scanThenHtml, 730: pdfBill, 740: longBill, 750: fetchFails, 760: modelUnsure, 770: quoteMissing };
  const filler = "The department shall adopt rules to carry out this section and shall report to the legislature each year. ";
  const texts = {
    ...textsFor(bills),
    // The enrolled copy is a scan: a PDF with no text layer.
    7202: { bill_id: 720, date: "2025-03-01", type: "Enrolled", mime: "application/pdf", mime_id: 2, doc: makePdf([]).toString("base64") },
    // Line numbers in the margin, and a word split at a line end.
    7301: {
      bill_id: 730,
      date: "2025-02-01",
      type: "Introduced",
      mime: "application/pdf",
      mime_id: 2,
      doc: makePdf([
        "HOUSE BILL 2029",
        "1",
        "SECTION 1. Notwithstanding any other provision of law, an artificial intelli-",
        "2",
        "gence system shall not be granted the status of a legal person under the laws",
        "3",
        "of this state, and a court shall not recognize such a system as a person.",
        "4",
        "SECTION 2. This act takes effect on the first day of the month after it passes,",
        "5",
        "and applies to every agency, court and political subdivision of this state."
      ]).toString("base64")
    },
    7401: {
      bill_id: 740,
      date: "2025-02-01",
      type: "Introduced",
      mime: "text/html",
      mime_id: 1,
      doc: encoded(`<html><body><p>${filler.repeat(700)}</p><p>SECTION 900. In this state ${EVIDENCE}.</p><p>${filler.repeat(700)}</p></body></html>`)
    }
  };
  // LegiScan has no document 7501 to give.
  delete texts[7501];
  const unsure = { relevant: false, cannot_tell: true, category: "NO_SPECIFIC_ACTION", summary: "", evidence: "", reason: "the text does not say what a person is" };
  const notRelevant = { relevant: false, cannot_tell: false, category: "NO_SPECIFIC_ACTION", summary: "", evidence: "", reason: "no mention of AI personhood" };
  const classifications = {
    "KS SB1": { ...relevant("PENDING_LEGISLATION"), evidence: "prohibiting the granting of personhood to artificial intelligence systems" },
    "KS SB2": notRelevant,
    "UT HB249": relevant("PENDING_LEGISLATION"),
    "WA HB2029": relevant("PENDING_LEGISLATION"),
    "NE LB1": relevant("PENDING_LEGISLATION"),
    "IA HF1": notRelevant,
    "TX HB1": unsure,
    "FL HB1": { ...relevant("PENDING_LEGISLATION"), evidence: "an artificial intelligence system has the rights of a natural person" }
  };
  const fixture = { search: Object.values(bills).map(searchRow), bills, texts, classifications };
  const geminiCalls = (calls) => calls.filter((c) => c.api === "gemini");
  const textCalls = (calls) => calls.filter((c) => c.op === "getBillText").map((c) => c.id);
  let dir;
  let calls;
  let report;

  before(() => {
    dir = makeRepo();
    writeBaseline(dir, baseline);
    write(dir, "state-legislation.json", baseline);
    calls = runUpdate(dir, fixture);
    report = read(dir, "run-report.json");
  });

  test("one getBillText call per bill with a document, a second only when the newest cannot be read", () => {
    assert.deepStrictEqual(textCalls(calls), ["7202", "7201", "7301", "7401", "7501", "7601", "7701"]);
    assert.strictEqual(calls.filter((c) => c.op === "getBill").length, 8);
  });

  test("the prompt carries the text when there is one, and says so when there is not", () => {
    const supplied = Object.fromEntries(geminiCalls(calls).map((c) => [c.bill, c.supplied]));
    assert.deepStrictEqual(supplied, {
      "KS SB1": "title",
      "KS SB2": "title",
      "UT HB249": "text",
      "WA HB2029": "text",
      "NE LB1": "text",
      "IA HF1": "title",
      "TX HB1": "text",
      "FL HB1": "text"
    });
    assert.deepStrictEqual(geminiCalls(calls).filter((c) => c.excerpt).map((c) => c.bill), ["NE LB1"]);
    geminiCalls(calls).forEach((call) => {
      assert.strictEqual(call.mime, "application/json");
      assert.strictEqual(call.schema, true);
    });
  });

  test("only bills with a found quote are tracked, and each record says what it rests on", () => {
    const tracked = read(dir, "relevant-bills.json").bills;
    assert.deepStrictEqual(Object.keys(tracked), ["700", "720", "730", "740"]);

    // From the title: the quote is in the description, and there is no document.
    assert.strictEqual(tracked[700].judged_from, "title");
    assert.strictEqual(tracked[700].evidence, "prohibiting the granting of personhood to artificial intelligence systems");
    assert.strictEqual(tracked[700].excerpt, false);
    assert.strictEqual(tracked[700].text_doc_id, null);
    assert.strictEqual(tracked[700].text_state_link, null);

    // From the version before the scan.
    assert.strictEqual(tracked[720].judged_from, "text");
    assert.strictEqual(tracked[720].text_doc_id, 7201);
    assert.strictEqual(tracked[720].text_type, "Introduced");
    assert.strictEqual(tracked[720].text_date, "2025-02-01");
    assert.strictEqual(tracked[720].text_state_link, "https://legislature.example/UT/HB249.html");
    assert.strictEqual(tracked[720].text_url, "https://legiscan.com/UT/text/HB249/id/7201");
    assert.strictEqual(tracked[720].evidence, EVIDENCE);

    // From a PDF, where the quote runs over line numbers and a split word.
    assert.strictEqual(tracked[730].judged_from, "text");
    assert.strictEqual(tracked[730].text_doc_id, 7301);
    assert.strictEqual(tracked[730].excerpt, false);

    // From an excerpt of a long bill.
    assert.strictEqual(tracked[740].judged_from, "text");
    assert.strictEqual(tracked[740].excerpt, true);

    // The fields a record had before are all still there.
    for (const key of ["bill_id", "state", "bill_number", "title", "kind", "summary", "source", "citation", "status", "status_date", "last_action", "last_action_date", "introduced_date", "session", "change_hash", "checked_at", "classified_at"]) {
      assert.ok(key in tracked[720], key);
    }
  });

  test("the map entry says what it rests on and links the state's copy of the text", () => {
    const state = read(dir, "state-legislation.json");
    assert.strictEqual(state["US-UT"].judged_from, "text");
    assert.strictEqual(state["US-UT"].text_link, "https://legislature.example/UT/HB249.html");
    assert.strictEqual(state["US-KS"].judged_from, "title");
    assert.strictEqual("text_link" in state["US-KS"], false);
    // An entry from the 2025 report has neither.
    assert.deepStrictEqual(Object.keys(state["US-ID"]).sort(), ["basis", "category", "citation", "source", "summary"]);
    for (const key of ["category", "summary", "source", "citation", "basis", "bill_id", "bill_number", "legiscan_status", "status_date"]) {
      assert.ok(key in state["US-UT"], key);
    }
    assert.strictEqual(state["US-TX"], undefined);
    assert.strictEqual(state["US-FL"], undefined);
    assert.strictEqual(state["US-IA"], undefined);
  });

  test("the report counts what each bill was judged from and lists what could not be told", () => {
    assert.strictEqual(report.classifier_input, CLASSIFIER_INPUT_VERSION);
    assert.deepStrictEqual(report.text_stats, {
      from_text: 5,
      from_title: 3,
      excerpts: 1,
      no_document: 2,
      requested: 7,
      cache_hits: 0,
      fetch_failed: 1,
      unreadable: 1
    });
    assert.strictEqual(report.applied_count, 4);
    assert.strictEqual(report.skipped_count, 0);
    assert.strictEqual(report.uncertain_count, 4);
    assert.strictEqual(report.error_count, 0);
    assert.deepStrictEqual(report.uncertain, [
      { bill_id: 710, state: "KS", bill_number: "SB2", reason: "nothing in the title or description, and the text was not read (no mention of AI personhood)", cause: "title", text_available: false, tracked: false },
      { bill_id: 750, state: "IA", bill_number: "HF1", reason: "nothing in the title or description, and the text was not read (no mention of AI personhood)", cause: "title", text_available: false, tracked: false },
      { bill_id: 760, state: "TX", bill_number: "HB1", reason: "the text does not say what a person is", cause: "model", text_available: true, tracked: false },
      {
        bill_id: 770,
        state: "FL",
        bill_number: "HB1",
        reason: 'called relevant, but its quote is not in the supplied bill text: "an artificial intelligence system has the rights of a natural person"',
        cause: "evidence",
        text_available: true,
        tracked: false
      }
    ]);
    assert.strictEqual(report.text_problems.length, 2);
    assert.deepStrictEqual(
      report.text_problems.map((item) => [item.state, item.bill_number, item.doc_id, item.problem]),
      [["UT", "HB249", 7202, "unreadable"], ["IA", "HF1", 7501, "fetch_failed"]]
    );
    assert.match(report.text_problems[1].message, /LegiScan getBillText error for document 7501: Unknown doc_id/);
    const applied = Object.fromEntries(report.applied_updates.map((item) => [item.bill_number, item]));
    assert.strictEqual(applied.LB1.judged_from, "text");
    assert.strictEqual(applied.LB1.excerpt, true);
    assert.strictEqual(applied.LB1.evidence, EVIDENCE);
    assert.strictEqual(applied.SB1.judged_from, "title");

    const markdown = fs.readFileSync(path.join(dir, "data", "run-report.md"), "utf8");
    assert.match(markdown, new RegExp(`^- Classifier input: ${CLASSIFIER_INPUT_VERSION}$`, "m"));
    assert.match(markdown, /^- Could not tell: 4$/m);
    assert.match(markdown, /^- Judged from the bill text: 5 \(1 from an excerpt\)$/m);
    assert.match(markdown, /^- Judged from the title and description only: 3 \(2 with no text document\)$/m);
    assert.match(markdown, /^- Text documents: 7 requested from LegiScan \(1 failed\), 0 from the local store, 1 could not be read$/m);
    assert.match(markdown, /^- TX HB1: the text does not say what a person is \[bill text read\]$/m);
    assert.match(markdown, /^- UT HB249, document 7202: unreadable: the PDF document has almost no text/m);
  });

  test("bills that could not be told about do not hold the run, and the check lists them", () => {
    const published = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-published-"));
    // Kansas and Utah were on the published map already, so this run moves two states, under the limit of three.
    fs.writeFileSync(
      path.join(published, "state-legislation.json"),
      JSON.stringify({
        ...baseline,
        "US-KS": { category: "PENDING_LEGISLATION", summary: "x", source: "x" },
        "US-UT": { category: "PENDING_LEGISLATION", summary: "x", source: "x" }
      })
    );
    const out = validate(published, path.join(dir, "data"));
    assert.match(out, /Result: published/);
    assert.match(out, /- US-NE: none → PENDING_LEGISLATION\n- US-WA: none → PENDING_LEGISLATION\n\n/);
    assert.match(out, /Could not tell \(no claim made; tried again on the next run\): 4/);
    assert.match(out, /- Judged from the bill text: 5 \(1 from an excerpt\)/);
    assert.match(out, /- Text fetches that failed: 1; documents that could not be read: 1/);
    assert.match(out, /- FL HB1: called relevant, but its quote is not in the supplied bill text/);
  });

  test("they stay out of the search history", () => {
    assert.deepStrictEqual(Object.keys(read(dir, "legiscan-personhood-history.json").bills), ["700", "720", "730", "740"]);
  });

  test("the next run tries them again, and only them, though nothing about them changed", () => {
    const next = runUpdate(dir, {
      ...fixture,
      // This time Texas gets an answer; the others are as before.
      classifications: { ...classifications, "TX HB1": relevant("PENDING_LEGISLATION") }
    });
    assert.deepStrictEqual(geminiCalls(next).map((c) => c.bill), ["KS SB2", "IA HF1", "TX HB1", "FL HB1"]);
    // Texts read last time come from the local store; the fetch that failed is tried again.
    assert.deepStrictEqual(textCalls(next), ["7501"]);
    const second = read(dir, "run-report.json");
    assert.strictEqual(second.retried_count, 4);
    assert.strictEqual(second.changed_considered, 4);
    assert.strictEqual(second.classifier_input_changed, false);
    assert.deepStrictEqual(second.text_stats, {
      from_text: 2,
      from_title: 2,
      excerpts: 0,
      no_document: 1,
      requested: 1,
      cache_hits: 2,
      fetch_failed: 1,
      unreadable: 0
    });
    assert.deepStrictEqual(second.uncertain.map((item) => item.bill_number), ["SB2", "HF1", "HB1"]);
    assert.deepStrictEqual(second.uncertain.map((item) => item.state), ["KS", "IA", "FL"]);
    assert.deepStrictEqual(Object.keys(read(dir, "relevant-bills.json").bills), ["700", "720", "730", "740", "760"]);
    assert.strictEqual(read(dir, "state-legislation.json")["US-TX"].category, "PENDING_LEGISLATION");
    assert.match(fs.readFileSync(path.join(dir, "data", "run-report.md"), "utf8"), /^- Tried again after "cannot tell": 4$/m);

    // And the run after that tries the three that are left.
    const third = runUpdate(dir, { ...fixture, classifications: { ...classifications, "TX HB1": relevant("PENDING_LEGISLATION") } });
    assert.deepStrictEqual(geminiCalls(third).map((c) => c.bill), ["KS SB2", "IA HF1", "FL HB1"]);
  });
});

describe("update, end to end: a tracked bill the classifier cannot tell about", () => {
  const baseline = {
    "US-ID": { category: "ENACTED_ANTI_PERSONHOOD", summary: "I.C. 5-346.", source: "2025 report", citation: "2025 report" }
  };
  const ohio = detail(300, "OH", "HB469");
  const texas = detail(600, "TX", "HB1");
  const bills = { 300: ohio, 600: texas };
  const classifications = { "OH HB469": relevant("PENDING_LEGISLATION"), "TX HB1": relevant("PENDING_LEGISLATION") };
  const fixture = { search: [ohio, texas].map(searchRow), bills, texts: textsFor(bills), classifications };
  const geminiCalls = (calls) => calls.filter((c) => c.api === "gemini");
  // Ohio's bill is amended (new change_hash, new document) and its session ends.
  const ohioAmended = {
    ...ohio,
    change_hash: "h300b",
    session: session({ sine_die: 1 }),
    texts: [...ohio.texts, textDoc(300, "OH", "HB469", { doc_id: 3002, date: "2025-06-01", type: "Amended", type_id: 3, text_hash: "t300b" })]
  };
  const amendedBills = { 300: ohioAmended, 600: texas };
  const amendedFixture = (ohioAnswer) => ({
    search: [ohioAmended, texas].map(searchRow),
    bills: amendedBills,
    texts: textsFor(amendedBills),
    classifications: { ...classifications, "OH HB469": ohioAnswer }
  });
  const answers = {
    "the model says it cannot tell": { relevant: false, cannot_tell: true, category: "NO_SPECIFIC_ACTION", summary: "", evidence: "", reason: "the amendment is unclear" },
    "its quote is not in the text": { ...relevant("PENDING_LEGISLATION"), summary: "Grants AI personhood.", evidence: "an artificial intelligence system is a legal person in this state" }
  };

  for (const [name, ohioAnswer] of Object.entries(answers)) {
    test(`when ${name}: the record keeps its kind and summary, and LegiScan still moves its stage`, () => {
      const repo = makeRepo();
      writeBaseline(repo, baseline);
      write(repo, "state-legislation.json", baseline);
      runUpdate(repo, fixture);
      const before = read(repo, "relevant-bills.json").bills[300];
      assert.strictEqual(before.kind, "ANTI_PERSONHOOD");
      assert.strictEqual(before.text_doc_id, 3001);
      const published = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-published-"));
      fs.copyFileSync(path.join(repo, "data", "state-legislation.json"), path.join(published, "state-legislation.json"));

      const calls = runUpdate(repo, amendedFixture(ohioAnswer));
      assert.deepStrictEqual(geminiCalls(calls).map((c) => c.bill), ["OH HB469"]);
      const after = read(repo, "relevant-bills.json").bills[300];
      for (const key of ["kind", "summary", "evidence", "judged_from", "text_doc_id", "text_date", "text_type", "classified_at", "title", "source", "citation"]) {
        assert.deepStrictEqual(after[key], before[key], key);
      }
      assert.strictEqual(after.session.sine_die, 1);
      assert.strictEqual(after.change_hash, "h300b");

      const report = read(repo, "run-report.json");
      assert.strictEqual(report.uncertain.length, 1);
      assert.strictEqual(report.uncertain[0].bill_number, "HB469");
      assert.strictEqual(report.uncertain[0].tracked, true);
      assert.strictEqual(report.uncertain[0].text_available, true);
      assert.deepStrictEqual(report.removed, []);
      assert.deepStrictEqual(report.applied_updates, []);
      assert.strictEqual(report.error_count, 0);
      assert.deepStrictEqual(report.stage_changes, [{ state: "OH", bill_number: "HB469", from: "PENDING", to: "FAILED" }]);
      const state = read(repo, "state-legislation.json");
      assert.strictEqual(state["US-OH"].category, "FAILED_ATTEMPTS");
      assert.match(state["US-OH"].summary, /Denies AI legal personhood\.$/);

      const out = validate(published, path.join(repo, "data"));
      assert.match(out, /Result: published/);
      assert.match(out, /- OH HB469 \(tracked; its record is kept\): /);

      // Nothing changed since, and the bill's stage is final, yet the next run asks again.
      const again = runUpdate(repo, amendedFixture(relevant("PENDING_LEGISLATION")));
      assert.deepStrictEqual(geminiCalls(again).map((c) => c.bill), ["OH HB469"]);
      const settled = read(repo, "relevant-bills.json").bills[300];
      assert.strictEqual(settled.text_doc_id, 3002);
      assert.strictEqual(settled.text_type, "Amended");
      assert.notStrictEqual(settled.classified_at, before.classified_at);
      assert.deepStrictEqual(read(repo, "run-report.json").uncertain, []);
      assert.deepStrictEqual(geminiCalls(runUpdate(repo, amendedFixture(relevant("PENDING_LEGISLATION")))), []);
    });
  }
});

describe("update, end to end: one full review when the classifier's input changes", () => {
  const baseline = {
    "US-ID": { category: "ENACTED_ANTI_PERSONHOOD", summary: "I.C. 5-346.", source: "2025 report", citation: "2025 report" }
  };
  const moOld = detail(100, "MO", "HB721", { session: session({ year_start: 2025, year_end: 2025, sine_die: 1 }) });
  const ohOpen = detail(300, "OH", "HB469");
  const njOff = detail(500, "NJ", "A1374");
  const bills = { 100: moOld, 300: ohOpen, 500: njOff };
  const fixture = {
    search: [ohOpen, njOff].map(searchRow),
    bills,
    texts: textsFor(bills),
    classifications: {
      "MO HB721": relevant("PENDING_LEGISLATION"),
      "OH HB469": relevant("PENDING_LEGISLATION"),
      "NJ A1374": { relevant: false, cannot_tell: false, category: "NO_SPECIFIC_ACTION", summary: "", evidence: "", reason: "immigration terms" }
    }
  };
  const geminiCalls = (calls) => calls.filter((c) => c.api === "gemini");

  test("a report from before the input was recorded sends every search result and tracked bill to the model, once", () => {
    const repo = makeRepo();
    writeBaseline(repo, baseline);
    write(repo, "state-legislation.json", baseline);
    write(repo, "legiscan-personhood-history.json", { bills: { 100: { ...searchRow(moOld), change_hash: "old" } } });
    const first = runUpdate(repo, fixture);
    assert.strictEqual(geminiCalls(first).length, 3);
    const firstReport = read(repo, "run-report.json");
    assert.strictEqual(firstReport.classifier_input, CLASSIFIER_INPUT_VERSION);
    // No earlier report: nothing to compare with.
    assert.strictEqual(firstReport.previous_classifier_input, null);
    assert.strictEqual(firstReport.classifier_input_changed, false);

    // The published data as a run before this change left it: no classifier_input, and
    // records without the new fields.
    const { classifier_input: _input, previous_classifier_input: _previous, classifier_input_changed: _changed, ...oldReport } = firstReport;
    write(repo, "run-report.json", oldReport);
    const oldBills = read(repo, "relevant-bills.json");
    Object.values(oldBills.bills).forEach((record) => {
      for (const key of ["judged_from", "evidence", "excerpt", "text_doc_id", "text_date", "text_type", "text_state_link", "text_url"]) delete record[key];
    });
    write(repo, "relevant-bills.json", oldBills);

    const calls = runUpdate(repo, fixture);
    // MO HB721 is tracked, final and outside the search: only the input change sends it.
    assert.deepStrictEqual(geminiCalls(calls).map((c) => c.bill).sort(), ["MO HB721", "NJ A1374", "OH HB469"]);
    geminiCalls(calls).forEach((call) => assert.strictEqual(call.supplied, "text"));
    const report = read(repo, "run-report.json");
    assert.strictEqual(report.previous_classifier_input, 1);
    assert.strictEqual(report.classifier_input, CLASSIFIER_INPUT_VERSION);
    assert.strictEqual(report.classifier_input_changed, true);
    assert.strictEqual(report.model_changed, false);
    assert.strictEqual(report.force_review, false);
    assert.strictEqual(report.changed_considered, 3);
    assert.strictEqual(report.refreshed_count, 0);
    assert.match(
      fs.readFileSync(path.join(repo, "data", "run-report.md"), "utf8"),
      /^- Classifier input changed: true \(was 1; every search result and tracked bill was classified again\)$/m
    );
    const tracked = read(repo, "relevant-bills.json").bills;
    assert.deepStrictEqual(Object.keys(tracked), ["100", "300"]);
    assert.strictEqual(tracked[100].judged_from, "text");
    assert.strictEqual(tracked[100].evidence, EVIDENCE);

    // The review happened; the run after it is back to new or changed bills only.
    const after = runUpdate(repo, fixture);
    assert.deepStrictEqual(geminiCalls(after), []);
    const afterReport = read(repo, "run-report.json");
    assert.strictEqual(afterReport.previous_classifier_input, CLASSIFIER_INPUT_VERSION);
    assert.strictEqual(afterReport.classifier_input_changed, false);
    assert.match(fs.readFileSync(path.join(repo, "data", "run-report.md"), "utf8"), /^- Classifier input changed: false$/m);
  });

  test("the Batch API path gives the model the same text and reaches the same result", () => {
    const repo = makeRepo();
    writeBaseline(repo, baseline);
    write(repo, "state-legislation.json", baseline);
    const calls = runUpdate(
      repo,
      { ...fixture, classifications: { ...fixture.classifications, "NJ A1374": { relevant: false, cannot_tell: true, category: "NO_SPECIFIC_ACTION", summary: "", evidence: "", reason: "unclear" } } },
      { GEMINI_BATCH: "1" }
    );
    geminiCalls(calls).forEach((call) => {
      assert.strictEqual(call.method, "batchGenerateContent");
      assert.strictEqual(call.supplied, "text");
      assert.strictEqual(call.schema, true);
    });
    assert.deepStrictEqual(calls.filter((c) => c.op === "getBillText").map((c) => c.id), ["3001", "5001"]);
    const report = read(repo, "run-report.json");
    assert.deepStrictEqual(report.uncertain.map((item) => `${item.state} ${item.bill_number}`), ["NJ A1374"]);
    assert.strictEqual(report.text_stats.from_text, 2);
    assert.strictEqual(report.usage.requests, 2);
    assert.strictEqual(report.usage.input_tokens, 400);
    assert.deepStrictEqual(Object.keys(read(repo, "relevant-bills.json").bills), ["300"]);
  });
});
