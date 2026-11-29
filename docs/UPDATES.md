# Updates

How Favor Printer finds and installs updates on the Mac and the iPad, what operators see, how a maintainer controls
rollout, and the exact release-metadata contract the iPad reads. For cutting a release see [RELEASING.md](RELEASING.md).
For installing the iPad app see [IPAD-INSTALL.md](IPAD-INSTALL.md).

## Operator instructions

### Mac

- **Version and channel.** Open the status window. The subtitle reads `Version x.y.z (Stable)` or `(Preview)`.
  The tray menu shows `Favor Printer x.y.z` and an **Update channel** submenu.
- **Update status.** The status window shows one update line and, once a check has reached the update feed, a
  `Last checked` line. The tray menu shows the same state.
  - `Update available: vX` means a newer release was found and is downloading.
  - `Update ready: vX. It installs when you quit.` means the download finished. Quit Favor Printer from the tray
    (**Quit Favor Printer**) and the update installs, then open the app again.
  - `Update check failed.` (tray: `Update check failed. Try again`) means the feed could not be read. Printing is
    not affected. Choose **Check for updates** in the tray to retry.
- **What quitting does.** Quitting is the only thing that installs a downloaded update. The app never restarts on its
  own while labels may be printing. Quit between services, not during check-in.

### iPad

The iPad app checks for updates itself. When a newer build is released for the way this iPad was installed, the status
screen shows an **Update available** card with the latest version and build, and one button. The app never opens the
button's target on its own. It opens only when you tap.

| Installed through                                                | Button                   | What happens                                                                      |
| ---------------------------------------------------------------- | ------------------------ | --------------------------------------------------------------------------------- |
| OTA (**Install on iPad** on <https://rsvp.favor.church/printer>) | **Open install page**    | Opens the OTA install link. iOS asks to install over the current app.             |
| TestFlight                                                       | **Update in TestFlight** | Opens TestFlight, which owns updates for TestFlight builds. Tap **Update** there. |

The status screen's **Version** row shows the installed version and build.

**TestFlight builds expire 90 days after upload.** An expired build stops launching. If the card does not appear and the
app is close to 90 days old, open TestFlight and check for a newer build, or ask a maintainer to upload one. The OTA
build does not expire this way. Its development profile expires **2027-10-15** (see
[IPAD-INSTALL.md](IPAD-INSTALL.md#4-profile-expiry-and-renewal)).

No card is shown when the app is up to date, when it is a development build, or when the update check cannot be trusted
(see [How the iPad decides](#how-the-ipad-decides)). A missing card is never an error. Printing is not affected.

## Rollout and revocation

- **Mac.** The update feed is the releases on `favorchurch/favor-printer`. Drafts are never announced. A published
  release is offered only after the release owner approved publishing (see
  [Publishing the draft](RELEASING.md#publishing-the-draft)). What a Mac is offered depends on its update channel:
  - **Stable** is offered published stable releases only. Prereleases are excluded.
  - **Preview** is offered the newest published release above its own version, stable or `-beta.N` prerelease.
    Other prerelease names (`-alpha`, `-rc`) and non-version tags are skipped.
- **iPad.** Only a metadata entry for the iPad's own install channel, with `"released": true`, can show a prompt. The app
  announces an update only for a build that is already published and installable. Set that channel's `released` to
  `false` to stop prompts.
- **iPad internal build.** The iPad internal build is the asset of the prerelease tagged `ipad-latest`, a fixed tag whose
  asset is replaced for each build. That tag is not a version tag, so no Mac on either channel is offered it.
- **Revocation stops prompts. It never downgrades.** Pulling a release (Mac: unpublish or supersede it; iPad: set that
  channel's `"released"` to `false`) means no device is told to update to it. Devices that already installed it keep
  running it. To move them off a bad build, ship a **higher** version and build number (Mac: see [Rollback](RELEASING.md#rollback);
  iPad: see [iPad update metadata](RELEASING.md#ipad-update-metadata)).

## Release metadata contract (iPad)

The iPad reads one JSON document over HTTPS from `UPDATE_METADATA_URL`, which is
`https://rsvp.favor.church/downloads/ipad/update.json` for the Internal, TestFlight and Release configurations
(`ios/Config/*.xcconfig`). The Debug configuration reads the same path on `rsvp-preview.favor.church`. If the URL is
absent, not HTTPS, carries credentials, or is not the production host in a Release build, the check stays off.

The current format is `schemaVersion` 2. It holds one entry per install channel, so OTA and TestFlight builds are
announced independently. The older single-channel layout, `schemaVersion` 1, is described under
[Migrating from schemaVersion 1](#migrating-from-schemaversion-1).

```json
{
  "schemaVersion": 2,
  "bundleId": "church.favor.printer.ios",
  "channels": {
    "ota": {
      "version": "0.3.4",
      "build": "5",
      "released": true,
      "installURL": "itms-services://?action=download-manifest&url=https://rsvp.favor.church/downloads/ipad/manifest.plist"
    },
    "testflight": {
      "version": "0.3.4",
      "build": "612",
      "released": false
    }
  }
}
```

The TestFlight `build` in this example is illustrative. Use the build number App Store Connect shows for the uploaded
TestFlight build.

| Field                         | Type              | Rule                                                                                                                                       |
| ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `schemaVersion`               | integer           | `2` for this layout. `1` is the older layout under [Migrating from schemaVersion 1](#migrating-from-schemaversion-1). Any other value fails closed (no prompt).                                                                                     |
| `bundleId`                    | string            | Must equal the app's bundle ID, `church.favor.printer.ios`. A different value means no prompt on either channel.                         |
| `channels`                    | object            | Must be an object with entries keyed by channel: `ota` and `testflight`. A missing or non-object value means no prompt.                 |
| `channels.<channel>.version`  | string            | Display text, 1 to 32 characters of ASCII letters, digits, `.`, `-`, `+`.                                                                |
| `channels.<channel>.build`    | string or integer | Digits only, at most 9. Compared as a number, so `10` is newer than `9`. `1.2` or `-3` is unreadable and means no prompt.                |
| `channels.<channel>.released` | boolean           | `true` only once that channel's artifact is published and installable. `false` means no prompt.                                          |
| `channels.<channel>.revoked` | boolean | Optional, `schemaVersion` 2 only. Absent means `false`. `true` means no prompt on that channel, even when `released` is `true`. A non-boolean value fails the check, so no prompt. |
| `channels.<channel>.installURL` | string          | `ota` only. Required in the `ota` entry. Leave it out of the `testflight` entry.                                                        |

The iPad reads only the entry for its own install channel. So publishing a `testflight`
entry does not change what an OTA iPad sees, and the reverse. Keep both entries valid anyway, so one channel's mistake cannot block the other.

`channels.ota.installURL` must be `itms-services://?action=download-manifest&url=<manifest>` and nothing else: no host,
path (a lone `/` is allowed), port, credentials or fragment, and exactly two query items, one `action` and one `url`. The
manifest URL must be HTTPS on the same host as the metadata file, with no credentials, port, query or fragment, and its
path must be exactly `/downloads/ipad/manifest.plist`. Anything else means no prompt.

The document must be at most 64 KiB and the response status must be 200.

### How the iPad decides

The app prompts only when every check passes, in this order: the install is OTA or TestFlight, the installed build number
is readable, the response is 200 and small enough, the body decodes, `schemaVersion` is `1` or `2`, `bundleId` matches,
the metadata is for this install's channel with `released` set to `true` and, on `schemaVersion` 2, `revoked` not `true`, its `build` is **greater than** the installed
build, and for OTA the `installURL` is valid. For `schemaVersion` 1 the single `channel` must match the install's channel. A `schemaVersion` 1 document has no `revoked` field, so a `revoked` key there is ignored.
Any failure means no prompt.

Each of these means no prompt:

- `schemaVersion` is not `1` or `2`, for example `3`, `"2"`, or missing.
- `bundleId` is missing or different.
- `channels` is missing, is not an object, or has no entry for this install's channel.
- The entry's `released` is `false`, missing, or not `true`.
- The entry's `build` is missing, unreadable, longer than 9 digits, or not greater than the installed build. A build equal
  to or older than the installed one never prompts, so a release never downgrades an iPad.
- The entry's `version` breaks the display-text rule.
- The OTA entry's `installURL` is missing or not canonical.
- On `schemaVersion` 2, the entry's `revoked` is `true`. A `revoked` that is not a boolean fails the check, so no prompt.

A network error, a non-200 status, a body over 64 KiB, a malformed body or an unknown schema is a failed check. It retries
later: after the app returns to the foreground at most every 15 minutes, every 6 hours while it stays open, and backing off
up to 6 hours after repeated failures.

The metadata never installs anything by itself, and a TestFlight build is never pointed at an OTA link.

### Revocation never downgrades

Set a channel's `released` to `false` to stop prompts for that channel. It works for every reader, including apps that do not know `revoked`. On `schemaVersion` 2, `revoked: true` also stops prompts for that channel, even when `released` is `true`, and RSVP writes `released: false` for a revoked entry anyway. A `schemaVersion` 1 document has no `revoked` field. Devices that already installed the build keep it.
To move them off a bad build, publish a higher `build` for that channel (see
[iPad update metadata](RELEASING.md#ipad-update-metadata)).

### Migrating from schemaVersion 1

Schema 1 is one object that describes one channel:

```json
{
  "schemaVersion": 1,
  "bundleId": "church.favor.printer.ios",
  "channel": "ota",
  "version": "0.2.0",
  "build": "4",
  "released": true,
  "installURL": "itms-services://?action=download-manifest&url=https://rsvp.favor.church/downloads/ipad/manifest.plist"
}
```

Schema 1 cannot describe both channels, so it cannot announce a TestFlight build without hiding the OTA one. Move to
schema 2 in this order:

1. Release a build that reads schema 2: `0.3.4` build `5` for OTA, and the TestFlight build from the same commit. The order
   is in [IPAD-INSTALL.md](IPAD-INSTALL.md#maintainer-runbook-ship-a-build-or-add-an-ipad).
2. Install that build on each iPad that should keep receiving prompts. A build that reads only schema 1 sees schema 2 as an
   unknown schema and shows no prompt, so those iPads need a manual install: the fixed install link for OTA iPads, or
   TestFlight for TestFlight iPads.
3. Publish the schema 2 document. Map each schema 1 field as shown below. Schema 1 has no state for the other channel, so
   write that channel's entry with `released` set to `false`. Set it to `true` only for a build that is published and
   installable on that channel. Setting `ota` `released` to `false` stops every OTA prompt.

| Schema 1                       | Schema 2                                                |
| ------------------------------ | ------------------------------------------------------- |
| `schemaVersion`: `1`           | `schemaVersion`: `2`                                    |
| `bundleId`                     | `bundleId` (unchanged)                                 |
| `channel`                      | the key under `channels`: `ota` or `testflight`         |
| `version`, `build`, `released` | the same three fields inside `channels.<channel>`       |
| `installURL`                   | `channels.ota.installURL` (OTA only)                    |

Schema 1 has no `revoked` field. Schema 2 `revoked` is optional and starts absent, which means `false`.

### Changing the contract

Any change to the fields above needs a new `schemaVersion`. Old apps fail closed on a version they do not know, so
publish the new schema only after the app that reads it is installed on the iPads that need prompts. The decoder is
`ios/FavorPrinter/Update/UpdateCheck.swift`.

## What install on quit does

An update installs only when the app quits, and only after the relay has stopped on its own:

- **Relay stops cleanly, no label in flight, nothing queued.** The update installs as the app quits.
- **A label is being printed.** The app waits for that label to finish, then installs if nothing is left queued.
- **The relay does not stop in time and has to be ended.** It may have been cut off while reconciling its spool, so
  the app quits **without installing**. The downloaded update stays ready and installs on the next clean quit, so the
  `Update ready` line can still show after a restart. Queued labels are not lost and resume from the spool on the next
  start.
- **The relay stops cleanly but labels are still queued.** The app counts claimed labels with no recorded outcome
  (claimed, minus sent, failed and marked `to check`) from the relay's last status. If any remain, the app quits
  **without installing** and the update waits for the next clean quit.

**A Mac that never enrolled, or was revoked.** No relay runs on these Macs, so there is no relay status to read. The update
installs as the app quits when all of these hold: no relay child is running, the Mac has no pairing or its pairing was
revoked, and the relay's spool folder (`spool` inside the app's support folder) is absent or has no entries. Any entry
in that folder blocks the install: a job record, a send marker, a temp file, the relay's lock, or a file or folder the app
does not recognize. So does a spool folder that cannot be read. The app only reads the folder and never changes it, so a revoked Mac with entries still in it keeps its update until they
are resolved. An update also waits while this Mac is enrolling.
Reconciliation is not checked on these Macs, because no relay reports it. A job in flight or a pending entry still defers
the install. An enrolled Mac follows the rules above, unchanged.

This is fail closed: when the relay's stop wait times out and the relay has to be ended, or labels are still queued, the
update is never installed on that quit. It stays ready and installs on the next clean quit.

The relay now reports `reconciliation: pending | complete` from its durable spool. Start and restart begin pending. A successful explicit inventory with no spool residue other than the relay's own live lock after outstanding work, followed by a clean stop, is required before an update can install. Persisted entries from an earlier process, quarantined corrupt records, orphan send/temp files, unknown files or another relay's lock, failed spool reads, and missing or unknown signals all defer installation even when the current-run queued count is zero. A job-settled notification also rechecks this signal; it cannot bypass reconciliation. During shutdown only a successful lock release may confirm completion; an overlapping work cycle or failed release must leave it pending. Requesting shutdown invalidates the app's previous completion and requires a fresh full `stopped` status with reconciliation complete. A bare acknowledgement, unexpected exit, or a late running/stopping status cannot authorize installation, including after an abandoned stop wait.

Quit between services. If an update stays ready, allow queued or uncertain work to be reconciled through the normal operator flow and quit after that work is settled. Never delete the spool to force an update. Physical Mac acceptance still requires a signed test build on a non-production host: persisted backlog after restart, clean drain, interrupted reconciliation, a real in-flight label, and a later clean quit. Offline tests establish the state-machine behavior, not real printer output or signing/notarization.
