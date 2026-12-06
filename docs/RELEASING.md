# Releasing Favor Printer

Releases of this repository are the app's download page source and its auto-update feed
(`electron-updater` reads GitHub Releases of `favorchurch/favor-printer`).

**Nothing publishes automatically.** Pushing a tag builds, signs and notarizes the app and uploads it
to a **draft** GitHub release. A maintainer turns the draft into a published release by hand, after an
explicit OK. Until then no volunteer's app can see the release.

## Contents

1. [Versions and channels](#versions-and-channels)
2. [Secrets](#secrets)
3. [Cutting a release](#cutting-a-release)
4. [Publishing the draft](#publishing-the-draft)
5. [Local signing and notarization](#local-signing-and-notarization)
6. [Rollback](#rollback)
7. [iPad update metadata](#ipad-update-metadata)
8. [What the workflows do](#what-the-workflows-do)
9. [Windows printer host (Preview)](#windows-printer-host-preview)

## Versions and channels

The version in `package.json` is the release version. The tag must be `v` plus that exact version. The
release workflow fails when they differ.

| Tag | Channel (UI label) | electron-updater channel | GitHub release | Update manifest |
| --- | --- | --- | --- | --- |
| `v1.2.3` | Stable | `latest` | normal release (pre-release flag off, set by the workflow) | `latest-mac.yml` |
| `v1.2.3-beta.4` | Preview | `beta` | pre-release (flag set by the workflow on the draft) | `beta-mac.yml` |

Only `X.Y.Z` and `X.Y.Z-beta.N` are accepted. Any other suffix (`-preview.N`, `-rc.1`, `-alpha.1`) is
rejected by the release workflow. The app calls the beta channel **Preview** in its UI. The tag says
`beta` because that is an identifier electron-updater understands: for `alpha` and `beta` channels its
GitHub provider also offers newer stable releases, and a custom channel name such as `preview` would
never see stable ones (checked against electron-updater 6.8.9).

The workflow writes the channel into the electron-builder config it generates (`publish.channel`: `latest`
for stable, `beta` for a beta tag), so a stable build produces `latest-mac.yml` and a beta build
produces `beta-mac.yml`. A build step fails the run if the release directory does not contain exactly
that manifest. Artifact names are fixed and space-free (`Favor-Printer-<version>-<arch>.dmg` and `.zip`,
for `arm64` and `x64`) because GitHub rewrites spaces in asset names, which would break the URLs in the
manifest.

The release workflow sets the GitHub **pre-release** flag on the draft itself: on for `-beta.N` tags,
off for stable tags. A final step fails the run if the flag is wrong. Nobody has to set or toggle it by
hand, and publishing keeps whatever the draft has.

What each channel receives:

- **Stable clients** (channel `latest`, pre-releases not allowed) only get published stable releases.
  **They never get a beta.**
- **Preview clients** (channel `beta`, pre-releases allowed) get the newest of the beta releases and
  any **newer stable** release. When `1.3.0` ships after `1.3.0-beta.2`, Preview clients move to `1.3.0`.
- **Nobody is downgraded.** Downgrades are disabled (`allowDowngrade` is off), so a client only ever
  moves to a higher version than the one it runs. A Preview client on `1.4.0-beta.1` is not moved back
  to stable `1.3.2`, and a volunteer who switches from Preview to Stable stays on the beta until a
  higher stable version is published.

Volunteers choose the channel in the app. See [Rollback](#rollback) for what this means when a release
is bad.

## Secrets

### Required setup

Signing and notarization secrets are only safe if nobody but a maintainer can start a run that reads
them. All of the following is required before the first release. It is repository configuration, not
something the workflow can enforce for itself.

1. **Secrets live only in the `release` environment** (Settings > Environments > `release`). Do not add
   them as repository or organization secrets. The release job declares `environment: release`, so the
   secrets below resolve from that environment only.
2. **The `release` environment has required reviewers.** This is mandatory. Every release run waits for
   a maintainer to approve it before the job starts and any secret is available. Do not allow
   self-review by the person who pushed the tag when more than one maintainer exists.
3. **The `release` environment has a deployment rule that allows only `v*` tags** (Deployment branches
   and tags > Selected branches and tags > add tag pattern `v*`). Runs from branches or other tags are
   rejected.
4. **A tag ruleset protects `v*`** (Settings > Rules > Rulesets > New tag ruleset, target `v*`, restrict
   creations, updates and deletions, bypass only for maintainers). Only maintainers can create release
   tags.

On top of that the workflow itself refuses to run unless the tagged commit is on `main`. This is its
first step, before anything reads a secret: it fetches `main` and fails with `tagged commit is not on
main` when `git merge-base --is-ancestor "$GITHUB_SHA" origin/main` is false. A maintainer cannot
release an unmerged branch by tagging it.

### The secrets

| Secret | What it is |
| --- | --- |
| `MACOS_CERTIFICATE_P12_BASE64` | The "Developer ID Application" certificate and its private key, exported from Keychain Access as a `.p12`, then `base64 -i cert.p12 \| pbcopy`. |
| `MACOS_CERTIFICATE_PASSWORD` | The password chosen when exporting the `.p12`. |
| `APPLE_API_KEY_P8_BASE64` | The App Store Connect API key (`AuthKey_<id>.p8`), base64-encoded the same way. |
| `APPLE_API_KEY_ID` | The key id of that API key. |
| `APPLE_API_ISSUER` | The issuer id shown on the App Store Connect Keys page. |

The API key needs access to notarization (Developer role or higher). Use a team key dedicated to this
repository so it can be revoked without side effects.

Rules the workflow follows, and that edits must keep:

- Secrets are passed only as environment variables of the step that needs them. They are never in
  command arguments, never echoed, and `set -x` is never enabled.
- The certificate goes into a keychain created for the run. The `.p12`, the `.p8` and the keychain are
  deleted in a final step that runs even when the build fails.
- The `.p12` password is never in a command line. openssl reads it from the environment
  (`-passin env:`), and `security import` receives unencrypted PEM copies of the certificate and key.
  Those copies and the `.p12` are deleted right after the import and again by the cleanup step.
- Pull request builds (`ci.yml`) never receive these secrets.

### `RSVP_READ_TOKEN` (vendor check, not a release secret)

`vendor-check.yml` needs to read the private `favorchurch/rsvp.favor.church` repository, which the
default `GITHUB_TOKEN` cannot do. It uses a read-only token named `RSVP_READ_TOKEN`. Unlike the signing
secrets above, it belongs to pull request checks, so it is a **repository Actions secret** of
`favorchurch/favor-printer` (Settings > Secrets and variables > Actions), not a `release` environment
secret. It cannot sign or publish anything.

Create it as a fine-grained personal access token (Settings > Developer settings > Personal access
tokens > Fine-grained tokens) owned by a maintainer or, better, a machine account:

- Resource owner: `favorchurch`. Repository access: **Only select repositories**, and select only
  `favorchurch/rsvp.favor.church`.
- Repository permissions: **Contents: Read-only**. Metadata: Read-only is added automatically.
  Nothing else.
- Set an expiry and put the renewal date in the calendar. When it expires, `vendor-check` fails closed
  on every pull request that touches `vendor/relay`.

The token is passed to one workflow step through the environment, sent to GitHub in an HTTP header
rather than a URL or command line, and masked. It is not available to pull requests from forks, so
those fail closed too when they change `vendor/relay` (see below).

Rotate a secret by replacing it in the `release` environment (`RSVP_READ_TOKEN`: in the repository
secrets). If the certificate or key may have leaked, revoke it in the
Apple Developer account first, then replace the secret.

## Cutting a release

1. Merge everything for the release to `main`. CI must be green. The release workflow only accepts a
   tag on a commit that is on `main`.
2. On a branch, set `version` in `package.json` and merge it. Use a version **higher than every
   version ever published**, including bad ones (see [Rollback](#rollback)).
3. Tag the merge commit and push the tag:

   ```sh
   git tag v1.2.3 <commit>
   git push origin v1.2.3
   ```

4. A reviewer of the `release` environment approves the run, and you wait for it to finish. The run:
   checks the tag and `package.json`, verifies `vendor/relay`, lints, typechecks and tests, builds and
   signs both architectures, notarizes the app and the DMGs, staples them, verifies them, and uploads
   to a draft release named after the tag.
5. If the run fails, fix the cause. To retry the same tag, delete the draft release (never a published
   one) and re-run the workflow. If the fix needs a code change, use a new version.

## Publishing the draft

Publishing is manual and needs an explicit OK from the person who owns the release decision.

1. Open the draft under **Releases**. Confirm it has, for each of `arm64` and `x64`, a `.dmg` and a
   `.zip`, the `.zip.blockmap` files and the `*-mac.yml` manifest.
2. Download a DMG from the draft and install it on a Mac that has never run Favor Printer. It must
   open without a Gatekeeper warning and reach the setup window. Do the same update-from-previous check
   when an earlier version is installed somewhere.
3. Write the release notes on the draft from [`docs/CHANGELOG.md`](CHANGELOG.md). Move its Unreleased entries under a
   heading for this version there, then paste them into the draft's notes. The workflow creates the draft with placeholder notes.
4. Get the explicit OK.
5. Publish the draft. The pre-release flag is already right, so do not toggle it. Check that the draft
   shows **Pre-release** for a `-beta.N` tag and does not for a stable tag, then click **Publish
   release** (leave **Set as a pre-release** exactly as it is), or:

   ```sh
   gh release edit v1.2.3 --draft=false
   gh release edit v1.2.4-beta.1 --draft=false
   ```

   Never add `--prerelease` or `--prerelease=false` here. Publishing a beta without its flag would
   push it to stable-channel clients.

6. Watch for the first volunteers to update. If something is wrong, go to [Rollback](#rollback).

## Local signing and notarization

Use this before the CI secrets exist, or when CI is unavailable. It produces the same artifacts as the
workflow. It needs a Mac with the Developer ID Application certificate in a keychain electron-builder can
use (on the release Mac that is the dedicated keychain described in
[Signing keychain on the release Mac](#signing-keychain-on-the-release-mac)), and the App Store Connect API
key file kept outside the repository.

```sh
export APPLE_API_KEY="$HOME/private/AuthKey_XXXXXXXXXX.p8"
export APPLE_API_KEY_ID="XXXXXXXXXX"
export APPLE_API_ISSUER="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
# On the release Mac the three APPLE_API_* values are already exported in ~/.zshrc.
export CSC_KEYCHAIN="$HOME/Library/Keychains/favor-printer-beta6.keychain-db"   # unlock it first, see the keychain section below

git checkout v1.2.3                      # build from the tag, with a clean tree
pnpm install --frozen-lockfile
pnpm verify:vendor && pnpm lint && pnpm typecheck && pnpm test
pnpm build

# Same release config as CI: draft-only publishing, the update channel and a signed DMG.
channel=latest   # stable. Use "beta" when building a vX.Y.Z-beta.N tag.
cat > electron-builder.release.yml <<YAML
extends: ./electron-builder.yml
publish:
  provider: github
  owner: favorchurch
  repo: favor-printer
  releaseType: draft
  channel: ${channel}
dmg:
  sign: true
YAML
pnpm exec electron-builder --config electron-builder.release.yml --publish never
rm electron-builder.release.yml
```

`electron-builder.yml` alone leaves the DMG unsigned (`dmg.sign: false`), which is fine for pull request
builds but must not be notarized, so the local fallback always builds with the release config above, the
same as CI. electron-builder signs the app and the DMG with the certificate it finds in the keychain and,
because the three `APPLE_API_*` variables are set, notarizes and staples the `.app` with `notarytool`.
Artifacts are in `release/`. Confirm the DMG is signed before notarizing it:

```sh
codesign -dv --verbose=2 release/Favor-Printer-1.2.3-arm64.dmg   # must show Authority=Developer ID Application
```

If it reports `code object is not signed at all`, stop. Do not notarize it. Rebuild with the release config.

Notarize and staple each DMG, then refresh its checksum in the manifest:

```sh
for dmg in release/*.dmg; do
  xcrun notarytool submit "$dmg" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" \
    --issuer "$APPLE_API_ISSUER" --wait
  xcrun stapler staple "$dmg"
  xcrun stapler validate "$dmg"
done

# Stapling rewrites the DMG. In the manifest (latest-mac.yml, or beta-mac.yml for a Preview build) replace sha512 and size of each .dmg entry:
openssl dgst -sha512 -binary release/Favor-Printer-1.2.3-arm64.dmg | base64
stat -f%z release/Favor-Printer-1.2.3-arm64.dmg
```

Verify (the same checks as the workflow). For each DMG:

```sh
codesign --verify --strict --verbose=2 release/Favor-Printer-1.2.3-arm64.dmg
spctl --assess --type open --context context:primary-signature --verbose=4 release/Favor-Printer-1.2.3-arm64.dmg
xcrun stapler validate release/Favor-Printer-1.2.3-arm64.dmg
```

And for the app inside each DMG and zip:

```sh
codesign --verify --deep --strict --verbose=2 "Favor Printer.app"
spctl --assess --type execute --verbose=4 "Favor Printer.app"
xcrun stapler validate "Favor Printer.app"
```

Upload as a **draft** only, then follow [Publishing the draft](#publishing-the-draft):

```sh
gh release create v1.2.3 --draft --title "Favor Printer 1.2.3" --notes "" \
  release/*.dmg release/*.zip release/*.zip.blockmap release/*-mac.yml
```

Do not upload the DMG `.blockmap` files: stapling made them stale and the updater only uses the zip.
Never run electron-builder with `--publish always` locally, and never pass `CSC_LINK` or the `.p8`
contents on a command line that lands in shell history.

### Signing keychain on the release Mac

Local builds sign with the dedicated keychain `~/Library/Keychains/favor-printer-beta6.keychain-db`. It is
not in the login keychain, so electron-builder is pointed at it with `CSC_KEYCHAIN` (exported in the build
block above). Do not unlock or use any other `favor-printer*.keychain-db`.

Handle passwords without putting them on the command line where a command allows it, and never print one.
Read it into a shell variable without echo (`read -rs KCPW`), or capture it from the login keychain item
below. The `-k`, `-p` and `-P` options of `security` have no stdin form, so a password passed with them is
visible in `ps` for the moment the command runs. Do not run any of these with a literal password.

- **Where its password lives (never in git or a transcript):** the login keychain item with service
  `favor-printer-signing-keychain` and account `favor-printer-beta6.keychain-db`, and a copy in
  `.secrets/keychain-beta6.pass` (mode 600, ignored by git). Capture it, never print it:
  `KCPW="$(security find-generic-password -w -s favor-printer-signing-keychain -a favor-printer-beta6.keychain-db)"`.
- **Unlock it before building:** `security unlock-keychain -p "$KCPW" "$CSC_KEYCHAIN"`, or
  `security unlock-keychain "$CSC_KEYCHAIN"` to be prompted. Keep it unlocked for the run with
  `security set-keychain-settings -t 86400 "$CSC_KEYCHAIN"`.
- **Avoid codesign prompts:** set the key partition list once:
  `security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KCPW" "$CSC_KEYCHAIN"`. If an old
  `favor-printer.keychain-db` is still in `security list-keychains -d user`, remove it from that list with
  `security list-keychains -d user -s <the keychains you keep, one path each>` (this does not delete the
  file). Otherwise codesign shows "wants to use the favor-printer keychain" dialogs.
- **Rebuild it from the backup:** the Developer ID Application certificate and its private key are backed up
  in `.secrets/devid.p12` (its password is in `.secrets/p12.pass`). Read the new keychain password into
  `KCPW` and the p12 password into `P12PW` (`read -rs`), then:
  `security create-keychain -p "$KCPW" "$CSC_KEYCHAIN"`, then
  `security import .secrets/devid.p12 -k "$CSC_KEYCHAIN" -P "$P12PW" -T /usr/bin/codesign -T /usr/bin/security`,
  then the partition-list command above. Store the new password in the login keychain item
  (`security add-generic-password -U -s favor-printer-signing-keychain -a favor-printer-beta6.keychain-db -w "$KCPW"`)
  and in the `.secrets` file named above, then `unset KCPW P12PW`.
- **Notarization credentials:** `APPLE_API_KEY` (path to the App Store Connect `.p8`), `APPLE_API_KEY_ID` and
  `APPLE_API_ISSUER` are exported in `~/.zshrc` on the release Mac. The `.p8` files are in `.secrets/`. Their
  values are not recorded in this repository.
- **Flaky network:** `notarytool` can accept an upload while its status poll fails, and `stapler` can fail
  with error 68 (`network connection was lost`) while looking up the ticket. Neither means the build is bad.
  Check `xcrun notarytool info <submission id>` first, then retry the staple on the same app. Never resubmit
  an accepted app. electron-builder staples once without retries. For an unreliable connection 0.3.0-beta.6
  was built with `mac.notarize: false` and an `afterSign` hook, set in the generated
  `electron-builder.release.yml` and kept outside this repository. The hook zips the signed app, runs
  `notarytool submit` once, `notarytool wait <id>` with retries, then `stapler staple` and
  `stapler validate` with retries, so the zip and DMGs are packed from an already stapled app.

## Rollback

**electron-updater never downgrades.** An installed app only moves to a version higher than its own
(per the electron-builder auto-update documentation, `allowDowngrade` is off by default and the app
does not enable it). Deleting or unpublishing a bad release does not move anyone who already installed
it back. The only fix is a **fix-forward release with a higher version than the bad one**.

1. Find the last good commit, the one the previous healthy release was built from.
2. Branch from it and set `package.json` to a version **higher than the bad release**. If `1.4.0` is
   bad and `1.3.2` was good, ship `1.4.1`. Reusing `1.3.2` or `1.4.0` does nothing for volunteers on
   `1.4.0`.
3. Tag, build and publish it as usual. Its code is the last good code. A real fix on top of that
   commit is also fine when it is small and obviously safe.
4. Stop the damage while that builds. If the bad release is still the latest published one, return it
   to draft (`gh release edit vX --draft`) so volunteers who have not updated yet do not receive it. If
   it is a beta, nothing else is needed for stable volunteers: they never received it.
5. Merge the branch (or revert the bad commits) to `main` afterwards so the next release does not
   reintroduce the problem.

Volunteers who are stuck on the bad build and cannot update can install the fix-forward DMG over it
(see [TROUBLESHOOTING.md](TROUBLESHOOTING.md)).

## iPad update metadata

Mac updates come from the published GitHub release and are not affected by this record. The iPad reads
`https://rsvp.favor.church/downloads/ipad/update.json`. Its format and rules are in
[UPDATES.md](UPDATES.md#release-metadata-contract-ipad). The build steps and commands are in
[IPAD-INSTALL.md](IPAD-INSTALL.md#maintainer-runbook-ship-a-build-or-add-an-ipad).

The record holds one entry per install channel under `channels`: `ota` and `testflight` (schema 2). Each entry has its own
`released` flag, so publishing one channel does not change the other. The `ota` entry carries `installURL`, which stays the
fixed manifest link. The `testflight` entry has no `installURL`. Until the schema 2 document is published, the record is
schema 1, which holds one channel.

### Release order

Run these steps in this order for each iPad build. IPAD-INSTALL.md section 3 has the commands and the checks.

1. Bump `CURRENT_PROJECT_VERSION` (and `MARKETING_VERSION` for a new version) in `ios/project.yml`. Merge the bump.
2. Build and sign the Internal (OTA) and TestFlight archives from the merged commit.
3. Replace the `ipad-latest` asset with the Internal `.ipa`. Check its SHA256 against the build, check the build number inside the
   `.ipa`, and check that the manifest points at the asset.
4. Upload the TestFlight build and add it to the internal group. Never add it to an external group.
5. Open the RSVP PR that sets `version`, `build` and `released: true` for each live channel. Merge it only after steps 3 and 4
   are verified. Merging deploys to production. On schema 1, flip only `ota`.
6. Verify `update.json` against the expected values, then install on a registered iPad.

### Rules

- **Publish first, then flip.** Set `released` to `true` only after the OTA artifact downloads, or after the TestFlight build
  has finished processing and is in the internal group. An early `released: true` sends iPads to an install link that fails, or
  to TestFlight with no new build.
- **Revoke by setting `released` to `false`** on that channel. It stops prompts only. It never downgrades an iPad, so ship a
  higher `build` to replace a bad one. It does not stop fresh installs from the `/printer` page, which serves whatever is on
  `ipad-latest`. To stop those too, replace the asset with a good build (IPAD-INSTALL.md section 3, step 3).
- **Build numbers go up.** The `build` for a channel must be higher than the build it replaces. The `ota` build is the Internal
  build's `CURRENT_PROJECT_VERSION`. The `testflight` build is the number App Store Connect shows for the upload. `ios/README.md`
  sets that number from the commit count on the local TestFlight archive. An Xcode Cloud upload uses `CI_BUILD_NUMBER`, which can
  be lower. Check the number against a TestFlight iPad before you flip `testflight`.
- **The migration from `schemaVersion` 1 is one time.** Release the build that reads schema 2 first, install it on the iPads that
  need prompts, then publish the schema 2 document. Steps are in [UPDATES.md](UPDATES.md#migrating-from-schemaversion-1).

## What the workflows do

| Workflow | Runs on | Purpose |
| --- | --- | --- |
| `ci.yml` | pull requests, pushes to `main` (macOS) | install, lint, typecheck, test, unsigned `pnpm dist`. No secrets. |
| `vendor-check.yml` | pull requests, pushes to `main` | `pnpm verify:vendor` always. When `vendor/relay/**` changed, it also fetches `favorchurch/rsvp.favor.church` at the commit in `MANIFEST.json` (`source.commit`) with `RSVP_READ_TOKEN`. See the guarantee below. |
| `release.yml` | tags `vX.Y.Z` and `vX.Y.Z-beta.N` on a commit that is on `main` (`release` environment) | `prepare` (Linux, no secrets) is the only job that creates the **draft**; then `release` (macOS: signed build, notarization, stapling, verification) and `windows` (Windows x64 NSIS, see below; runs only for `-beta.N` tags unless the repository variable `WINDOWS_STABLE_RELEASE` is `true`) upload to it. |
| `secret-scan.yml` | every push and pull request | gitleaks over the working tree. |

### What `vendor-check` guarantees

When a pull request or a push to `main` changes anything under `vendor/relay/**`, the workflow:

1. fails if `RSVP_READ_TOKEN` is not available (pull requests from forks, or the secret is unset). It
   fails closed and never skips the comparison;
2. fetches the RSVP repository at the 40-character commit recorded in `MANIFEST.json` and fails if that
   commit does not exist there;
3. selects the relay runtime files the way the RSVP sync script does: the files reached from
   `embedded.ts` and `index.ts` by following relative imports (no tests, docs, simulator or
   packaging), and fails if `vendor/relay` has a file that is not in that set or lacks one that is;
4. requires every `vendor/relay` runtime file to equal the file at that commit **byte for byte**;
5. recomputes the sha256 and size of every file and the `treeSha256` from the fetched tree and requires
   `MANIFEST.json` to list exactly those values.

So a merged `vendor/relay` is exactly the relay runtime of a commit that exists in the RSVP repository,
and `MANIFEST.json` cannot be edited to say otherwise. It does **not** prove that the commit is on the
RSVP `main` branch or has been reviewed there. As an extra check, not the guarantee, a pull request that
changes `vendor/relay/**` must also come from the `sync/relay-from-rsvp` branch of this repository,
which the RSVP relay-sync workflow pushes with `FAVOR_PRINTER_SYNC_TOKEN`.

`release.yml` publishes through electron-builder with `releaseType: draft` (set in a generated
`electron-builder.release.yml` that extends `electron-builder.yml`, and backed up by `EP_DRAFT=true`).
A final step fails the run if the release is not a draft or an expected asset is missing. An early
step refuses to touch a tag that already has a published release, and the same check runs again
immediately before the upload, because the build and notarization can take a long time. If a maintainer
published the release in between, the run aborts without uploading.

Two things the release run does that `electron-builder.yml` alone does not: it signs the DMG itself, so
it can be notarized, stapled and assessed on its own, and it refreshes the DMG checksums in the update
manifest after stapling.

## Windows printer host (Preview)

Tracking: [#42](https://github.com/favorchurch/favor-printer/issues/42). The Windows app is a relay host only. Until
physical Zebra acceptance passes on Windows, it ships **only as a Preview (`-beta.N`) pre-release**, never stable.

**Assets** (job `windows` in `release.yml`): `Favor-Printer-<version>-x64[-unsigned-preview].exe` (per-user NSIS
installer), its `.exe.blockmap`, the update manifest (`beta.yml` for Preview, `latest.yml` for stable) and
`SHA256SUMS-windows.txt`. `scripts/verify-windows-release.mjs` fails the run unless the manifest names the tag's
version and the installer's real sha512, the blockmap exists, and the PowerShell helpers inside the app are
byte-identical to `scripts/windows/*.ps1`.

**Channels.** Windows clients read `beta.yml`/`latest.yml`; macOS clients read only `*-mac.yml`, so a Windows asset
can never install on a Mac, and stable clients of either platform never see a pre-release. A **Windows-only**
`-beta.N` release has no `beta-mac.yml`: Mac Preview clients then get an update-check error (nothing installs)
until a release with Mac assets is newer. Prefer attaching both platforms to one release. Never publish a
**stable** draft that lacks `latest-mac.yml` (for example when the macOS job failed but `windows` succeeded):
Mac stable clients would get update-check errors.

The reverse case happens on every stable release while Windows is Preview-only. The `windows` job runs only for
`-beta.N` tags unless the repository variable `WINDOWS_STABLE_RELEASE` is `true`, so a stable `vX.Y.Z` has no
Windows assets. Windows Preview clients are offered stable releases too, so once that stable release is the newest,
each update check on a Windows Preview PC logs `ERR_UPDATER_CHANNEL_FILE_NOT_FOUND` (nothing installs, and the
installed version keeps working) until a newer `-beta.N` with Windows assets ships. To clear it, ship a
`X.Y.(Z+1)-beta.1` soon after the stable release (bump `package.json` first: the tag must match it). Do not set `WINDOWS_STABLE_RELEASE` for
this: it is for after Windows hardware acceptance passes.

**Signing secrets** (`release` environment only): `WINDOWS_CERTIFICATE_PFX_BASE64` and
`WINDOWS_CERTIFICATE_PASSWORD` (an OV/EV code-signing certificate, or replace this step with Azure Trusted
Signing). Without them the job fails, unless the tag is `-beta.N` **and** the repository variable
`ALLOW_UNSIGNED_WINDOWS_PREVIEW` is `true`; then the build is unsigned and every file name says
`unsigned-preview`. An unsigned build is a pilot artifact, not production-safe:

- **Windows 11 Smart App Control** (on by default on clean installs) blocks unsigned executables outright,
  including the installer and `Favor Printer.exe`, with no "Run anyway". Turning it off cannot be undone without
  reinstalling Windows; do not ask volunteers to do that.
- SmartScreen shows "Windows protected your PC" on other machines.
- electron-updater does not verify publisher signatures for unsigned builds. Once signed, set
  `win.signtoolOptions.publisherName` so updates must carry the same publisher.

**PowerShell execution policy.** The helpers run with `powershell.exe -File`, so execution policy applies.
Stock Windows client policy is `Restricted`. The installer asks for explicit consent to set only the
**CurrentUser** policy to `RemoteSigned` (`build/installer.nsh`), never under Group Policy, never over
`AllSigned`, never silently, never `-ExecutionPolicy Bypass`; uninstall restores the earlier value. Without
consent the app shows that printing is off and why.

**Local fallback** (Actions unavailable): build on a Windows x64 PC **without** Smart App Control enforcement
(`Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy` → `VerifiedAndReputablePolicyState` must be
0), from the tag, with `pnpm` on PATH:

```sh
git checkout vX.Y.Z-beta.N && pnpm install --frozen-lockfile
pnpm verify:vendor && pnpm lint && pnpm typecheck && pnpm test && pnpm build
cat > electron-builder.release.yml <<'YAML'
extends: ./electron-builder.yml
publish:
  provider: github
  owner: favorchurch
  repo: favor-printer
  releaseType: draft
  channel: beta
win:
  artifactName: "Favor-Printer-${version}-${arch}-unsigned-preview.${ext}"
YAML
CSC_IDENTITY_AUTO_DISCOVERY=false pnpm exec electron-builder --config electron-builder.release.yml --win nsis --x64 --publish never
node scripts/verify-windows-release.mjs --dir release --channel beta --version X.Y.Z-beta.N
(cd release && sha256sum Favor-Printer-*.exe beta.yml > SHA256SUMS-windows.txt)
gh release upload vX.Y.Z-beta.N release/Favor-Printer-*.exe release/Favor-Printer-*.exe.blockmap release/beta.yml release/SHA256SUMS-windows.txt
```

Upload only to an existing **draft**, then publish per [Publishing the draft](#publishing-the-draft).
