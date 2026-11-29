# Physical Zebra acceptance (#119)

Checklist for the physical checks in [#119](https://github.com/favorchurch/favor-printer/issues/119). The no-printer scenario
results are in [116-mac-host EVIDENCE](../116-mac-host/EVIDENCE.md). This checklist covers only the physical checks listed in #119.

Run the checks in order. Fill in the blank fields as you go. Do not fill in a result you did not observe. If a precondition is
not true when you reach a check, mark that check NOT RUN. Do not mark it pass.

## Before you start

Stop and ask the release owner if any item is not true.

- [ ] A Mac with a Zebra ZD421 connected by USB. Paper loaded, printer on.
- [ ] Favor Printer is a **signed non-production test build**. Do not publish a release for this test.
- [ ] A maintainer sets up how higher test builds are offered to this Mac: a non-production feed, not the production release
      feed. Record the feed in the result block.
- [ ] The Mac is enrolled on a **non-production** relay enrollment. A maintainer gives the enrollment code.
- [ ] The label is the **synthetic** test label a maintainer provides. No private label data.
- [ ] Do not delete, move or edit any spool folder. Do not touch the production spool.

A maintainer stages two higher test builds in turn:

- **Build A** before check 1. The tray then shows `Update ready: vA`.
- **Build B** before check 3, higher than A. Check 1 installs A, so the tray shows `Update ready` again only after B is staged.

Checks 3 to 6 use build B. Check 6 installs it.

## Result block

- Tester: ______________________
- Date and time: ______________________
- Host (hostname or serial): ______________________
- Mac model and macOS version: ______________________
- Build A: version __________ SHA256 ____________________________
- Build B: version __________ SHA256 ____________________________
- Feed used to offer the test builds: ______________________
- Printer: Zebra ZD421, serial ______________________
- Enrollment: non-production, confirmed by ______________________

## Checks

### 1. Label prints completely before the update installs

Precondition: build A is staged. The tray shows `Update ready: vA`. The queue is empty.

Steps:

1. Start one synthetic label job.
2. When the label starts to print, choose **Quit Favor Printer** from the tray.
3. Wait until the label is out of the printer and the app has closed. Write the time the paper finished: __________.
4. Reopen Favor Printer and read the version.

Expected: the whole label is on paper before the app closes. The app log shows the install after the paper finished. After
reopening, the version is build A.

Evidence:

- A photo of the paper label showing the complete label (required).
- A screenshot of the print queue showing the job. Record it apart from the paper. A completed queue entry does not show that the
  label printed.
- The app log lines for this quit and install, with their times (the maintainer gives the log location).

Result: [ ] pass  [ ] fail  [ ] not run
Paper finished at __________. App quit at __________ (from log). Install at __________ (from log).
Observed: ______________________________________________

### 2. One label, no duplicate after a relay restart

Precondition: build A is installed. No update is ready. The queue is empty.

Steps:

1. Start one synthetic label job.
2. While the printer is feeding the label, quit Favor Printer and reopen it. Record the job state at quit:
   [ ] printing  [ ] queued only. A pass needs **printing**.
3. Wait until the queue is empty and the printer is idle.
4. Count the labels.

Expected: exactly one label printed, with no second copy after the restart. The job state at quit is **printing**.

Evidence: a photo of the paper, the labels counted, a screenshot of the print queue, and the app log lines for the restart.

Result: [ ] pass  [ ] fail  [ ] not run
Labels counted: ______  Job state at quit: [ ] printing  [ ] queued only
Observed: ______________________________________________

### 3. Paper out during a job: the update does not install

Precondition: build B is staged. The tray shows `Update ready: vB`. The queue is empty.

Steps:

1. Start one synthetic label job. Let the printer run out of paper before the label finishes (remove the roll).
2. Quit Favor Printer from the tray.
3. Wait for the app to close. Reopen it. Read the version and the tray.
4. Reload paper. Let the queue finish before the next check.

Expected: the update does not install on this quit. The version is still build A. The tray still shows `Update ready: vB`. The
app log for this quit shows the quit without an install, and reconciliation **pending**.

Evidence: a photo of the printer with paper out; the version before and after; a screenshot of the tray after reopening; the app
log lines for this quit; the queue state, recorded apart from the paper.

Result: [ ] pass  [ ] fail  [ ] not run
Log shows reconciliation pending: [ ] yes  [ ] no
Observed: ______________________________________________

### 4. Print head open during a job: the update does not install

Precondition: build B is still staged, as in check 3.

Steps:

1. Start one synthetic label job. Open the print head before the label finishes.
2. Quit Favor Printer from the tray.
3. Wait for the app to close. Reopen it. Read the version and the tray.
4. Close the print head. Let the queue finish before the next check.

Expected and evidence: the same as check 3.

Result: [ ] pass  [ ] fail  [ ] not run
Log shows reconciliation pending: [ ] yes  [ ] no
Observed: ______________________________________________

### 5. Power off during a job: the update does not install

Precondition: build B is still staged.

Steps:

1. Start one synthetic label job. Switch the printer off at its power switch before the label finishes.
2. Quit Favor Printer from the tray.
3. Switch the printer on. Reopen Favor Printer. Read the version and the tray.
4. Let the queue finish before the next check.

Expected and evidence: the same as check 3.

Result: [ ] pass  [ ] fail  [ ] not run
Log shows reconciliation pending: [ ] yes  [ ] no
Observed: ______________________________________________

### 6. Clean quit after the queue drains: the update installs exactly once

Precondition: the queue is empty. Build B is staged. The tray shows `Update ready: vB`.

Steps:

1. Choose **Quit Favor Printer** from the tray.
2. Wait for the app to close. Reopen Favor Printer and read the version.
3. Quit from the tray again. Reopen Favor Printer and read the version.

Expected: the update installs on the first quit, and after reopening the version is build B. The app log shows exactly one install
entry for build B across both quits. The second quit installs nothing, and the version stays at build B.

Evidence: the version after each step; the install entries counted in the app log.

Result: [ ] pass  [ ] fail  [ ] not run
Version after first quit __________. Version after second quit __________. Install entries in log: __________
Observed: ______________________________________________

## Stop rules

- If a label that is not synthetic prints, stop and tell the release owner.
- If the tray does not show `Update ready` when a check needs it, mark that check NOT RUN. Do not pass it.
- If the printer jams, clear the jam before you do anything else. Do not restart a check in the middle of a run.
- Do not publish a release, change the enrollment, or touch the spool.

## Report

Post one comment on #119 with the build A and B versions and SHA256 values, the host, the observed result for each check, and the
paper photo for check 1. Attach the photos to the comment.
