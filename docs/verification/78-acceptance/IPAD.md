# iPad acceptance: OTA and TestFlight update checks (#78)

Checklist for the iPad update checks in [#78](https://github.com/favorchurch/favor-printer/issues/78). The rules these checks
exercise are in [UPDATES.md](../../UPDATES.md#release-metadata-contract-ipad). The release steps are in
[IPAD-INSTALL.md](../../IPAD-INSTALL.md#maintainer-runbook-ship-a-build-or-add-an-ipad).

Run the checks in order. Fill in the blank fields as you go. Do not fill in a result you did not observe. If a precondition is not
true when you reach a check, mark that check NOT RUN.

## Read first

- **Checks 3, 6 and 8 change `update.json` on production** (`rsvp.favor.church`). The Internal and TestFlight builds read that
  file. Run these checks only with the release owner's approval, and restore the record to the state the release owner approves
  when each check ends.
- **Check 9 never changes production.** It needs a malformed or unavailable metadata response. Mark it NOT RUN unless a safe,
  non-production way to serve that response exists. Offline unit tests in `ios/FavorPrinterTests/UpdateCheckTests.swift` cover
  those cases. They do not count as physical acceptance.
- The app checks for updates when it returns to the foreground, at most every 15 minutes. After a failed check, the next check can
  wait up to 6 hours. To see a change, background the app, wait at least 15 minutes, then reopen it. If a check fails, note the time
  and do not record a "no card" result until a later check has run.
- A "no card" result counts only with the positive control in check 3: device B shows the card when a newer build is released.

## Devices

- **Device A:** an OTA iPad held on an older build. Used in checks 1 and 8.
- **Device B:** an OTA iPad on the current build. Used in checks 2 to 5 and 8. It updates in check 3.
- **Device C:** a TestFlight iPad on an older build. Used in checks 1, 6 and 7.

Each device must run a build that reads schema 2 (0.3.4 build 5 or later) before checks 2 to 8 count. If a device is older, stop
and install the migration build first (UPDATES.md, migrating from schemaVersion 1). Check 10 uses a device still on an older
build, kept for that check.

## Result block (one per device)

- Tester: ______________________  Date and time: ______________________
- Device: [ ] A  [ ] B  [ ] C. iPad model and iPadOS version: ______________________
- Install channel: [ ] OTA (fixed install link)  [ ] TestFlight
- Build configuration: [ ] Internal  [ ] TestFlight  [ ] Release
- Build on this device before the checks: version __________ build __________ (Version row)
- Build offered by update.json for this device's channel: version __________ build __________
- Zebra ZD421 attached by USB-C: [ ] yes  [ ] no

## Checks

### 1. Starting state (devices A, B and C)

Steps:

1. Open Favor Printer. Read the **Version** row.
2. Check that the status screen shows the device as enrolled and **Printer attached**. Write the status text you see: __________.
3. In Settings > Favor Printer > Drivers, check that the driver is on.

Expected: enrolled, **Printer attached**, and the driver on. Record whether an **Update available** card shows, and what it says.

Evidence: a screenshot of the status screen, and a screenshot of the Drivers screen.

Result: [ ] pass  [ ] fail  [ ] not run
Card showing before the checks: [ ] none  [ ] yes: version __________ build __________
Observed: ______________________________________________

### 2. No card when the build is current (device B)

Precondition: device B's installed build is the OTA build the release owner lists as current.

Steps:

1. Background Favor Printer, wait 15 minutes, and reopen it.

Expected: no **Update available** card. Check 3 is the positive control for this result.

Evidence: a screenshot of the status screen.

Result: [ ] pass  [ ] fail  [ ] not run
Observed: ______________________________________________

### 3. OTA: newer build offered and installed (device B)

Precondition: the release owner has set `channels.ota` to a higher build with `released: true`. Record that build: __________.

Steps:

1. Background Favor Printer, wait 15 minutes, and reopen it.
2. Read the **Update available** card. Check its version and build against update.json.
3. Tap **Open install page**. Safari opens the fixed install link, and iOS asks to install over the current app. Confirm.
4. After the install finishes, open Favor Printer and read the Version row.

Expected: the card shows the OTA build from update.json and the **Open install page** button. Nothing opens until the tap. After the
install, the Version row equals the build recorded in the precondition.

Evidence: a screenshot of the card, and a screenshot of the Version row after the install.

Result: [ ] pass  [ ] fail  [ ] not run
Version before __________ after __________
Observed: ______________________________________________

### 4. OTA: enrollment and driver kept after the update (device B)

Steps:

1. Open Favor Printer after check 3.
2. Check that the status screen shows the device as enrolled. Write the status text you see: __________. Do not enter a new code.
3. In Settings > Favor Printer > Drivers, check that the driver is on.
4. Check that **Printer attached** shows.

Expected: enrolled without a new code, the driver on, and the Zebra attached.

Evidence: a screenshot of the status screen, and a screenshot of the Drivers screen.

Result: [ ] pass  [ ] fail  [ ] not run
Observed: ______________________________________________

### 5. OTA: physical print after the update (device B)

Steps:

1. Print one synthetic label. A maintainer provides the job.
2. Wait until the printer is idle.

Expected: the label prints once. The status screen shows the text: __________ (write the text you see).

Evidence: a photo of the label, and a screenshot of the status screen.

Result: [ ] pass  [ ] fail  [ ] not run
Labels counted: ______
Observed: ______________________________________________

### 6. TestFlight: the correct update action (device C)

Precondition: the release owner has set `channels.testflight` to a higher build with `released: true`, after that build is in
the internal group. Record that build: __________.

Steps:

1. Background Favor Printer, wait 15 minutes, and reopen it.
2. Read the **Update available** card. Its action must be **Update in TestFlight**.
3. Tap **Update in TestFlight**. TestFlight opens. Tap **Update**.
4. Open Favor Printer and read the Version row.

Expected: the card offers **Update in TestFlight**, not **Open install page**. TestFlight opens. After the update, the Version row
equals the build recorded in the precondition.

Evidence: a screenshot of the card, and a screenshot of the Version row after the update.

Result: [ ] pass  [ ] fail  [ ] not run
Version before __________ after __________
Observed: ______________________________________________

### 7. TestFlight: enrollment, driver, Zebra and print kept (device C)

Steps:

1. Repeat checks 4 and 5 on device C.

Expected: enrolled, the driver on, the Zebra attached, and one synthetic label printed.

Evidence: screenshots of the status and Drivers screens, and a photo of the label.

Result: [ ] pass  [ ] fail  [ ] not run
Labels counted: ______
Observed: ______________________________________________

### 8. Channel isolation and revocation (devices A and B)

Precondition: the release owner has set `channels.testflight` to a higher build with `released: true`, and `channels.ota` to
`released: false`.

Steps:

1. On device A (older OTA build), background Favor Printer, wait 15 minutes, and reopen it.
2. On device B (updated in check 3), background Favor Printer, wait 15 minutes, and reopen it.
3. Restore `channels.ota` and `channels.testflight` to the state the release owner approves.

Expected: step 1 shows no card. Only the OTA entry applies to an OTA iPad, and it is `released: false`. Step 2 shows no card, and
the Version row still shows the build from check 3. The installed build stays, and no card asks for an older build.

Evidence: screenshots of the status screen for steps 1 and 2.

Result: [ ] pass  [ ] fail  [ ] not run
Record restored to the approved state: [ ] yes
Observed: ______________________________________________

### 9. Malformed and unavailable metadata (device B or C)

Precondition: a safe, non-production way exists to serve a malformed document or an unavailable endpoint to this device. If it does
not, mark this check NOT RUN and give the reason.

Steps:

1. Record what was served and when: __________.
2. Background Favor Printer, wait 15 minutes, and reopen it.
3. Check the status screen for an **Update available** card.
4. Print one synthetic label.

Expected: no **Update available** card. A failed metadata check does not block printing. The label prints.

Evidence: what was served and when; a screenshot of the status screen; a photo of the label. For NOT RUN, the reason.

Result: [ ] pass  [ ] fail  [ ] not run
Reason if not run: ______________________________________________
Observed: ______________________________________________

### 10. Schema 1 build after schema 2 is published (device on an older build)

Precondition: the schema 2 document is published (UPDATES.md, migration step 3). The device runs a build older than 0.3.4 build 5,
which reads only schema 1.

Steps:

1. Background Favor Printer, wait 15 minutes, and reopen it.
2. Check the status screen for an **Update available** card.
3. Print one synthetic label.

Expected: no **Update available** card. The app still opens, and printing works.

Evidence: a screenshot of the status screen, and a photo of the label.

Result: [ ] pass  [ ] fail  [ ] not run
Observed: ______________________________________________

## Stop rules

- If a card offers a build the release owner did not approve, stop. The release owner sets that channel to `released: false`.
- If enrollment is lost, stop. Do not enroll again without a one-time code from an RSVP printing admin. Tell the release owner.
- If the Zebra stops printing after an update, stop and report it. Do not keep retrying.

## Report

Post one comment on #78 for each device with its model, iPadOS version, install channel, the build before and after, and the result
for each check. Attach the screenshots and photos. Leave out label content, names and any other personal data.
