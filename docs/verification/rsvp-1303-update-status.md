# Acceptance: update status on the heartbeat (rsvp #1303, client half)

Hardware and TestFlight checks for the update status a host reports to the cloud. The cloud contract is in rsvp
`docs/printing/favor-printer.md` ("Heartbeat update status"), pinned here by `vendor/relay/MANIFEST.json`
(rsvp commit `fd509a0b1712de8e854521c51f4345ed564bd5e9`). Offline tests cover the Mac logic
(`app/src/main/services/updates.test.ts`, `app/src/main/shell/privacy.test.ts`). They are not acceptance. Fill in a result
only for a step you observed. Mark a step NOT RUN when its precondition is not true.

Run these against **preview** (`rsvp-preview.favor.church`) and a non-production Mac and iPad. Do not run them against
production.

## What a host reports

One optional `updateStatus` object on the heartbeat. It is the full current picture each time, and a beat without it
changes nothing on the cloud.

| Member | Mac | iPad |
| --- | --- | --- |
| `channel` | `stable` or `preview`, the channel the last check ran on | per the iPad build |
| `mechanism` | `ota` | `ota` or `testflight`, by how the iPad was installed |
| `checkedAt` | ISO time of the last finished check | per the iPad build |
| `outcome` | `up_to_date`, `update_available` or `failed` | same |
| `availableVersion` | the version found, only with `update_available` and only when it is a plain version | same |
| `error` | always exactly `Update check failed`, only with `failed` | a fixed label, never the failure's own text |

No `updateStatus` is sent before the first check has finished. A downloaded Mac update keeps reporting
`update_available` with its version until it installs, whatever a later check says.

## Where to look

At the pinned cloud commit the stored report is in `print_relays.update_status` (jsonb) for the host's relay row. Admin
Printing (`/admin/printing`, Laptops) derives **Up to date** or **Update available (vX)** from the installed version and
shows **Channel** and **Update failure** as **Not reported**. It does not read `update_status` yet. Until a cloud change does,
confirm each step below in the stored column (read-only, on preview). When Admin Printing reads it, **Channel** should show
the reported channel and **Update failure** should show `Update check failed` after a failed check and nothing after a
success.

The relay heartbeats every 15 seconds. Wait at least 30 seconds after an event before reading the row.

## Known gap: Mac heartbeat path

The Mac app builds the report (`createUpdateController(...).heartbeatIdentity()` in
`app/src/main/services/updates.ts`). The relay runs as a child process, and the vendored embedded entry
(`vendor/relay/embedded.ts`, `embeddedProtocol.ts`, `index.ts` at `fd509a0b`) builds its heartbeat identity from
`appVersion`, `osVersion` and `printerAttached` only. It has no start option or message that carries an update status from the
app. So at this pin the Mac report reaches the cloud only after rsvp's embedded relay accepts it and the app passes it.
**Mac checks M2 to M6 cannot pass before that.** Record them NOT RUN until a vendored relay with that path is in the build,
and say which rsvp commit it came from.

## Mac checks

Preconditions: a signed (or dev-signed) test build enrolled against preview, **Stable** channel, a release feed with a newer
version available for M3 and M4, and a way to block `github.com` for M5 (a firewall rule, not an edit to the app).

- **M1. Heartbeat still works.** Start the app. Admin Printing shows the Mac fresh. This holds with or without the status.
  Result: ____________
- **M2. Up to date.** On a build equal to the latest release, open the status window and read **Last checked**. After 30 seconds
  `update_status` shows `channel: stable`, `mechanism: ota`, `outcome: up_to_date`, a `checkedAt` within a few minutes of now and
  no `error` and no `availableVersion`. Result: ____________
- **M3. Update available.** Publish a newer prerelease or stable release per [RELEASING.md](../RELEASING.md), choose
  **Check for updates** in the tray. The status window shows the update line. `update_status` shows `outcome: update_available` and
  `availableVersion` equal to the new version. Result: ____________
- **M4. Downloaded update stays.** Let the download finish (**Update ready**). Choose **Check for updates** again. `update_status`
  still shows `update_available` with the same `availableVersion`. Result: ____________
- **M5. Failed check.** Block `github.com`, then choose **Check for updates**. The tray shows `Update check failed. Try again`.
  `update_status` shows `outcome: failed`, `error: "Update check failed"` and no `availableVersion`. The value contains no URL,
  no file path and no query string. Unblock, choose **Check for updates**, and after 30 seconds the row shows `up_to_date` or
  `update_available` with no `error`. Printing is not affected throughout. Result: ____________
- **M6. Channel switch.** In the tray, **Update channel**, choose **Preview**. After the check answers and 30 seconds,
  `update_status.channel` is `preview`. Switch back to **Stable**, and it returns to `stable` after the next answered check.
  Result: ____________
- **M7. Old client unaffected.** A Mac still on a build before this change keeps its stored `update_status` and its heartbeat
  keeps answering. Mark NOT RUN if no such Mac is available. Result: ____________

## iPad checks

These apply to an iPad build that sends `updateStatus` (the iPad half of #1303). Use the devices and rules in
[78-acceptance/IPAD.md](78-acceptance/IPAD.md): the app checks when it returns to the foreground, at most every 15 minutes, and a
no-card result counts only with the positive control.

- **I1. OTA, up to date.** Device on the current OTA build, app foregrounded after 15 minutes in the background. After 30
  seconds `update_status` shows `mechanism: ota`, `outcome: up_to_date`. Result: ____________
- **I2. OTA, update available.** With a newer OTA build released (release owner's approval, as in the #78 checklist), the
  **Update available** card shows on the iPad and `update_status` shows `outcome: update_available` with the same version the
  card shows. Result: ____________
- **I3. TestFlight.** Device C: `update_status.mechanism` is `testflight`, and `outcome` and `availableVersion` agree with
  the card (or its absence) on the iPad. Result: ____________
- **I4. Failed check.** With the metadata response unreachable from the iPad only, a failed check reports `outcome: failed`
  and a fixed `error` label with no URL or path. Mark NOT RUN unless the metadata can be made unreachable without touching
  production. Result: ____________
- **I5. Channel.** `update_status.channel` is a valid value (`stable` or `preview`) matching the build's channel.
  Result: ____________

## Result block

- Tester: ______________________  Date and time: ______________________
- Cloud: preview, rsvp commit ______________________  Relay vendored from: ______________________
- Mac build: version __________  Host: ______________________
- iPad build: version __________ build __________  Device: ______________________
