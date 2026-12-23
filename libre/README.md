# Libre readings in CarbLens

Libre app → LibreLinkUp → a script in your Google account → a file in your Drive → CarbLens.
A new reading arrives about every 5 minutes.

## Set up (about 10 minutes, easiest on a computer)

1. **Share your sensor with yourself.** In the Libre app open the menu, **Connected Apps**, then
   **LibreLinkUp**, and add a connection with an email of yours. An email you don't use for the Libre
   app avoids mix-ups. Install LibreLinkUp, sign up with that email, accept the invitation and check
   that your reading shows.
2. **Create the script.** Go to https://script.google.com, **New project**, delete what is there, paste all
   of [Code.gs](Code.gs) and save. Use the Google account whose Drive CarbLens uses.
3. **Add your LibreLinkUp sign-in.** Gear icon (**Project Settings**) > **Script properties**. Add
   `LIBRE_EMAIL` and `LIBRE_PASSWORD`. Don't share the project: anyone who can edit it can read these.
4. **Start it.** Back in the editor choose `setup` and press **Run**. Google warns that the app is not
   verified, because it is your own script: **Advanced** > **Go to project** > **Allow**. It asks for Drive (to save the
   file), external services (LibreLinkUp) and running when you are away (the timer). Google's Drive
   permission covers all your files; the script only uses its own file and looks up the CarbLens folder.
5. **Compare.** The log shows your latest reading. Check it matches the Libre app, then open CarbLens.

## Good to know

- Once a day the script adds your readings to `CarbLens glucose YYYY-MM.json`, next to the feed file. CarbLens uses it
  to fill any days you didn't open the app.
- To stop, run `stop`, or delete the project. Removing the connection in the Libre app also cuts it off.
- If the account follows several people, add `LIBRE_NAME` with your full name as LibreLinkUp shows it.
- If the sign-in or terms need you, the script stops and CarbLens says why. Fix it, then run `setup` again.
- LibreLinkUp has no official public API. Abbott can change it without notice, and then readings stop and
  CarbLens asks you to type them. Keep the Libre app's own alarms on. CarbLens is not an alarm.
