/**
 * Update policy, separate from electron-updater so it can be tested by hand:
 * check at launch and every 6 hours, download in the background, and install
 * only at quit with no job in flight. A failed check or download never stops
 * printing and never hides an update that is already downloaded.
 */

import type { UpdateStatusReport } from "../../../../vendor/relay/protocol";
import type { HeartbeatIdentity } from "../../../../vendor/relay/relay";
import type { ReconciliationState } from "../../../../vendor/relay/status";
import type { UpdateChannel, UpdateState } from "../../shared";
import { systemTimers, type Timers } from "./timers";

export const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** The only error text the cloud ever gets. The updater's own message can hold a URL or a file path. */
export const UPDATE_CHECK_FAILED_LABEL = "Update check failed";

/** What the cloud accepts as `availableVersion`: 1 to 64 characters, led by a letter or digit. A version outside it is left out. */
const REPORTABLE_VERSION = /^[A-Za-z0-9][A-Za-z0-9 ._+()-]{0,63}$/;

type LastCheck = { channel: UpdateChannel; checkedAt: string; outcome: "up_to_date" | "update_available" | "failed"; version?: string };

const reportableVersion = (version: string | undefined) =>
  version !== undefined && REPORTABLE_VERSION.test(version) ? { availableVersion: version } : {};

export type UpdaterEvent =
  | { kind: "checking" }
  | { kind: "available"; version: string }
  | { kind: "not-available" }
  | { kind: "downloaded"; version: string }
  | { kind: "error" };

/** The slice of electron-updater the controller drives. The real adapter maps its events to `UpdaterEvent`. */
export type UpdaterAdapter = {
  configure(settings: { allowPrerelease: boolean; allowDowngrade: boolean }): void;
  subscribe(listener: (event: UpdaterEvent) => void): void;
  check(): Promise<void>;
  quitAndInstall(): void;
};

/** `preview` follows GitHub prereleases. Switching channels never downgrades. */
export function channelSettings(channel: UpdateChannel): { allowPrerelease: boolean; allowDowngrade: boolean } {
  return { allowPrerelease: channel === "preview", allowDowngrade: false };
}

export type InstallDecision = "install" | "defer" | "none";

/**
 * A job in flight or a claimed job with no recorded outcome blocks the install. `pendingEntries` is what the
 * relay's last status shows: claimed jobs that are not yet sent, failed or ambiguous.
 *
 * `noRelayEmptySpool` is the app's check that no relay runs, the Mac is not enrolled or was revoked, and the spool is
 * absent or empty. No relay means no reconciliation signal, so with the check true reconciliation does not defer.
 * Otherwise reconciliation must be `complete`.
 */
export function installDecision(input: {
  updateReady: boolean;
  jobInFlight: boolean;
  pendingEntries: number;
  reconciliation: ReconciliationState;
  noRelayEmptySpool: boolean;
}): InstallDecision {
  if (!input.updateReady) return "none";
  if (input.jobInFlight || input.pendingEntries > 0) return "defer";
  return input.noRelayEmptySpool || input.reconciliation === "complete" ? "install" : "defer";
}

export type UpdateController = {
  start(): void;
  stop(): void;
  setChannel(channel: UpdateChannel): Promise<void>;
  checkNow(): Promise<void>;
  state(): UpdateState;
  /** ISO time of the last check that got an answer from the feed, or null. */
  lastCheckedAt(): string | null;
  /** The host's last update check, for the relay heartbeat. `updateStatus` is absent until a check has finished. */
  heartbeatIdentity(): Pick<HeartbeatIdentity, "updateStatus">;
  /** Call when the volunteer quits. Installs now, or waits for `jobsSettled`. */
  beforeQuit(jobInFlight: boolean, pendingEntries: number, reconciliation: ReconciliationState): InstallDecision;
  /** Call when the in-flight job has finished. Installs an update deferred by `beforeQuit`. */
  jobsSettled(jobInFlight: boolean, pendingEntries: number, reconciliation: ReconciliationState): void;
  /** Registers the install-on-quit check. It is read fresh at each decision. Until set, it is false and the reconciliation rule applies. */
  setNoRelayEmptySpool(check: () => boolean): void;
};

export function createUpdateController(deps: {
  adapter: UpdaterAdapter;
  channel: UpdateChannel;
  onState?: (state: UpdateState) => void;
  /** Called with the time (ISO) of each check that got an answer from the feed. */
  onChecked?: (checkedAt: string) => void;
  /** Called with the report for the relay heartbeat each time it changes. Not called while there is none. */
  onStatus?: (status: UpdateStatusReport) => void;
  timers?: Timers;
  now?: () => Date;
}): UpdateController {
  const { adapter } = deps;
  const timers = deps.timers ?? systemTimers;

  let state: UpdateState = { kind: "idle" };
  let interval: unknown = null;
  let installPending = false;
  let installed = false;
  let checkedAt: string | null = null;
  let channel = deps.channel;
  let lastCheck: LastCheck | null = null;
  let noRelayCheck: () => boolean = () => false;

  const set = (next: UpdateState) => {
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    deps.onState?.(next);
  };

  const now = deps.now ?? (() => new Date());

  const answered = () => {
    checkedAt = now().toISOString();
    deps.onChecked?.(checkedAt);
  };

  const recordCheck = (outcome: LastCheck["outcome"], version?: string) => {
    lastCheck = { channel, checkedAt: now().toISOString(), outcome, ...(version === undefined ? {} : { version }) };
  };

  /** A downloaded update stays the headline until it installs: a later check does not hide it. */
  const updateStatus = (): UpdateStatusReport | undefined => {
    if (!lastCheck) return undefined;
    const readyVersion = state.kind === "ready" ? state.version : undefined;
    const outcome = readyVersion === undefined ? lastCheck.outcome : "update_available";
    return {
      channel: lastCheck.channel,
      mechanism: "ota",
      checkedAt: lastCheck.checkedAt,
      outcome,
      ...(outcome === "update_available" ? reportableVersion(readyVersion ?? lastCheck.version) : {}),
      ...(outcome === "failed" ? { error: UPDATE_CHECK_FAILED_LABEL } : {}),
    };
  };

  /** Never twice: the app is already on its way out after the first. */
  const install = () => {
    if (installed) return;
    installed = true;
    adapter.quitAndInstall();
  };

  const apply = (event: UpdaterEvent) => {
    if (event.kind === "available" || event.kind === "not-available" || event.kind === "downloaded") answered();
    if (event.kind === "available" || event.kind === "downloaded") recordCheck("update_available", event.version);
    else if (event.kind === "not-available") recordCheck("up_to_date");
    else if (event.kind === "error") recordCheck("failed");
    // A downloaded update stays offered whatever a later check reports.
    if (state.kind === "ready" && event.kind !== "downloaded") return;
    switch (event.kind) {
      case "checking":
        return set({ kind: "checking" });
      case "available":
        return set({ kind: "downloading", version: event.version });
      case "not-available":
        return set({ kind: "idle" });
      case "downloaded":
        return set({ kind: "ready", version: event.version });
      case "error":
        return set({ kind: "error" });
      default: {
        const _exhaustive: never = event;
        return _exhaustive;
      }
    }
  };

  let published: string | null = null;
  const handle = (event: UpdaterEvent) => {
    apply(event);
    const status = updateStatus();
    if (!status) return;
    const key = JSON.stringify(status);
    if (key === published) return;
    published = key;
    deps.onStatus?.(status);
  };

  const checkNow = async () => {
    try {
      await adapter.check();
    } catch {
      handle({ kind: "error" });
    }
  };

  adapter.configure(channelSettings(deps.channel));
  adapter.subscribe(handle);

  /** The spool is read only while an update waits, so an ordinary quit does no extra I/O. */
  const decide = (jobInFlight: boolean, pendingEntries: number, reconciliation: ReconciliationState) => {
    const updateReady = state.kind === "ready";
    return installDecision({
      updateReady,
      jobInFlight,
      pendingEntries,
      reconciliation,
      noRelayEmptySpool: updateReady && noRelayCheck(),
    });
  };

  return {
    start() {
      void checkNow();
      if (interval === null) interval = timers.setInterval(() => void checkNow(), CHECK_INTERVAL_MS);
    },
    stop() {
      if (interval !== null) timers.clearInterval(interval);
      interval = null;
    },
    async setChannel(next) {
      channel = next;
      adapter.configure(channelSettings(next));
      await checkNow();
    },
    checkNow,
    state: () => state,
    lastCheckedAt: () => checkedAt,
    heartbeatIdentity() {
      const status = updateStatus();
      return status ? { updateStatus: status } : {};
    },
    setNoRelayEmptySpool(check) {
      noRelayCheck = check;
    },
    beforeQuit(jobInFlight, pendingEntries, reconciliation) {
      const decision = decide(jobInFlight, pendingEntries, reconciliation);
      if (decision === "install") install();
      if (decision === "defer") installPending = true;
      return decision;
    },
    jobsSettled(jobInFlight, pendingEntries, reconciliation) {
      if (!installPending || decide(jobInFlight, pendingEntries, reconciliation) !== "install") return;
      installPending = false;
      install();
    },
  };
}