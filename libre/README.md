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

## Add WHOOP (optional, about 5 minutes)

WHOOP's official API is free with a membership. It gives each workout's times, strain, average and highest heart rate and
minutes in each zone, plus daily recovery, sleep, strain, and your height, weight and maximum heart rate. The script
does not read your WHOOP name or email. It has no minute-by-minute heart rate: for that, add a screenshot of the
workout in CarbLens.

1. Paste the current [Code.gs](Code.gs) over the old one and save. Your Libre setup stays as it is.
2. Choose `connectWhoop` and press **Run**. It stops with a message that holds your **redirect URL**. Copy it.
3. Sign in at https://developer-dashboard.whoop.com with your WHOOP account and create an app. It asks for:
   - **Redirect URL**: the one you copied, exactly.
   - **Contact**: your email.
   - **Privacy policy URL**: any page of yours, such as https://github.com/faisaltahir/carblens. Only you use this app.
   - **Scopes**: tick all six. There is no box for `offline`, which lets the sync keep running; the script asks for it itself.
4. In the script's **Project Settings** > **Script properties** add `WHOOP_CLIENT_ID` and `WHOOP_CLIENT_SECRET`. Don't share either.
5. Run `connectWhoop` again, open the link it logs and allow access. The page should say WHOOP is connected.

New workouts then reach CarbLens within about 15 minutes of WHOOP scoring them. To stop, run `stopWhoop`.

## Good to know

- Once a day the script adds your readings to `CarbLens glucose YYYY-MM.json`, next to the feed file. CarbLens uses it
  to fill any days you didn't open the app.
- To stop, run `stop`, or delete the project. Removing the connection in the Libre app also cuts it off.
- If the account follows several people, add `LIBRE_NAME` with your full name as LibreLinkUp shows it.
- If the sign-in or terms need you, the script stops and CarbLens says why. Fix it, then run `setup` again.
- LibreLinkUp has no official public API. Abbott can change it without notice, and then readings stop and
  CarbLens asks you to type them. Keep the Libre app's own alarms on. CarbLens is not an alarm.
