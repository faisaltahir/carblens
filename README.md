# CarbLens

Carb counting and bolus dose helper for insulin management. A single-page PWA:
`index.html` is the whole app, `sw.js` is the offline service worker. No build step.

## Dose maths

All dose logic lives in the `<script id="dose-math">` block near the top of the
script section in `index.html` (exposed as `DoseMath`). It is pure: no DOM or
storage access.

- Food dose = carbs ÷ ICR. Correction = (glucose − target) ÷ ISF (negative below target).
- The exact food + correction is added first and rounded **once** to your pen step (1u or 0.5u).
- Never negative; capped at your max bolus (the breakdown shows how much was cut).
- Carb estimates above 300 g are capped and flagged.
- Glucose is mg/dL. Values under 20 (looks like mmol/L) or above 600 are ignored with a warning.
- Split doses: correction plus 60% of the food insulin now, the rest 60 to 180 min
  later depending on the meal's fat and protein (`splitDelay`), or at a time you pick. The two parts always add up to the total.

## Tests

```
npm test
```

Runs `tests/*.test.js` with Node's built-in test runner (Node 20+, no
dependencies). The dose tests load the `dose-math` block straight out of
`index.html`, so they test exactly what ships. GitHub Actions runs them on every push.

When you change `index.html`, bump `CACHE_VERSION` in `sw.js` so installed copies update.

## Libre readings

`libre/` holds a Google Apps Script that copies FreeStyle Libre readings into Google Drive for
the Claude artifact version. Setup is in [libre/README.md](libre/README.md).

Not medical advice. Check any ratio or dosing change with your diabetes team.
