#!/usr/bin/env node

/**
 * Checks a finished weekly run before it publishes.
 *   node scripts/validate-run.js --published DIR --candidate DIR [--held DIR]
 *     [--accept-changes] [--max-changes N] [--summary FILE]
 * Prints the outcome, writes result=pass|hold to $GITHUB_OUTPUT when set, and exits 0
 * either way. A nonzero exit means the check itself could not run.
 */

const fs = require("fs");
const path = require("path");
const { validateRun, formatSummary, DEFAULT_MAX_CHANGES } = require("./lib/validate");

function parseArgs(argv) {
  const args = { acceptChanges: false, maxChanges: DEFAULT_MAX_CHANGES };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--accept-changes") args.acceptChanges = true;
    else if (flag === "--published") args.published = argv[++i];
    else if (flag === "--candidate") args.candidate = argv[++i];
    else if (flag === "--held") args.held = argv[++i];
    else if (flag === "--summary") args.summary = argv[++i];
    else if (flag === "--max-changes") args.maxChanges = Number(argv[++i]);
    else throw new Error(`Unknown argument ${flag}`);
  }
  if (!args.published || !args.candidate) throw new Error("--published and --candidate are required");
  if (!Number.isInteger(args.maxChanges) || args.maxChanges < 0) throw new Error("--max-changes must be a whole number");
  return args;
}

function readJson(dir, name, { required }) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) {
    if (required) throw new Error(`Missing ${file}`);
    return null;
  }
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const published = { state: readJson(args.published, "state-legislation.json", { required: true }) };
  const candidate = {
    state: readJson(args.candidate, "state-legislation.json", { required: true }),
    report: readJson(args.candidate, "run-report.json", { required: true }),
    bills: readJson(args.candidate, "relevant-bills.json", { required: false })?.bills || {},
    siteSummary: readJson(args.candidate, "site-summary.json", { required: false })
  };
  const heldState = args.held ? readJson(args.held, "state-legislation.json", { required: false }) : null;
  const outcome = validateRun({
    published,
    candidate,
    held: heldState ? { state: heldState } : null,
    acceptChanges: args.acceptChanges,
    maxChanges: args.maxChanges
  });

  const summary = formatSummary(outcome);
  process.stdout.write(summary);
  if (args.summary) fs.writeFileSync(args.summary, summary, "utf8");
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `result=${outcome.result}\nchanges=${outcome.changes.length}\n`);
  }
}

try {
  main();
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
