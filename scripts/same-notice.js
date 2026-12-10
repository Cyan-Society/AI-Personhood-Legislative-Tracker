#!/usr/bin/env node

/**
 * Tells whether a notice repeats the last one on an issue.
 *   node scripts/same-notice.js --issue FILE --notice FILE
 * --issue is the output of `gh issue view N --json body,comments`; --notice is the text
 * the run is about to post.
 * Exits 0 when the issue's newest notice already says the same, 1 when it does not, and
 * 2 when that could not be worked out. The workflow posts the notice on 1 and on 2.
 */

const fs = require("fs");
const { repeatsLastNotice } = require("./lib/issue-notice");

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--issue") args.issue = argv[++i];
    else if (flag === "--notice") args.notice = argv[++i];
    else throw new Error(`Unknown argument ${flag}`);
  }
  if (!args.issue || !args.notice) throw new Error("--issue and --notice are required");
  return args;
}

try {
  const args = parseArgs(process.argv.slice(2));
  const issue = JSON.parse(fs.readFileSync(args.issue, "utf8"));
  const notice = fs.readFileSync(args.notice, "utf8");
  process.exit(repeatsLastNotice(issue, notice) ? 0 : 1);
} catch (err) {
  console.error(err.message);
  process.exit(2);
}
