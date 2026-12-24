# CarbLens as a Claude artifact

`artifact/index.html` is the same app as `../index.html`, built to run inside Claude:

- **Meal analysis** uses the newest Claude Sonnet (`CLAUDE_MODELS` in `adapter.js`; each meal keeps `model`, the one that answered) through the artifact's `sample` capability, billed to the
  viewer's Claude plan. No API key. The old `callGemini(parts)` signature is kept, so prompts are unchanged.
- **Storage** is the artifact database (owner-only rules on `meals/`, `photos/`, `config/`), mirrored
  to localStorage for a fast start. A new phone loads the same history.
- **Google Drive** is written through the viewer's Google Drive connector into
  `CarbLens/CarbLens Live`: one JSON file per meal (replaced when the meal changes, old copy to the
  bin), one JPEG per photo, a daily `snapshot YYYY-MM-DD.json` and a `CarbLens meal log` Google Sheet.
  Failed writes stay queued and retry.
- **Second dose reminder**: a split dose creates a private event in the viewer's primary Google Calendar
  with a popup when the second dose is due, so the phone alerts even when CarbLens is closed. The event asks for a
  glucose check in CarbLens, not for a fixed dose. It follows changes to the dose, moves when the check is put
  off, and is removed when the second dose is logged or skipped, 0 units are logged, or the meal is deleted. Events are
  found again by a ref in their description. Settings has a test button. The artifact must declare the
  Google Calendar tools `list_events`, `create_event`, `update_event` and `delete_event`.
- **FreeStyle Libre**: reads `CarbLens Libre feed.json` from Drive, written by `../libre/Code.gs`. A reading
  under 10 minutes old fills the glucose box and the second dose check, with its age shown. Typed numbers are
  never replaced. A reading above target within 3 hours of a dose is offered, not filled in. The app runs no
  check and logs nothing by itself. `libre-feed.js` holds the rules that don't need the page.
- **Glucose log and dose results**: every sensor reading is kept in `glucose/<UTC day>` (owner-only rule) and in the
  daily Drive snapshot (last 30 days). `glucose.js` follows each meal or insulin-only dose for 4 hours after its last injection. Results
  spoiled by a low, other food or insulin, missing readings, or an unlogged dose are shown but never used for a ratio.
  Nothing here changes a dose or a setting.
- **Event log**: `events/<id>` (owner-only rule) holds low treatments, exercise, long-acting insulin, illness, alcohol and notes,
  plus sensor changes and every settings change, added automatically. Each meal keeps `ctx` (settings, active insulin, sensor value and trend
  when it was logged) and `timing`. Events never change a dose. All of it is in the daily Drive snapshot.
- **Sport**: `sport.js` (`SportLab`) holds the advice rules with their sources. A session is an `exercise` event. The advice never logs
  anything or changes a dose, and insulin is only mentioned above 270 before sport, at half a correction after active insulin.
  WHOOP workouts come from `CarbLens WHOOP feed.json` in Drive (written by `libre/Code.gs`) or from a screenshot read by Claude.
- **WHOOP charts**: Insights, Body stacks one small chart per measure (`BODY_ROWS`) on the same days, glucose first; touching a day reads
  all of them. `SportLab.bodyDays` puts a WHOOP day, which runs from sleep to sleep, on its calendar day. Now shows two weeks in small.
  Workouts show minutes per heart rate zone. WHOOP's API has no heart rate over time and no sleep stage timeline, only totals.
- **Forecast**: `InsightLab.forecast` draws the dotted 2-hour line on Now. Its shaded range is the error that 4 in 5 past forecasts stayed within, from
  `InsightLab.backtest`, which also scores "glucose stays where it is" for comparison. It never changes a dose.
- **Settings**: the list and its pages live in `../index.html` (`SET_PAGES`, `SET_ROWS`); `adapter.js` swaps in the pages for Libre, WHOOP,
  Drive, reminders and sport names. Dose numbers are typed into a draft and only `saveDose` writes them, after the check page. A jump of more
  than 20% (or 20 mg/dL of target) needs an extra tick. Past changes come from the settings events.
- Downloads, confirm dialogs and dictation go through artifact capabilities, since the frame blocks
  the browser versions. There is no service worker.

## Build and publish

```
python3 artifact/build.py   # ../index.html + libre-feed.js + glucose.js + adapter.js -> artifact/index.html
```

Then publish `artifact/index.html` to the CarbLens artifact. Dose maths, UI and prompts live in
`../index.html`; only artifact-specific behaviour lives in `adapter.js`.
