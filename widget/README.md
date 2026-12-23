# CarbLens Now, the Android Home screen widget

Runs in the Claude app on Android: https://claude.ai/artifact/L8s63rBc1UhKjm58zGTFqm

It reads the Libre feed, the WHOOP feed and the last day's meal files from Google Drive (read only) and shows the latest
reading, its age, and the Now chart: glucose, meals, doses, insulin still working, sleep and sport.

- The age ticks on the phone, so it is right even when a load is late. Over 10 minutes the reading fades, its trend arrow
  goes and the age turns yellow. Over 30 minutes it says "Old reading". Time with no reading is shaded in the chart.
- The insulin area is left out if any meal file of the last day could not be read, and it never shows a number of units:
  a dose logged since the last load would be missing from it.
- Not shown, because they reach Drive only in the daily snapshot: low treatments, sport carbs and sport logged by hand.
- There is no Log button. The Claude app doesn't let a widget open claude.ai pages, and CarbLens is one.
- `dosesOf` and `left` repeat `dosesOf` and `activeFraction` in `index.html`. Change them together.

To change it, use the android-widget-builder skill, which checks the files and publishes a new version of the same artifact.
