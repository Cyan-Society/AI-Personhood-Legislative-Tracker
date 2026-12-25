#!/usr/bin/env node

/**
 * Rebuilds data/state-bills.json from the data already in the repository, with no LegiScan
 * or Gemini calls. The daily run does this itself; run it after correcting
 * data/hand-kept-bills.json so that the correction shows without waiting for the next run.
 */

const fs = require("fs");
const path = require("path");
const { buildStateBills } = require("./lib/state-bills");

const DATA_DIR = path.resolve(__dirname, "..", "data");
const read = (name) => JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), "utf8"));

const published = read("site-summary.json");
const stateBills = buildStateBills(read("relevant-bills.json").bills, read("hand-kept-bills.json").bills, {
  asOf: published.as_of,
  runId: published.run_id,
  // The year of the published run, so the stages match the map it wrote.
  currentYear: new Date(published.as_of).getUTCFullYear()
});
fs.writeFileSync(path.join(DATA_DIR, "state-bills.json"), `${JSON.stringify(stateBills, null, 2)}\n`, "utf8");
console.log(`Listed ${stateBills.counts.bills} bills in ${stateBills.counts.states} states.`);
