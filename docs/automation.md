# Automation

The tracker updates itself every day at 00:00 UTC. The workflow is `.github/workflows/weekly-update.yml`, shown in Actions as "Tracker Data Update". The data is not edited by hand, apart from two files: `data/baseline-2025-report.json` and `data/hand-kept-bills.json`.

## What a run does

1. Searches LegiScan for this year's AI personhood bills (`scripts/update-personhood.js`).
2. Fetches the newest text of each new or changed bill from LegiScan and sends it to Gemini (model `gemini-4-hydrogen`), which decides whether a bill is relevant and what kind it is: anti-personhood, pro-personhood (recognizing or protecting AI), or functional regulation (such as keeping licensed titles for humans). See "What the model reads" below.
3. Re-fetches every tracked bill that can still pass or die, searched or not, so a bill that dies when its session ends is noticed.
4. Recomputes every state from scratch: the best-ranked of its 2025 report entry (`data/baseline-2025-report.json`) and its bills (`data/relevant-bills.json`).
5. Writes `data/state-legislation.json` (the map), `data/state-bills.json` (every bill for each state), `data/site-summary.json` (counts and names for the website's text), the run report and the search history.
6. Checks the result (`scripts/validate-run.js`) and either publishes it or holds it.

## The daily schedule

A run starts every day at 00:00 UTC. GitHub can start it some minutes late.

- A run that passes its checks publishes on its own. Nobody has to approve it.
- On most days no bill is new or changed, and none is waiting for an answer. The run then sends nothing to Gemini, re-checks the tracked bills that can still pass or die, and publishes the same map. Only the dates in the data files change.
- A new or changed bill is classified on the day the search first shows it. The classification is one Batch API job (more when the requests are too large for one), and the run waits for up to 5 hours.
- A bill the last run could not tell about is sent to the model again.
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

## What the model reads

The model judges a bill from the bill's own text. Before this, it saw only the title and description, and classified some bills by what their titles suggested.

### The text

For every bill that goes to the model, the run takes the list of text documents from LegiScan's `getBill` reply (`texts`) and fetches the newest one with `getBillText`. Fiscal notes, analyses and veto documents are not bill text and are left out. The document is turned into plain text in `scripts/lib/bill-text.js`:

- HTML: tags, scripts and styles are removed. Text marked as struck out (`<strike>`, `<s>`, `<del>`) is dropped, because it is being removed from the law.
- PDF: the text layer is read with the `unpdf` package. A scanned PDF has no text layer and cannot be read. Struck-out text in a PDF cannot be told from the rest and stays in.
- Word, WordPerfect and RTF documents are not read.

If the newest document cannot be read, the run tries the version before it, once, and tells the model that it is not the newest. If no document can be read, or the bill has none yet, or the fetch fails, the model gets the title and description alone and is told so.

A tracked bill that is only re-checked for its status gets no text fetch.

### Long bills

A text of up to 40,000 characters (about 10,000 tokens) is sent whole. A longer one is cut to an excerpt of that size: its first 6,000 characters, then the passages around the terms the tracker looks for (personhood and legal person first, then "person" or "human" near a mention of artificial intelligence, then other mentions of artificial intelligence). The prompt says that it is an excerpt, and `[...]` marks each gap.

### The answer

The model answers in JSON with `relevant`, `cannot_tell`, `category`, `scope`, `summary`, `evidence` and `reason`. The run then decides:

| The model says | The run |
| --- | --- |
| Relevant, with a quote that is in the supplied text | tracks the bill |
| Relevant, but the quote is missing or is not in the supplied text | cannot tell |
| It cannot tell | cannot tell |
| Not relevant, having read the text | skips the bill |
| Not relevant, having seen only the title and description | cannot tell |

- The quote is the model's `evidence`: up to 40 words copied from the text. The check compares letters only, so line breaks, line numbers in the margin, hyphens at line ends and curly or straight quote marks make no difference. A quote under 20 letters is not accepted. For a bill judged from its title, the quote must be in the title or the description.
- A title cannot settle what a bill's text says, since the search matches on text. That is why "not relevant" from a title alone counts as "cannot tell".
- A reply that is not JSON, or that lacks `relevant`, is an error, as before. Errors hold the run.

### Bills the run cannot tell about

A bill the run cannot tell about makes no claim on the map.

- A new bill is not added to `data/relevant-bills.json`.
- A tracked bill keeps its record: its kind, summary and quote stay as they were. Its LegiScan status is still refreshed, so its stage can move.
- The bill is listed in `data/run-report.json` under `uncertain`, with the reason and whether its text was read.
- The next run tries it again, whether or not LegiScan shows a change. It keeps being tried each day until it gets an answer.
- It does not hold the run and is not an error.

### What is recorded

Each record in `data/relevant-bills.json` says what its classification rests on:

| Field | Meaning |
| --- | --- |
| `judged_from` | `text` or `title` |
| `evidence` | The quote that was found in the supplied text |
| `excerpt` | `true` when the model saw an excerpt of a long bill |
| `text_doc_id`, `text_date`, `text_type` | The LegiScan document that was read, its date and its version (Introduced, Amended, Enrolled and so on) |
| `text_state_link`, `text_url` | That document on the state's site and on LegiScan |

The `text_` fields are `null` for a bill judged from its title. A record written before the text was read has none of these fields until its bill is classified again.

In `data/state-legislation.json`, an entry that comes from a bill also carries `judged_from` and, when there is one, `text_link` (the document on the state's site). Entries from `data/baseline-2025-report.json` are copied as they are. That file is kept by hand: an entry checked against the state's own page links to that page in `source` and `citation`, and the rest say "2025 report". To correct one, change it there and in `data/state-legislation.json` and `data/site-summary.json` together, or the next run brings the old entry back.

`data/run-report.json` adds:

| Field | Meaning |
| --- | --- |
| `classifier_input`, `previous_classifier_input`, `classifier_input_changed` | See "When the model's input changes" |
| `text_stats.from_text`, `text_stats.excerpts` | Bills judged from their text, and how many of those from an excerpt |
| `text_stats.from_title`, `text_stats.no_document` | Bills judged from the title and description only, and how many of those had no text document |
| `text_stats.requested`, `text_stats.fetch_failed` | `getBillText` queries sent, and how many failed |
| `text_stats.cache_hits` | Texts taken from the local database |
| `text_stats.unreadable` | Documents that were fetched but could not be read |
| `uncertain`, `uncertain_count` | The bills the run could not tell about: `bill_id`, `state`, `bill_number`, `reason`, `cause` (`model`, `evidence` or `title`), `text_available`, `tracked` |
| `retried_count` | Bills tried again because the last published run could not tell |
| `text_problems` | Each document that could not be fetched or read, and why |

Each item in `applied_updates` also carries `judged_from`, `excerpt` and `evidence`. `data/run-report.md` shows the counts and both lists. The check prints the same counts and the "cannot tell" list on the run's page, and in `validation.md` for a trial run. They are not in the issue for a held run.

### When the model's input changes

`CLASSIFIER_INPUT_VERSION` in `scripts/lib/gemini.js` numbers what the model is given and asked. `1` was the title and description; `2` was the bill text, the quote and "cannot tell"; `3` adds the category `PRO_PERSONHOOD` and `scope` (see "Every bill for each state"), and tells the model that existing law a bill reprints is not what the bill does. A bill that amends one definition often prints the whole list, and plain text loses the underlining that marks the new words. Every run writes the number to `data/run-report.json` as `classifier_input`.

When a run finds another number in the published report, or none, it reviews everything once, as it does after a model change: every bill the search returns and every tracked bill goes to the model. The report records `classifier_input_changed: true`. The usual checks decide whether that run publishes, and while it is held, each day's run reviews everything again.

Raise the number whenever the prompt's input or the answer format changes.

### LegiScan queries

A classified bill costs two LegiScan queries (`getBill`, `getBillText`), or three when the newest document cannot be read. A bill that is only re-checked costs one. A full review of about 225 bills is about 460 queries with the search pages. The plain text of each document is kept in the local database (`bill_texts`), so a document with the same `doc_id` and `text_hash` is not fetched twice into the same database. The workflow builds a new database on every run, so this saves queries on a developer's machine, not in the daily run.

### Batch jobs

Requests are sent inline in the batch job. Google limits an inline job to 20 MB, and limits how many tokens an account may have waiting in batch jobs. When a run's requests would pass 16 MB or about 2,000,000 tokens (estimated at four bytes a token), the run splits them into several jobs and runs them one after another. All of them share the 5-hour wait.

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

LegiScan can be months late in marking a session as adjourned. `ENDED_SESSIONS` in `scripts/lib/bill-status.js` lists the sessions known to be over, each with the state's own record of it.

A pro-personhood bill has no map effect at any stage, because the map has no category for it. It is listed for its state in `data/state-bills.json`.

A state can move down: when its only pending bill dies, it shows a failed attempt (or its 2025 report entry).

## Every bill for each state

The map shows one entry a state, so a newer bill can be hidden behind a law. `data/state-bills.json` lists every bill the tracker has found for each state. It is built in `scripts/lib/state-bills.js` from two files:

- `data/relevant-bills.json`, the bills the daily run tracks. Federal bills are tracked too, but they are not listed.
- `data/hand-kept-bills.json`, bills the search does not return: the older laws behind the 2025 report entries, and a few bills found by other means. Each was read on the state's own site, and `checked_on` says when. Only bills that passed or failed belong there, because nothing updates their stage. When the daily run tracks the same bill, its record is used and the hand-kept one is left out.

| Field | Meaning |
| --- | --- |
| `number`, `bill_number` | The number as people write it (`HB 249`), and as LegiScan or the state stores it |
| `stage`, `label` | `PASSED`, `PENDING` or `FAILED`, and the words for it (`Enacted 2024`). A bill that runs out of time fails in the year its session ends. A Tennessee bill that became law through its companion says so |
| `direction` | `DENIES`: denies AI legal personhood, or excludes AI from a legal definition of "person". `PROTECTS`: recognizes legal personhood in AI, or gives AI legal protections in AI's own right. `NEITHER`: regulates AI, or keeps a role for humans, without deciding AI's legal status |
| `scope` | For a bill that denies: `ALL_LAW` when it covers the state's law in general, `SOME_LAWS` when it covers only the laws it names. `null` when it is not known, and for every other bill |
| `law` | Where a hand-kept law sits in the state's code |
| `state_link`, `text_link`, `legiscan_link` | The bill's page and text on the state's site, and its page on LegiScan |
| `basis` | `bill` for a tracked bill, `hand` for a hand-kept one |

`direction` follows from the bill's kind in `relevant-bills.json`: `ANTI_PERSONHOOD`, `PRO_PERSONHOOD` or `FUNCTIONAL`. The model also decides `scope`. A bill that only groups AI with corporations, or treats both differently from natural persons, does not deny AI personhood, and the model is told so: a corporation is a legal person.

A summary names AI each time and never calls AI "it", "they" or "them". The model is told so.

`counts` and `states_with` hold the totals and the lists of states a sentence needs, so that no page carries typed numbers. In `states_with`, a state's `scope` is `SOME_LAWS` only when every matching bill covers only some laws.

After correcting `data/hand-kept-bills.json`, run `node scripts/build-state-bills.js` to rebuild the list from the published data, with no LegiScan or Gemini calls. To add a law that changes what the map shows, correct `data/baseline-2025-report.json` as well: a run in which the list and the map disagree is held.

## When a run publishes

A run publishes to `main` only if all of these hold:

- every state key, category, summary and source is well formed;
- no bill failed to fetch or classify, and the search returned bills;
- no state disappeared from the map;
- every bill-based entry matches LegiScan's status for that bill, and every enacted or functional entry cites a passed bill;
- no bill summary on the map or in `state-bills.json` names a stage itself ("active legislation", "pending", "failed" and similar), since that can contradict the label;
- `site-summary.json` agrees with the map;
- `state-bills.json` lists every tracked state bill once, at its LegiScan stage, and each state's bills add up to the category the map shows;
- at most 3 states changed category in one run, unless the run comes out the same as the last held run or was started with `accept_changes`. "The same" means the same category for every state.

Otherwise the run is held: it goes to the `tracker-held` branch, and `main` and the website keep the last published data.

A bill the run could not tell about does not hold a run. It makes no claim, and it is listed in the report.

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
- `validation.md`: the branch and commit, the model and thinking level the run used, and the result of the checks. "Result: published" there means a real run would have published. "Result: held" means it would have been held. After the result come the counts of what the model read and the list of bills it could not tell about.

A trial run uses the branch's code and starts from the branch's copy of `data/`. It makes the same LegiScan and Gemini calls as a scheduled run. It does not commit or push, does not touch `main` or `tracker-held`, and does not open, close or comment on an issue. If it stops with an error, the job fails and its log says why.

`accept_changes` and `force_review` work in a trial run as they do in a real one. A trial run does not wait for any other run, and no run waits for it, so two trial runs started together run side by side.

### Comparing thinking levels

The Run workflow form has a `thinking_level` list: `default`, `LOW`, `MEDIUM`, `HIGH` and `XHIGH`. The choice sets `GEMINI_THINKING_LEVEL` for that one run. `default` leaves it unset, so the run uses the level set in the code (`HIGH`). A scheduled run always uses the level set in the code.

To compare two levels, for example `HIGH` and `XHIGH`:

1. Start two trial runs from the same branch, one per level. Tick `trial` in both.
2. Download both artifacts. Each has its own run's id in its name. `validation.md` names the model and the thinking level, and so does `data/run-report.json` (`model`, `thinking_level`).
3. Compare the two `data/` folders: `state-legislation.json` for the map, `relevant-bills.json` for each bill's classification, and `usage` in `run-report.json` for the tokens each level used.

A trial run classifies what a real run from that branch would classify. On a first run, or after a change of model or of the model's input, that is every bill. Otherwise it is only new or changed bills, and you tick `force_review` in both runs to send every bill the search returns to the model.

`thinking_level` also works without `trial`. Such a run publishes what the chosen level decided, and later runs go back to the level in the code. Leave it at `default` unless the run is a trial.

## Testing locally

`npm test` runs the unit tests and an end-to-end run against stubbed LegiScan and Gemini APIs. No keys are needed.
