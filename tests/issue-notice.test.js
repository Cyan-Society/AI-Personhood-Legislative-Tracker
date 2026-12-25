const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { NOTICE_MARKER, comparable, lastNotice, repeatsLastNotice } = require("../scripts/lib/issue-notice");
const { validateRun, formatSummary } = require("../scripts/lib/validate");
const { buildSiteSummary } = require("../scripts/lib/bill-status");
const { buildStateBills } = require("../scripts/lib/state-bills");
const { handKeptFor } = require("./fixtures/hand-kept");

const ROOT = path.resolve(__dirname, "..");
const WORKFLOW = fs.readFileSync(path.join(ROOT, ".github", "workflows", "weekly-update.yml"), "utf8");

// A notice as the workflow writes it: marker, text, then the link to that run's log.
const notice = (text, run) =>
  `${NOTICE_MARKER}\n${text}\n\n[Run log](https://github.com/example/tracker/actions/runs/${run})\n`;
const heldNotice = (summary, run) => notice(`A tracker run did not publish.\n\n${summary}`, run);
const crashNotice = (step, run) => notice(`A tracker run stopped with an error. Failed step: ${step}.`, run);
const issueWith = (body, ...comments) => ({ body, comments: comments.map((text) => ({ body: text })) });

describe("comparable", () => {
  test("two notices that differ only in their run log link compare equal", () => {
    assert.strictEqual(comparable(heldNotice("Result: held", 1)), comparable(heldNotice("Result: held", 2)));
    assert.strictEqual(comparable(heldNotice("Result: held", 1)), "A tracker run did not publish.\nResult: held");
  });

  test("line endings, blank lines and spaces at the ends of lines do not count", () => {
    const edited = heldNotice("Result: held", 1).replace(/\n/g, "\r\n").replace("did not publish.", "did not publish.  ");
    assert.strictEqual(comparable(edited), comparable(heldNotice("Result: held", 1)));
  });

  test("a different problem, state change or failed step does count", () => {
    assert.notStrictEqual(comparable(heldNotice("- 1 bill(s) failed", 1)), comparable(heldNotice("- 2 bill(s) failed", 1)));
    assert.notStrictEqual(comparable(crashNotice("Run tests", 1)), comparable(crashNotice("Run update script", 1)));
  });

  test("a link to the run log inside a sentence is kept: only the line of its own is dropped", () => {
    assert.match(comparable("Passed. [Run log](https://example.invalid/1)"), /Run log/);
  });
});

describe("lastNotice", () => {
  test("is the issue body when no comment is a notice", () => {
    const issue = issueWith(heldNotice("A", 1), "Thanks, looking into it.");
    assert.strictEqual(lastNotice(issue), heldNotice("A", 1));
  });

  test("is the newest notice among the comments, whatever people wrote after it", () => {
    const issue = issueWith(heldNotice("A", 1), heldNotice("B", 2), crashNotice("Run tests", 3), "Any news?");
    assert.strictEqual(lastNotice(issue), crashNotice("Run tests", 3));
  });

  test("is null when nothing on the issue carries the marker", () => {
    assert.strictEqual(lastNotice(issueWith("Opened by hand.", "A comment.")), null);
    assert.strictEqual(lastNotice({}), null);
    assert.strictEqual(lastNotice(null), null);
    assert.strictEqual(lastNotice({ body: null, comments: [{}, { body: null }] }), null);
  });
});

describe("repeatsLastNotice", () => {
  test("a run held with the same result as the last notice repeats it", () => {
    assert.strictEqual(repeatsLastNotice(issueWith(heldNotice("A", 1)), heldNotice("A", 2)), true);
    assert.strictEqual(repeatsLastNotice(issueWith(heldNotice("A", 1), "On it."), heldNotice("A", 3)), true);
  });

  test("a run held with another result does not", () => {
    assert.strictEqual(repeatsLastNotice(issueWith(heldNotice("A", 1)), heldNotice("B", 2)), false);
  });

  test("only the newest notice counts: going back to an earlier result is news again", () => {
    const issue = issueWith(heldNotice("A", 1), heldNotice("B", 2));
    assert.strictEqual(repeatsLastNotice(issue, heldNotice("A", 3)), false);
    assert.strictEqual(repeatsLastNotice(issue, heldNotice("B", 3)), true);
  });

  test("a run that breaks at the same step repeats; another step, or a held run after it, does not", () => {
    const issue = issueWith(heldNotice("A", 1), crashNotice("Run update script", 2));
    assert.strictEqual(repeatsLastNotice(issue, crashNotice("Run update script", 3)), true);
    assert.strictEqual(repeatsLastNotice(issue, crashNotice("Run tests", 3)), false);
    assert.strictEqual(repeatsLastNotice(issue, heldNotice("A", 3)), false);
  });

  test("an issue without a notice never counts as a repeat", () => {
    assert.strictEqual(repeatsLastNotice(issueWith("Opened by hand."), heldNotice("A", 1)), false);
    assert.strictEqual(repeatsLastNotice({}, heldNotice("A", 1)), false);
    // A person quoting the text without the marker is not a notice.
    assert.strictEqual(repeatsLastNotice(issueWith("A tracker run did not publish.\n\nA"), heldNotice("A", 1)), false);
  });
});

describe("held runs, day after day", () => {
  const entry = (category) => ({ category, summary: "Summary.", source: "2025 report", citation: "2025 report" });
  const published = { state: { "US-ID": entry("ENACTED_ANTI_PERSONHOOD"), "US-CA": entry("NO_SPECIFIC_ACTION") } };
  const many = {
    ...published.state,
    "US-MO": entry("FAILED_ATTEMPTS"),
    "US-OH": entry("FAILED_ATTEMPTS"),
    "US-SC": entry("FAILED_ATTEMPTS"),
    "US-TN": entry("FAILED_ATTEMPTS")
  };
  const candidate = (state, errorCount) => ({
    state,
    bills: {},
    siteSummary: buildSiteSummary(state),
    stateBills: buildStateBills({}, handKeptFor(state)),
    report: { started_at: "2026-12-10T00:00:00Z", search_total: 200, error_count: errorCount, errors: [] }
  });
  const summaryOf = (outcome) => formatSummary(outcome);

  test("over the limit with another problem: one notice, one follow-up when the limit stops being the reason, then quiet", () => {
    const day1 = validateRun({ published, candidate: candidate(many, 1), currentYear: 2026 });
    assert.strictEqual(day1.result, "hold");
    const issue = issueWith(heldNotice(summaryOf(day1), 1));

    // Day 2 comes out the same. The limit no longer holds it, the failed bill still does.
    const day2 = validateRun({ published, candidate: candidate(many, 1), held: { state: many }, currentYear: 2026 });
    assert.strictEqual(day2.result, "hold");
    assert.strictEqual(repeatsLastNotice(issue, heldNotice(summaryOf(day2), 2)), false);
    issue.comments.push({ body: heldNotice(summaryOf(day2), 2) });

    // Day 3 and later say what day 2 said.
    const day3 = validateRun({ published, candidate: candidate(many, 1), held: { state: many }, currentYear: 2026 });
    assert.strictEqual(repeatsLastNotice(issue, heldNotice(summaryOf(day3), 3)), true);

    // A day on which two bills fail is news.
    const day4 = validateRun({ published, candidate: candidate(many, 2), held: { state: many }, currentYear: 2026 });
    assert.strictEqual(repeatsLastNotice(issue, heldNotice(summaryOf(day4), 4)), false);
  });

  test("over the limit only: the next day's run that comes out the same publishes, so there is nothing to post", () => {
    const day1 = validateRun({ published, candidate: candidate(many, 0), currentYear: 2026 });
    assert.strictEqual(day1.result, "hold");
    const day2 = validateRun({ published, candidate: candidate(many, 0), held: { state: many }, currentYear: 2026 });
    assert.strictEqual(day2.result, "pass");
  });

  test("a different result every day is posted every day", () => {
    const other = { ...many, "US-TN": entry("PENDING_LEGISLATION") };
    const day1 = validateRun({ published, candidate: candidate(many, 0), currentYear: 2026 });
    const day2 = validateRun({ published, candidate: candidate(other, 0), held: { state: many }, currentYear: 2026 });
    assert.strictEqual(day2.result, "hold");
    assert.strictEqual(repeatsLastNotice(issueWith(heldNotice(summaryOf(day1), 1)), heldNotice(summaryOf(day2), 2)), false);
  });
});

describe("scripts/same-notice.js", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tracker-notice-"));
  const file = (name, content) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, content, "utf8");
    return target;
  };
  const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, "scripts", "same-notice.js"), ...args], { encoding: "utf8" });
  const issueFile = file("issue.json", JSON.stringify(issueWith(heldNotice("A", 1), "On it.")));

  test("exits 0 for a repeat and 1 for a new notice", () => {
    assert.strictEqual(run("--issue", issueFile, "--notice", file("same.md", heldNotice("A", 2))).status, 0);
    assert.strictEqual(run("--issue", issueFile, "--notice", file("new.md", heldNotice("B", 2))).status, 1);
  });

  test("exits 2, never 0, when it cannot tell", () => {
    const noticeFile = file("notice.md", heldNotice("A", 2));
    assert.strictEqual(run("--issue", path.join(dir, "missing.json"), "--notice", noticeFile).status, 2);
    assert.strictEqual(run("--issue", file("broken.json", "HTTP 502"), "--notice", noticeFile).status, 2);
    assert.strictEqual(run("--issue", file("empty.json", ""), "--notice", noticeFile).status, 2);
    assert.strictEqual(run("--issue", issueFile).status, 2);
    assert.strictEqual(run("--issue", issueFile, "--notice", path.join(dir, "missing.md")).status, 2);
  });
});

describe("the workflow and the notice rules agree", () => {
  test("the workflow's marker is the one the script looks for", () => {
    assert.ok(WORKFLOW.includes(`NOTICE_MARKER: '${NOTICE_MARKER}'`));
  });

  test("both notices start with the marker and end with a run log line that is left out of the comparison", () => {
    assert.strictEqual(WORKFLOW.split('echo "$NOTICE_MARKER"').length - 1, 2);
    const runLogLines = [...WORKFLOW.matchAll(/^\s*echo "(\[Run log\]\([^"]*\))"$/gm)].map((match) => match[1]);
    assert.strictEqual(runLogLines.length, 2);
    runLogLines.forEach((line) => {
      const expanded = line
        .replace("$GITHUB_SERVER_URL", "https://github.com")
        .replace("$GITHUB_REPOSITORY", "example/tracker")
        .replace("$GITHUB_RUN_ID", "123");
      assert.strictEqual(comparable(expanded), "");
    });
  });

  test("both notices are posted through scripts/same-notice.js", () => {
    assert.strictEqual(WORKFLOW.split("node scripts/same-notice.js").length - 1, 2);
  });
});
