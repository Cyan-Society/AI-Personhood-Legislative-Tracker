# Weekly automation

The tracker updates itself every Sunday at 00:00 UTC (`.github/workflows/weekly-update.yml`). Nobody edits the data by hand.

## What a run does

1. Searches LegiScan for this year's AI personhood bills (`scripts/update-personhood.js`).
2. Sends new or changed bills to Gemini, which decides whether a bill is relevant and what kind it is: anti-personhood, or functional regulation (such as keeping licensed titles for humans).
3. Re-fetches every tracked bill that can still pass or die, searched or not, so a bill that dies when its session ends is noticed.
4. Recomputes every state from scratch: the best-ranked of its 2025 report entry (`data/baseline-2025-report.json`) and its bills (`data/relevant-bills.json`).
5. Writes `data/state-legislation.json` (the map), `data/site-summary.json` (counts and names for the website's text), the run report and the search history.
6. Checks the result (`scripts/validate-run.js`) and either publishes it or holds it.

## How a bill's stage is decided

LegiScan's own record decides the stage; Gemini's guess about the stage is ignored. Gemini is not shown the bill's status at all: it writes a one-sentence digest of what the bill does, and the run puts the stage label from LegiScan in front of it ("HB3546 (Failed 2026): ...").

| LegiScan | Anti-personhood bill | Functional bill |
| --- | --- | --- |
| Status 4, passed | Enacted anti-personhood law | Functional regulation |
| Status 5 or 6, vetoed or failed | Failed attempt | no map effect |
| Session adjourned sine die, or a prior session | Failed attempt | no map effect |
| Status 3, enrolled (awaiting signature) | Pending legislation | no map effect |
| Anything else | Pending legislation | no map effect |

A state can move down: when its only pending bill dies, it shows a failed attempt (or its 2025 report entry).

## When a run publishes

A run publishes to `main` only if all of these hold:

- every state key, category, summary and source is well formed;
- no bill failed to fetch or classify, and the search returned bills;
- no state disappeared from the map;
- every bill-based entry matches LegiScan's status for that bill, and every enacted or functional entry cites a passed bill;
- no bill summary on the map names a stage itself ("active legislation", "pending", "failed" and similar), since that can contradict the label;
- `site-summary.json` agrees with the map;
- at most 3 states changed category, unless the run reproduces the last held run or was started with `accept_changes`.

Otherwise the run goes to the `tracker-held` branch, `main` and the website keep the last published data, and an issue labelled `tracker-run` says what failed. A crash opens the same issue.

## Reviewing a held run

1. Open the issue and follow the compare link to see what changed; `data/run-report.md` on `tracker-held` lists each state and bill change.
2. If it looks right: Actions → Weekly Data Update → Run workflow, tick `accept_changes`. That run repeats the update and publishes if every other check passes.
3. If the only problem was the change limit, doing nothing also works: next week's run publishes on its own when it comes out the same.

## Testing locally

`npm test` runs the unit tests and an end-to-end run against stubbed LegiScan and Gemini APIs. No keys are needed.
