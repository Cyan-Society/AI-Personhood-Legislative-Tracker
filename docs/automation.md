# Automation

The tracker updates itself every day at 00:00 UTC. The workflow is `.github/workflows/weekly-update.yml`, shown in Actions as "Tracker Data Update". Nobody edits the data by hand.

## What a run does

1. Searches LegiScan for this year's AI personhood bills (`scripts/update-personhood.js`).
2. Sends new or changed bills to Gemini (model `gemini-4-hydrogen`), which decides whether a bill is relevant and what kind it is: anti-personhood, or functional regulation (such as keeping licensed titles for humans).
3. Re-fetches every tracked bill that can still pass or die, searched or not, so a bill that dies when its session ends is noticed.
4. Recomputes every state from scratch: the best-ranked of its 2025 report entry (`data/baseline-2025-report.json`) and its bills (`data/relevant-bills.json`).
5. Writes `data/state-legislation.json` (the map), `data/site-summary.json` (counts and names for the website's text), the run report and the search history.
6. Checks the result (`scripts/validate-run.js`) and either publishes it or holds it.

## The daily schedule

A run starts every day at 00:00 UTC. GitHub can start it some minutes late.

- A run that passes its checks publishes on its own. Nobody has to approve it.
- On most days no bill is new or changed. The run then sends nothing to Gemini, re-checks the tracked bills that can still pass or die, and publishes the same map. Only the dates in the data files change.
- A new or changed bill is classified on the day the search first shows it. The classification is one Batch API job, and the run waits for it for up to 5 hours.
- Runs go one at a time. If a run is still going at 00:00 UTC, the next one waits for it.
- A held run stays off the site. Every run starts from the published data, so the next day's run does the held run's work again and can publish in its place.

## The model

Bills are classified by Google's `gemini-4-hydrogen` at thinking level `HIGH`, in one Batch API job per run. A scheduled run sets neither value, so it uses the defaults in `scripts/update-personhood.js`. A manual run can pick another thinking level for that one run (see "Comparing thinking levels" below).

- `GEMINI_MODEL` names another model.
- `GEMINI_THINKING_LEVEL` is `LOW`, `MEDIUM`, `HIGH` or `XHIGH` for a Gemini 4 model. Leave it empty to use the model's own default. Any other value stops the run before it makes a request.
- `GEMINI_BATCH=0` makes one direct call per bill instead of a batch job.

### When the model changes

Every run writes the name of its model into `data/run-report.json`. The next run reads that name. If it differs from the model now in use, the run reviews everything once:

- every bill the search returns and every tracked bill in `data/relevant-bills.json` goes to the new model, including tracked bills from older sessions;
- the report records `model_changed: true` and the old name in `previous_model`.

This keeps every published classification the work of one model. Nobody has to start it.

The usual checks still decide whether that run publishes. A new model can judge a bill differently, so more than 3 states may change category, and the run is then held like any other. While it is held, `main` still names the old model, so each day's run reviews everything again until one publishes.

`FORCE_REVIEW=1` (the `force_review` box) is not needed for a model change. It re-classifies every bill the search returns and leaves tracked bills that the search no longer returns as they are.

## Token use and cost

Each reply from Gemini says how many tokens the request used. A run adds these up and writes the totals to `data/run-report.json` under `usage`. `data/run-report.md` shows the same numbers in two lines.

| Report field | Gemini's field | What it counts |
| --- | --- | --- |
| `requests` | | Replies received from Gemini, usable or not |
| `input_tokens` | `promptTokenCount` | The prompt |
| `output_tokens` | `candidatesTokenCount` | The answer, without the thinking |
| `thinking_tokens` | `thoughtsTokenCount` | The model's thinking |
| `total_tokens` | `totalTokenCount` | Everything Gemini counted for the request |
| `requests_without_usage` | | Replies that gave no token counts |

- `output_tokens` does not include thinking. Google bills thinking at the output price, so the billed output is `output_tokens` plus `thinking_tokens`.
- A reply that could not be used is still counted, because Google bills it.
- A reply without token counts adds nothing to the token totals. It is counted in `requests_without_usage`. When that number is above zero, the totals are lower than what the run really used.
- A request that got no reply, or an error in place of a reply, is not counted.
- A run that classifies nothing reports zero everywhere.

The report holds no prices, because prices change. To work out what a run cost, look up the run's model (`model` in the report) on [Google's pricing page](https://aistudio.google.com/docs/pricing). Prices there are per million tokens.

```
cost = input_tokens / 1,000,000 × input price
     + (output_tokens + thinking_tokens) / 1,000,000 × output price
```

Use the Batch prices when the report says `gemini_batch: true`, and the standard prices when it says `false`.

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
- at most 3 states changed category in one run, unless the run comes out the same as the last held run or was started with `accept_changes`. "The same" means the same category for every state.

Otherwise the run is held: it goes to the `tracker-held` branch, and `main` and the website keep the last published data.

So a run that changes more than 3 states waits one day. If the next day's run comes out the same, it publishes. A run held for any other reason stays held until a later run passes every check.

## The issue for a held or broken run

A run that is held, or that stops with an error, is reported in an issue labelled `tracker-run`. There is one open issue at a time.

- The first such run opens the issue. It says what failed and links to the run log.
- A later run adds a comment only when it has something new to say: other state changes, other problems, or an error at another step. A run that is held with the same result, or that stops at the same step, adds nothing. A run that fails the same way every day leaves one notice, not one a day.
- The issue stays open while runs are held or broken. It closes by itself when a run publishes.
- If the issue was closed by hand and a run is held or broken again, that run opens a new issue.

To decide, the run compares its notice with the last notice on the issue, leaving out the link to the run log (`scripts/same-notice.js`). If it cannot read the issue, it posts the notice.

## Reviewing a held run

1. Open the issue and follow the compare link to see what changed; `data/run-report.md` on `tracker-held` lists each state and bill change. The branch always holds the newest held run.
2. If it looks right: Actions → Tracker Data Update → Run workflow, tick `accept_changes`. That run repeats the update and publishes if every other check passes.
3. If the only problem was the change limit, doing nothing also works: the next day's run publishes on its own when it comes out the same.

## Trying a branch with a trial run

A trial run shows what a branch would do with real LegiScan and Gemini calls. It publishes nothing.

1. Push the branch to GitHub.
2. Actions → Tracker Data Update → Run workflow. Under "Use workflow from", choose the branch. Tick `trial`.
3. When the run ends, open its page and download the artifact. Its name is `tracker-trial-` followed by the run's id.

The artifact holds:

- `data/`: the data folder as the run left it, without the local database;
- `validation.md`: the branch and commit, the model and thinking level the run used, and the result of the checks. "Result: published" there means a real run would have published. "Result: held" means it would have been held.

A trial run uses the branch's code and starts from the branch's copy of `data/`. It makes the same LegiScan and Gemini calls as a scheduled run. It does not commit or push, does not touch `main` or `tracker-held`, and does not open, close or comment on an issue. If it stops with an error, the job fails and its log says why.

`accept_changes` and `force_review` work in a trial run as they do in a real one. A trial run does not wait for any other run, and no run waits for it, so two trial runs started together run side by side.

### Comparing thinking levels

The Run workflow form has a `thinking_level` list: `default`, `LOW`, `MEDIUM`, `HIGH` and `XHIGH`. The choice sets `GEMINI_THINKING_LEVEL` for that one run. `default` leaves it unset, so the run uses the level set in the code (`HIGH`). A scheduled run always uses the level set in the code.

To compare two levels, for example `HIGH` and `XHIGH`:

1. Start two trial runs from the same branch, one per level. Tick `trial` in both.
2. Download both artifacts. Each has its own run's id in its name. `validation.md` names the model and the thinking level, and so does `data/run-report.json` (`model`, `thinking_level`).
3. Compare the two `data/` folders: `state-legislation.json` for the map, `relevant-bills.json` for each bill's classification, and `usage` in `run-report.json` for the tokens each level used.

A trial run classifies what a real run from that branch would classify. On a first run or after a model change, that is every bill. Otherwise it is only new or changed bills, and you tick `force_review` in both runs to send every bill the search returns to the model.

`thinking_level` also works without `trial`. Such a run publishes what the chosen level decided, and later runs go back to the level in the code. Leave it at `default` unless the run is a trial.

## Testing locally

`npm test` runs the unit tests and an end-to-end run against stubbed LegiScan and Gemini APIs. No keys are needed.
