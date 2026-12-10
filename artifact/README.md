# CarbLens as a Claude artifact

`artifact/index.html` is the same app as `../index.html`, built to run inside Claude:

- **Meal analysis** uses Claude Sonnet through the artifact's `sample` capability, billed to the
  viewer's Claude plan. No API key. The old `callGemini(parts)` signature is kept, so prompts are unchanged.
- **Storage** is the artifact database (owner-only rules on `meals/`, `photos/`, `config/`), mirrored
  to localStorage for a fast start. A new phone loads the same history.
- **Google Drive** is written through the viewer's Google Drive connector into
  `CarbLens/CarbLens Live`: one JSON file per meal (replaced when the meal changes, old copy to the
  bin), one JPEG per photo, a daily `snapshot YYYY-MM-DD.json` and a `CarbLens meal log` Google Sheet.
  Failed writes stay queued and retry.
- Downloads, confirm dialogs and dictation go through artifact capabilities, since the frame blocks
  the browser versions. There is no service worker.

## Build and publish

```
python3 artifact/build.py   # ../index.html + adapter.js -> artifact/index.html
```

Then publish `artifact/index.html` to the CarbLens artifact. Dose maths, UI and prompts live in
`../index.html`; only artifact-specific behaviour lives in `adapter.js`.
