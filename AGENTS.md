# Repository Guidelines

## Project Structure & Module Organization
- Root contains `prototype-usa.html`, a static amCharts choropleth for AI personhood statuses across U.S. states.
- Styling is pulled from Tailwind CDN; map rendering and data live in the inline `<script>` block (see `categories` and `stateData` objects).
- Keep additional assets beside the HTML (e.g., `data/` for CSV/JSON, `img/` for screenshots) to avoid breaking relative paths.
- Automation docs and Letta role live in `docs/automation-and-letta.md`.

## Build, Test, and Development Commands
- Serve locally to avoid CORS quirks: `python -m http.server 8000` then open `http://localhost:8000/prototype-usa.html`.
- For quick validation, just open the file directly in a browser, but prefer the local server when loading future external assets.
- After edits, hard-refresh with devtools open to confirm tooltips, colors, and zoom controls still work.

## Coding Style & Naming Conventions
- Use 2-space indentation; keep HTML/JS in the existing style (double quotes in HTML attributes, camelCase for JS variables, UPPER_SNAKE for future shared constants).
- Group data first (category definitions, state mappings), then chart configuration, then styling tweaks; add short inline comments only where logic is non-obvious.
- If adding scripts or styles, prefer separate files and reference them with relative paths from the HTML root.

## Testing Guidelines
- `npm test` covers the automation scripts. For the map page there is no automated suite; rely on manual checks in modern browsers (Chrome/Firefox). Validate that each state renders, tooltips wrap correctly, and legend colors match the `categories` palette.
- When adding states or categories, verify hover states, zoom controls, and that default fills still apply to missing data.

## Commit & Pull Request Guidelines
- Use concise, present-tense commits (e.g., "Add WA failed-attempt tooltip", "Tighten legend spacing").
- PRs should note scope, screenshots of the map/legend after changes, and any data sources consulted. Link issues if applicable and call out any new external dependencies (CDNs, datasets).

## Data & Content Updates
- Keep category colors and wording consistent with the legend; adjust both the `categories` object and legend markup together.
- Document the source and year for new legal entries in `stateData.summary` so changes remain auditable.
- Automation pipeline: see `docs/automation.md`. `scripts/update-personhood.js` searches LegiScan, fetches the text of each new or changed bill (`scripts/lib/bill-text.js`) and classifies the bill from it with Gemini (kind only: anti-personhood or functional; a relevant bill needs a quote that is found in the text, and a bill the run cannot tell about makes no claim and is tried again the next day), keeps relevant bills in `data/relevant-bills.json` and re-checks the open ones each run, then recomputes `data/state-legislation.json` from those bills plus `data/baseline-2025-report.json`. LegiScan status decides each bill's stage. It also writes `data/site-summary.json` for the website, `data/legiscan-personhood-history.json` and `data/run-report.{json,md}`. The workflow runs once a day. `scripts/validate-run.js` decides whether a run publishes to main or is held on `tracker-held` with an issue; `scripts/same-notice.js` keeps a run that fails the same way as the last one from adding another comment to that issue. Use `FORCE_REVIEW=1` to reclassify every search result after a query change; a model change needs no flag, because the next run classifies every search result and tracked bill again, and the same holds after a change to `CLASSIFIER_INPUT_VERSION` in `scripts/lib/gemini.js`, which must be raised whenever the prompt's input or the answer format changes. `npm test` runs unit tests and a stubbed end-to-end run.
