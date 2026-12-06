/**
 * The app's brain. It owns the state the tray and the setup window show, runs
 * the actions the window asks for, and keeps the relay supervisor, the power
 * hold and the printer scan in step. Everything it touches arrives through
 * `ControllerDeps`, so tests drive it without Electron.
 */

import {
  hasNoEnabledPrinters,
  isEnrollmentCode,
  isUsableUsbSerial,
  NO_ENABLED_PRINTERS_DETAIL,
  NO_ENABLED_PRINTERS_HEADLINE,
  NO_ENABLED_PRINTERS_RECOVERY,
  isUpdateChannel,
  type AppSnapshot,
  type EnrollResult,
  type MigrateLegacyResult,
  type PrinterSetupResult,
  type PrinterDevice,
  type PrinterScan,
  INITIAL_PRINTER_PRESENCE,
  printerPresenceReducer,
  type RenameResult,
  type SetUpPrinterResult,
  type SetupStep,
  type TestPrintResult,
  type UpdateChannel,
  type UpdateState,
} from "../../shared";
import type { RelayRenameRequest, UpdateStatusReport } from "../../../../vendor/relay/protocol";
import type { CloudNamesOutcome, RenameCloudDeps } from "../services/rename";
import type { RelayStatus } from "../../../../vendor/relay/status";
import {
  BacklogMonitor,
  deriveFiveState,
  deriveStatus,
  powerWarnings,
  recentJobs,
  type EnrollOutcome,
  type EnrollRequest,
  type LegacyRelay,
  type PowerController,
  type PrinterService,
  type PrinterSetup,
  type RenameCloudOutcome,
  type SecretStore,
  type StoredCredentials,
  type Timers,
} from "../services";
import { relaySpoolDir, spoolAbsentOrEmpty, systemTimers } from "../services";
import type { Logger } from "./log";
import type { PrefsStore } from "./prefs";
import { advanceStep, initialStep, printerReady } from "./setupFlow";
import { createStartResolver } from "./startGate";
import type { RelaySupervisor, StartResolution, StopOutcome, SupervisorState } from "./supervisor";

export const SCAN_INTERVAL_MS = 30_000;
/** How often the cloud config is read again. A cut mode that could not be sent is retried on the next read. */
export const CONFIG_POLL_MS = 5 * 60_000;

export type SupervisorFactory = (hooks: {
  resolveStart: () => Promise<StartResolution>;
  onChange: (state: SupervisorState) => void;
  onRelayStatus: (status: RelayStatus) => void;
}) => RelaySupervisor;

export type ControllerDeps = {
  version: string;
  osVersion: string;
  platform?: NodeJS.Platform;
  windowsScriptPath?: string;
  appSupportDir: string;
  apiUrl?: string;
  prefs: PrefsStore;
  secrets: SecretStore;
  printers: PrinterService;
  /** Sends the printer its mode, calibration and save commands, and the cut mode RSVP asks for. */
  printerSetup: PrinterSetup;
  legacy: LegacyRelay;
  enroll(request: EnrollRequest): Promise<EnrollOutcome>;
  /** Renames in the cloud registry. Never enrolls and never changes the saved pairing. */
  rename(request: RelayRenameRequest, options: { apiUrl: string; credentials: StoredCredentials }): Promise<RenameCloudOutcome>;
  readCloudNames?(deps: RenameCloudDeps): Promise<CloudNamesOutcome>;
  createSupervisor: SupervisorFactory;
  power: Pick<PowerController, "update" | "dispose">;
  updates: {
    setChannel(channel: UpdateChannel): Promise<void>;
    checkNow(): Promise<void>;
    setNoRelayEmptySpool(check: () => boolean): void;
  };
  ui: {
    /** Brings the setup window to the front. */
    showSetupWindow(): void;
    closeSetupWindow(): void;
    /** "Did a label come out?" for a test print started from the menu. */
    askLabelCameOut(): Promise<boolean>;
    openPrinterSettings(): Promise<void>;
    /** "Set up printer" from the menu: calibration moves the media, so ask first and let the answer pick the mode. true: cutter mode, false: tear-off, null: cancelled. */
    confirmPrinterSetup(): Promise<boolean | null>;
    showPrinterSetupResult(result: PrinterSetupResult, cutLabels: boolean): void;
  };
  /** `keepApproval`: a launch-time re-register that must not override Windows' Startup apps on/off state. */
  applyOpenAtLogin(enabled: boolean, options?: { keepApproval: boolean }): void;
  log: Logger;
  timers?: Timers;
};

export type PowerContext = { onBattery?: boolean; asleep?: boolean; locked?: boolean };

export type AppController = {
  initialize(): Promise<void>;
  snapshot(): AppSnapshot;
  subscribe(listener: (snapshot: AppSnapshot) => void): () => void;

  scanPrinters(): Promise<AppSnapshot>;
  selectPrinter(deviceId: string): Promise<AppSnapshot>;
  setUpPrinter(): Promise<SetUpPrinterResult>;
  openPrinterSettings(): Promise<void>;
  enroll(code: string): Promise<EnrollResult>;
  requestTestPrint(): Promise<TestPrintResult>;
  confirmTestPrint(labelCameOut: boolean): Promise<void>;
  configurePrinter(): Promise<PrinterSetupResult>;
  setPaused(paused: boolean): Promise<void>;
  setOpenAtLogin(enabled: boolean): Promise<void>;
  setCutLabels(enabled: boolean): Promise<void>;
  setChannel(channel: UpdateChannel): Promise<void>;
  migrateLegacyRelay(): Promise<MigrateLegacyResult>;
  renameLaptop(label: string): Promise<RenameResult>;
  renamePrinter(name: string): Promise<RenameResult>;
  advance(): Promise<AppSnapshot>;

  /** Menu actions that combine a request with the confirmation question. */
  testPrintFromMenu(): Promise<void>;
  setupPrinterFromMenu(): Promise<void>;
  beginReenroll(): void;
  /** Leaves the code step without a new code. The current pairing was never touched. */
  cancelReenroll(): AppSnapshot;
  /** Shows and focuses the window on whatever step it is on, including an open code screen. */
  showSetup(): void;
  /** Shows the window at status, abandoning an open re-pair. */
  openSetup(): void;

  setUpdateState(state: UpdateState): void;
  /** Hands the relay the update check's report, for its heartbeat. */
  setUpdateStatus(status: UpdateStatusReport): void;
  /** Records when an update check last got an answer from the feed. */
  setUpdateCheckedAt(checkedAt: string): void;
  setPowerContext(context: PowerContext): void;
  /** Re-reads the printer and the legacy agent. Call after wake or unlock. */
  refresh(): Promise<void>;
  /** Stops the relay for quit. `jobInFlight` says whether a send was still writing. */
  shutdown(): Promise<{ outcome: StopOutcome; jobInFlight: boolean }>;
  jobInFlight(): boolean;
  /** Claimed jobs with no recorded outcome in the relay's last status (claimed > sent + failed + ambiguous). 0 with no status. */
  pendingEntries(): number;
  reconciliationState(): RelayStatus["reconciliation"];
  /** Resolves when the relay has stopped or exited. */
  settled(): Promise<void>;
  /** Install-on-quit gate: not enrolled or revoked, no relay running, and the spool absent or empty. Read fresh on each call. */
  noRelayEmptySpool(): boolean;
};

/** The per-queue cut modes with one queue set to `cutLabels`, or forgotten when `cutLabels` is null. */
function withCutMode(applied: Record<string, boolean>, queue: string, cutLabels: boolean | null): Record<string, boolean> {
  const next = { ...applied };
  if (cutLabels === null) delete next[queue];
  else next[queue] = cutLabels;
  return next;
}

/** Shown under the status while the old relay could not be turned off. Printing stays off. */
export const LEGACY_FAILED_DETAIL = "The old relay could not be turned off. Printing stays off. Ask an admin for help.";

const ASLEEP_WARNING = "This computer went to sleep. Labels wait until it wakes.";
const LOCKED_WARNING = "The screen is locked. Keep the lid open so printing is not interrupted.";

export function createAppController(deps: ControllerDeps): AppController {
  const { prefs, secrets, printers, legacy, log } = deps;
  const timers = deps.timers ?? systemTimers;
  const apiUrl = deps.apiUrl ?? "https://rsvp.favor.church";
  const isWindows = deps.platform === "win32";

  let enrolled = false;
  /** Set once initialize has read the pairing. Until then the signal stays false. */
  let pairingKnown = false;
  let legacyLoaded = false;
  let scan: PrinterScan = { kind: "none" };
  let printerPresence = INITIAL_PRINTER_PRESENCE;
  let liveQueue: string | null = null;
  /** The last `lpinfo` listing failed, so "no printer" may mean "could not look". */
  let scanFailed = false;
  let scanWarning: string | null = null;
  let printerAttached = false;
  let inUseElsewhere = false;
  let paused = false;
  let update: UpdateState = { kind: "idle" };
  let updateCheckedAt: string | null = null;
  let setupStep: SetupStep | null = null;
  /** The volunteer is pairing again while the saved pairing keeps printing. Not saved: a restart drops it. */
  let reenrolling = false;
  let testPrintConfirmed = false;
  let power: PowerContext = {};
  let scanning: Promise<void> | null = null;
  let enrolling: Promise<EnrollResult> | null = null;
  let cloudPrinterIds: string[] = [];
  let nameGeneration = 0;
  let renamesInFlight = 0;
  /** Last cloud state the relay reported. Names are read when it turns ok, not on every status event (heartbeats, each label). */
  let lastRelayCloud: string | null = null;
  let lastReconciliation: RelayStatus["reconciliation"] = "pending";
  let lastRelayCounts: RelayStatus["counts"] | null = null;
  let scanTimer: unknown = null;
  let configTimer: unknown = null;
  let supervisorState: SupervisorState = {
    phase: "idle",
    blockedReason: null,
    restarts: 0,
    lastExitCode: null,
    lastErrorCode: null,
    relay: null,
  };
  const listeners = new Set<(snapshot: AppSnapshot) => void>();

  /**
   * The queue the relay prints to. With a printer attached, only a ready queue bound to that printer
   * counts: a remembered name could now belong to another device. The remembered queue is used only
   * when a scan found the printer absent, so the relay can start offline and report "no printer".
   * A scan that failed says nothing, so it does not unlock the remembered queue either.
   */
  const queueForRelay = (): string | null => {
    // On Windows a cached queue name can point to a *different* USB device after
    // unplug or queue reassignment; don't claim work until a current scan verifies
    // the original enrollment serial. Pending cloud jobs stay pending instead.
    if (isWindows) {
      if (scanFailed || scan.kind !== "found") return null;
      const current = scan;
      const selected = current.devices.find((device) => device.id === current.selectedId);
      const paired = prefs.get().pairedUsbSerial;
      if (enrolled && (!paired || selected?.usbSerial !== paired)) return null;
      return liveQueue;
    }
    if (scan.kind === "found" || scanFailed) return liveQueue;
    return liveQueue ?? prefs.get().queue;
  };

  /** The queue the running relay was started with. The relay cannot change it, so a different one means a restart. */
  let startedQueue: string | null = null;
  /** The relay was stopped because the printer is attached with no ready queue; it starts again when one appears. */
  let relayHeldForQueue = false;

  const resolveRelayStart = createStartResolver({
    isRevoked: () => prefs.get().revoked,
    secrets,
    legacy,
    queue: queueForRelay,
    printerAttached: () => printerAttached,
    platform: deps.platform,
    windowsScriptPath: deps.windowsScriptPath,
    appSupportDir: deps.appSupportDir,
    appVersion: deps.version,
    osVersion: deps.osVersion,
    apiUrl: deps.apiUrl,
  });

  const backlogMonitor = new BacklogMonitor();

  /** Printer setup is running: the relay is stopped and nothing may start it until the setup ends. */
  let settingUp = false;

  /** The relay is owed a start: something wanted it running while setup held it stopped. Cleared when it starts. */
  let resumeAfterSetup = false;

  /** Starts the relay again after printer setup, unless the app is quitting, the laptop was un-enrolled or setup began again. */
  async function resumeRelay(): Promise<void> {
    if (settingUp || shuttingDown || !enrolled || prefs.get().revoked) return;
    resumeAfterSetup = false;
    await supervisor.start();
  }

  /** Like `supervisor.restart()`, but never starts the relay under a running printer setup: it is owed a start instead. */
  async function restartRelay(): Promise<void> {
    await supervisor.stop();
    await supervisor.settled();
    if (settingUp) resumeAfterSetup = true;
    else await supervisor.start();
  }

  function report(result: PrinterSetupResult): PrinterSetupResult {
    if (!result.ok) {
      log("warn", "printer-setup", result.reason === "failed" ? `printer setup failed at ${result.step}` : `printer setup not run: ${result.reason}`);
    }
    return result;
  }

  const supervisor = deps.createSupervisor({
    resolveStart: async () => {
      const resolution = await resolveRelayStart();
      if (resolution.ok) {
        relayHeldForQueue = false;
        startedQueue = resolution.options.transport.kind === "cups" || resolution.options.transport.kind === "windows" ? resolution.options.transport.queue : null;
      }
      return resolution;
    },
    onChange: (state) => {
      if ((state.phase === "starting" || state.phase === "restarting") && state.phase !== supervisorState.phase) {
        lastReconciliation = "pending";
      }
      supervisorState = state;
      emit();
    },
    onRelayStatus: (status) => {
      if (status.cloud === "revoked") void handleRevoked();
      if (status.cloud === "ok" && lastRelayCloud !== "ok") void syncCloudNames();
      lastRelayCloud = status.cloud;
      lastRelayCounts = status.counts;
      // A running-cycle result cannot authorize installation after stop was requested.
      // The relay reports stopped only after its final inventory and lock release succeed.
      lastReconciliation = shuttingDown && status.state !== "stopped" ? "pending" : status.reconciliation;
      // A running relay that reached the cloud still holds its binding, so a conflict left by a
      // re-enroll attempt is over and must not keep the status on "In use elsewhere".
      if (inUseElsewhere && status.state === "running" && status.cloud === "ok") {
        inUseElsewhere = false;
        emit();
      }
      updatePower();
      backlogMonitor.update(status.counts);
    },
  });

  const selectedDevice = (): PrinterDevice | null => {
    const current = scan;
    return current.kind === "found" ? (current.devices.find((device) => device.id === current.selectedId) ?? null) : null;
  };

  const snapshot = (): AppSnapshot => {
    const current = prefs.get();
    const relay = supervisorState.relay;
    const statusInputs = {
      enrolled,
      revoked: current.revoked,
      legacyRelayLoaded: legacyLoaded,
      relay,
      relayRestarting: supervisorState.phase === "restarting",
      printerAttached,
      printerPresence: printerPresence.presence,
      queue: scan.kind === "found" ? scan.queue : "ready",
      paused,
      update,
      inUseElsewhere,
    };
    const derived = deriveStatus(statusInputs);
    const fiveStateResult = deriveFiveState(statusInputs);
    const noEnabledPrinters = hasNoEnabledPrinters(fiveStateResult.state, relay);
    const status = noEnabledPrinters
      ? { color: "amber" as const, headline: NO_ENABLED_PRINTERS_HEADLINE, detail: NO_ENABLED_PRINTERS_DETAIL }
      : legacyLoaded && migrationFailed && derived.color !== "red"
        ? { ...derived, detail: LEGACY_FAILED_DETAIL }
        : derived;
    const warnings = powerWarnings({ onBattery: power.onBattery=== true });
    if (scanWarning) warnings.push(scanWarning);
    if (power.asleep) warnings.push(ASLEEP_WARNING);
    if (power.locked) warnings.push(LOCKED_WARNING);
    const backlogWarning = backlogMonitor.update(relay?.counts ?? null);
    if (backlogWarning) warnings.push(backlogWarning);
    return {
      ...(isWindows ? { platform: "win32" as const } : {}),
      version: deps.version,
      status,
      fiveState: noEnabledPrinters ? "Waiting" : fiveStateResult.state,
      recoveryAction: noEnabledPrinters ? NO_ENABLED_PRINTERS_RECOVERY : fiveStateResult.recoveryAction,
      enrolled,
      label: current.label,
      printerName: enrolled ? current.printerName : null,
      campusId: enrolled ? current.campusId : null,
      paused,
      openAtLogin: current.openAtLogin ?? true,
      cutLabels: current.cutLabels,
      channel: current.channel,
      update,
      updateCheckedAt,
      recentJobs: recentJobs(relay),
      setupStep,
      printer: scan,
      printerPresence,
      legacyRelayLoaded: legacyLoaded,
      warnings,
    };
  };

  function emit() {
    const next = snapshot();
    for (const listener of listeners) listener(next);
  }

  function updatePower() {
    // After shutdown the hold is released for good: a status event from a send that was still
    // finishing must not take it again while the app quits.
    if (shuttingDown) return;
    deps.power.update({ printerAttached, lastJobAt: supervisorState.relay?.lastJobAt ?? null });
  }

  /** A new code that did not work while pairing again: the old pairing carries on and the window goes back to status. */
  function leaveRepairAfterFailure(): boolean {
    if (!reenrolling) return false;
    reenrolling = false;
    setupStep = null;
    emit();
    return true;
  }

  const setStep = (step: SetupStep | null) => {
    const previous = setupStep;
    setupStep = step;
    if (step === null) reenrolling = false;
    if (step === null && previous !== null) {
      // Setup closes without a successful enrollment keeping the conflict it reported.
      inUseElsewhere = false;
      void prefs.update({ setupComplete: true }).catch(() => undefined);
      deps.ui.closeSetupWindow();
    }
  };

  /** The last move off the old relay failed. The relay stays blocked and this is shown until one succeeds. */
  let migrationFailed = false;
  let migrating: Promise<MigrateLegacyResult> | null = null;
  let shuttingDown = false;
  let revoking = false;
  async function handleRevoked() {
    // The relay can report the revocation more than once while this is still saving.
    if (revoking || prefs.get().revoked) return;
    revoking = true;
    nameGeneration++;
    cloudPrinterIds = [];
    log("warn", "cloud", "the cloud rejected this laptop's credentials");
    await prefs.update({ revoked: true }).catch(() => undefined);
    enrolled = false;
    // The token is dead: do not keep it, and stop the relay asking with it.
    await secrets.clear().catch(() => undefined);
    await supervisor.stop();
    // A relay stopped by revocation may not have reconciled its spool, so an earlier "complete" must not clear the install gate.
    lastReconciliation = "pending";
    reenrolling = false;
    if (setupStep !== null) setupStep = "code";
    revoking = false;
    emit();
  }

  /** The saved pairing a rename is sent with. Null when this laptop is not enrolled or was revoked. */
  async function pairing(): Promise<StoredCredentials | null> {
    if (!enrolled || prefs.get().revoked) return null;
    return secrets.load().catch(() => null);
  }

  async function syncCloudNames(): Promise<void> {
    if (!deps.readCloudNames || renamesInFlight || !enrolled) return;
    const generation = ++nameGeneration;
    const credentials = await pairing();
    if (!credentials || generation !== nameGeneration || renamesInFlight) return;
    const outcome = await deps.readCloudNames({ apiUrl, credentials }).catch(() => ({ ok: false, reason: "unreachable" } as const));
    const current = await pairing();
    if (generation !== nameGeneration || renamesInFlight || !current || current.relayId !== credentials.relayId || current.token !== credentials.token) return;
    if (!outcome.ok) {
      if (outcome.reason === "revoked") await handleRevoked();
      return;
    }
    cloudPrinterIds = outcome.printers.map((printer) => printer.id);
    const printerId = cloudPrinterIds[0];
    const printer = outcome.printers.find((item) => item.id === printerId);
    const printerName = printer?.name ?? null;
    // Written only on a change: this read repeats every few minutes and usually changes nothing.
    if (prefs.get().label !== outcome.label || prefs.get().printerName !== printerName) {
      await prefs.update({ label: outcome.label, printerName }).catch(() => undefined);
    }
    emit();
    // On Windows the cut setting belongs to the printer whose serial this laptop verified. With no listed printer carrying that serial, nothing is applied.
    const paired = prefs.get().pairedUsbSerial;
    const cutPrinter = isWindows ? outcome.printers.find((item) => paired !== null && item.usbSerial === paired) : printer;
    await applyCutMode(cutPrinter?.cutLabels);
  }

  /**
   * Sends the cut mode RSVP asks for when it differs from the mode last sent to this queue. Runs on each
   * config read. It never sends during a label or a printer setup, and a failed send waits for the next read.
   */
  async function applyCutMode(cutLabels: boolean | undefined): Promise<void> {
    // Absent: an older RSVP that does not say, so nothing changes.
    if (cutLabels === undefined) return;
    if (!enrolled || prefs.get().revoked || shuttingDown || settingUp || supervisor.jobInFlight()) return;
    // Only a ready queue from a clean listing. CUPS takes jobs for a disabled queue and holds them, and a failed listing leaves the last queue stale.
    const queue = scan.kind === "found" && scan.queue === "ready" && !scanFailed ? queueForRelay() : null;
    if (!queue || prefs.get().appliedCutModes[queue] === cutLabels) return;
    const result = await deps.printerSetup.applyMode(queue, cutLabels);
    if (!result.ok) {
      log("warn", "printer-setup", `label cut mode not applied: ${result.reason === "failed" ? `failed at ${result.step}` : result.reason}`);
      return;
    }
    log("info", "printer-setup", `label cut mode applied: ${cutLabels ? "cutter" : "tear-off"}`);
    await prefs.update({ cutLabels, appliedCutModes: withCutMode(prefs.get().appliedCutModes, queue, cutLabels) }).catch(() => undefined);
    emit();
  }

  /** Sends one rename and mirrors the name the cloud stored. A rejected token revokes the laptop, as any other call does. */
  async function renameCloud(request: RelayRenameRequest, credentials: StoredCredentials): Promise<RenameResult> {
    const outcome = await deps.rename(request, { apiUrl, credentials });
    if (!outcome.ok) {
      if (outcome.reason === "revoked") await handleRevoked();
      return { ok: false, reason: outcome.reason };
    }
    if ("label" in request) await prefs.update({ label: outcome.label }).catch(() => undefined);
    else if (outcome.printerName) await prefs.update({ printerName: outcome.printerName }).catch(() => undefined);
    emit();
    return { ok: true };
  }

  async function withRename<T>(action: () => Promise<T>): Promise<T> {
    nameGeneration++;
    renamesInFlight++;
    try {
      return await action();
    } finally {
      renamesInFlight--;
    }
  }

  async function runScan(): Promise<void> {
    const outcome = await printers.scan(prefs.get().selectedPrinterId);
    scan = outcome.scan;
    scanFailed = outcome.listFailed;
    scanWarning = outcome.listFailed ? outcome.failureWarning ?? null : outcome.scan.kind === "none" ? outcome.scan.notice ?? null : null;
    if (outcome.scan.kind === "found") {
      printerPresence = printerPresenceReducer(printerPresence, {
        type: "printer_found",
        seenAt: new Date().toISOString(),
      });
    } else if (outcome.listFailed) {
      printerPresence = printerPresenceReducer(printerPresence, { type: "listing_failed" });
    } else {
      printerPresence = printerPresenceReducer(printerPresence, {
        type: "printer_absent",
      });
    }
    // A failed listing says nothing about the queue, so the last answer stands.
    if (!outcome.listFailed || isWindows) liveQueue = outcome.listFailed ? null : outcome.queue;

    const patch: { selectedPrinterId?: string; queue?: string | null } = {};
    if (outcome.scan.kind === "found" && outcome.scan.selectedId && outcome.scan.selectedId !== prefs.get().selectedPrinterId) {
      patch.selectedPrinterId = outcome.scan.selectedId;
    }
    // The printer is here: its ready queue is the one to remember, and no ready queue means the
    // remembered one is stale, so forget it.
    if (outcome.scan.kind === "found" && outcome.queue !== prefs.get().queue) patch.queue = outcome.queue;
    if (Object.keys(patch).length > 0) await prefs.update(patch).catch(() => undefined);

    // A found printer is authoritative even if its queue could not be listed. An empty failed listing says nothing.
    if (outcome.scan.kind === "found" || !outcome.listFailed) {
      const attached = isWindows
        ? outcome.scan.kind === "found" && outcome.scan.queue === "ready" && !!outcome.scan.selectedId &&
          (!enrolled || (!!prefs.get().pairedUsbSerial && selectedDevice()?.usbSerial === prefs.get().pairedUsbSerial))
        : outcome.scan.kind === "found";
      if (!attached) {
        inUseElsewhere = false;
      }
      if (attached !== printerAttached) {
        printerAttached = attached;
        supervisor.setPrinterAttached(attached);
      }
    }
    updatePower();

    // A successful scan says what the selected printer's queue is now. The running relay keeps the
    // queue it started with, and that name may now belong to another printer, so make them agree.
    if ((isWindows || (!outcome.listFailed && outcome.scan.kind === "found")) && !shuttingDown && enrolled) {
      const active = ["starting", "running", "restarting"].includes(supervisorState.phase);
      if (active && !queueForRelay()) {
        log("warn", "printer", "the printer has no ready queue; stopping the relay until it does");
        relayHeldForQueue = true;
        await supervisor.stop();
      } else if (active && queueForRelay() !== startedQueue) {
        log("info", "printer", "the printer's queue changed; restarting the relay");
        await restartRelay();
      }
    }

    // The relay could not start without a queue, or was held until it had one; it can now.
    const waitingForQueue =
      relayHeldForQueue || (supervisorState.phase === "blocked" && supervisorState.blockedReason === "no_queue");
    if (!shuttingDown && !settingUp && enrolled && waitingForQueue && queueForRelay()) {
      await supervisor.start();
    }
    emit();
  }

  function scanOnce(): Promise<void> {
    scanning ??= runScan()
      .catch((error) => log("warn", "printer", `scan failed: ${error instanceof Error ? error.name : "error"}`))
      .finally(() => {
        scanning = null;
      });
    return scanning;
  }

  /** A scan that starts after this call: one already running may have begun before a change. */
  async function freshScan(): Promise<void> {
    await scanning;
    await scanOnce();
  }

  /** A failed move counts as "still loaded" until one succeeds, even if launchd no longer lists the label. */
  async function refreshLegacy() {
    legacyLoaded = (await legacy.detect()).loaded || migrationFailed;
  }

  const flowContext = () => ({
    legacyLoaded,
    step: setupStep,
    printerReady: printerReady(scan),
    // Pairing again must not skip the code step because the old pairing is still saved.
    enrolled: enrolled && !reenrolling,
    revoked: prefs.get().revoked,
    cloudOk: supervisorState.relay?.cloud === "ok",
    testPrintConfirmed,
  });

  // Runs one setup with the mode the caller picked, so the result can name the mode that was sent.
  async function setUpPrinter(cutLabels: boolean): Promise<PrinterSetupResult> {
    // Claimed before any await, so a second call sees it and spawns nothing.
    if (settingUp) return { ok: false, reason: "busy" };
    // Only a ready queue bound to the attached printer from a scan that listed cleanly. A disabled
    // queue, a failed listing (liveQueue is then stale) or no printer all mean there is nothing to send to.
    // On Windows the queue must also pass the relay's paired-serial check, so setup never reaches another Zebra.
    const queue = scan.kind === "found" && scan.queue === "ready" && !scanFailed && (!isWindows || queueForRelay() === liveQueue) ? liveQueue : null;
    if (!queue) return report(await deps.printerSetup.run(null, cutLabels));
    settingUp = true;
    resumeAfterSetup ||= ["starting", "running", "restarting"].includes(supervisorState.phase);
    let deferred = false;
    try {
      // The relay prints to this same queue, and a label job between the three setup jobs would
      // land mid-sequence. Stop it first and wait until it has really exited.
      const stopped = await supervisor.stop();
      if (stopped === "abandoned" || supervisor.jobInFlight()) {
        // A label is still being written and the relay is left to finish. Nothing was sent.
        // The relay comes back once that child has exited, not before.
        deferred = true;
        void supervisor.settled().then(resumeRelay);
        return report({ ok: false, reason: "busy" });
      }
      await supervisor.settled();
      const result = await deps.printerSetup.run(queue, cutLabels);
      // The printer now holds the mode setup sent. After a failure its mode is unknown, so the record is forgotten and the next read sends RSVP's mode again.
      if (result.ok) await prefs.update({ appliedCutModes: withCutMode(prefs.get().appliedCutModes, queue, cutLabels) }).catch(() => undefined);
      else if (result.reason === "failed") await prefs.update({ appliedCutModes: withCutMode(prefs.get().appliedCutModes, queue, null) }).catch(() => undefined);
      return report(result);
    } finally {
      settingUp = false;
      if (!deferred && resumeAfterSetup) await resumeRelay();
    }
  }

  const controller: AppController = {
    async initialize() {
      const loaded = await prefs.load();   if (loaded.openAtLogin === null) {
        // First run: open at login unless the volunteer turns it off.
        await prefs.update({ openAtLogin: true }).catch(() => undefined);
        deps.applyOpenAtLogin(true);
      } else if (isWindows) {
        // Re-register the saved choice each launch, so a login item from an older build gains the login argument.
        deps.applyOpenAtLogin(loaded.openAtLogin, { keepApproval: true });
      }
      enrolled = (await secrets.load()) !== null && !prefs.get().revoked;
      pairingKnown = true;
      await refreshLegacy();
      setupStep = initialStep({ enrolled, revoked: prefs.get().revoked, setupComplete: prefs.get().setupComplete });
      await scanOnce();
      if (enrolled) await supervisor.start();
      scanTimer ??= timers.setInterval(() => void scanOnce(), SCAN_INTERVAL_MS);
      configTimer ??= timers.setInterval(() => void syncCloudNames(), CONFIG_POLL_MS);
      emit();
    },

    snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async scanPrinters() {
      await scanOnce();
      return snapshot();
    },

    async selectPrinter(deviceId) {
      if (scan.kind === "found" && scan.devices.some((device) => device.id === deviceId)) {
        inUseElsewhere = false;
        await prefs.update({ selectedPrinterId: deviceId }).catch(() => undefined);
        await scanOnce();
      }
      return snapshot();
    },

    async setUpPrinter() {
      const device = selectedDevice();
      if (!device) return { ok: false, reason: "failed" };
      const outcome = await printers.setUp(device);
      await scanOnce();
      if (!outcome.ok) return { ok: false, reason: outcome.reason };
      return { ok: true };
    },

    openPrinterSettings: () => deps.ui.openPrinterSettings(),

    enroll(code) {
      if (enrolling) return enrolling;
      enrolling = (async (): Promise<EnrollResult> => {
        if (!isEnrollmentCode(code)) {
          log("warn", "enroll", "enrollment failed: invalid_code (not six digits)");
          return { ok: false, reason: "invalid_code" };
        }
        // The printer may have been unplugged since the last scan.
        await freshScan();
        const usbSerial = selectedDevice()?.usbSerial ?? null;
        if (!isUsableUsbSerial(usbSerial)) {
          log("warn", "enroll", "enrollment not sent: printer_not_found, printer serial missing");
          // Back to the plug-in step; the code can be entered again once the printer is seen.
          if (leaveRepairAfterFailure()) {
            // Pairing again: nothing was sent, so the old pairing carries on and the window goes back to status.
          } else if (setupStep === "code") {
            setupStep = "printer";
            emit();
          }
          return { ok: false, reason: "printer_not_found" };
        }
        const outcome = await deps.enroll({
          apiUrl,
          code,
          usbSerial,
          appVersion: deps.version,
          osVersion: deps.osVersion,
        });
        if (!outcome.ok) {
          const wasReenrolling = leaveRepairAfterFailure();
          // Never the code, the token or the serial: only whether a serial was there.
          const status = outcome.status === undefined ? "" : ` (HTTP ${outcome.status})`;
          const detail = outcome.reason === "printer_conflict" ? ` (${outcome.conflict})` : "";
          log("warn", "enroll", `enrollment failed: ${outcome.reason}${detail}${status}, printer serial ${usbSerial ? "present" : "missing"}`);
          if (outcome.reason === "printer_conflict" && outcome.conflict === "serial_in_use") {
            // While pairing again the old pairing still prints: the conflict is shown on the code screen only.
            if (!wasReenrolling) inUseElsewhere = true;
            emit();
          }
          return outcome.reason === "printer_conflict"
            ? { ok: false, reason: outcome.reason, conflict: outcome.conflict }
            : { ok: false, reason: outcome.reason };
        }
        nameGeneration++;
        cloudPrinterIds = [];
        try {
          await secrets.save({ relayId: outcome.credentials.relayId, token: outcome.credentials.token });
        } catch (error) {
          // The token is not kept anywhere, so enrolling cannot finish. The error never carries it.
          log("error", "enroll", `could not save credentials: ${error instanceof Error ? error.name : "error"}`);
          return { ok: false, reason: "disabled" };
        }
        const { label, printer } = outcome.credentials;
        const previousSerial = prefs.get().pairedUsbSerial;
        // A revoked laptop that pairs again starts with `revoked: true` on disk: if that is not overwritten, the next start is not paired.
        const wasRevoked = prefs.get().revoked === true;
        // The record is cleared: a printer that replaced the old one may hold a different mode on the same queue.
        await prefs.update({ label, printerName: printer?.name ?? null, campusId: printer?.campusId ?? null, revoked: false, appliedCutModes: {}, ...(isWindows ? { pairedUsbSerial: usbSerial } : {}) }).catch(() => {
          // The new values are kept in memory, so printing goes on now; only what loads after a restart is wrong.
          log("warn", "enroll", isWindows && previousSerial !== usbSerial
            ? "could not save the paired printer serial; printing works until Favor Printer restarts, then stays off until this laptop is paired again"
            : wasRevoked
              ? "could not save the new pairing; printing works until Favor Printer restarts, then stays off until this laptop is paired again"
              : "could not save the pairing details (label, printer name); printing is not affected");
        });
        log("info", "enroll", "enrolled this laptop");
        enrolled = true;
        reenrolling = false;
        inUseElsewhere = false;
        testPrintConfirmed = false;
        setupStep = "connected";
        await restartRelay();
        emit();
        return { ok: true };
      })().finally(() => {
        enrolling = null;
      });
      return enrolling;
    },

    async renameLaptop(label) {
      const name = label.trim();
      if (!name) return { ok: false, reason: "invalid_name" };
      return withRename(async () => {
        const credentials = await pairing();
        if (!credentials) return { ok: false, reason: "not_enrolled" };
        return renameCloud({ label: name }, credentials);
      });
    },

    async renamePrinter(name) {
      const trimmed = name.trim();
      if (!trimmed) return { ok: false, reason: "invalid_name" };
      return withRename(async () => {
        const credentials = await pairing();
        if (!credentials) return { ok: false, reason: "not_enrolled" };     const printerId = cloudPrinterIds[0] ?? supervisorState.relay?.printerIds[0];
        if (!printerId) return { ok: false, reason: "printer_not_ready" };
        return renameCloud({ printerId, name: trimmed }, credentials);
      });
    },

    async requestTestPrint() {
      if (paused) return { ok: false, reason: "paused" };
      const relay = supervisorState.relay;
      const printerId = relay?.printerIds[0];
      if (!relay || !printerId) return { ok: false, reason: "no_printer" };
      const reply = await supervisor.testPrint(printerId);
      if (reply.ok) return { ok: true };
      switch (reply.error) {
        case "paused":
          return { ok: false, reason: "paused" };
        case "busy":
          return { ok: false, reason: "busy" };
        case "unknown_printer":
          return { ok: false, reason: "no_printer" };
        case "printer_unavailable":
          return { ok: false, reason: "printer_not_ready" };
        default:
          return { ok: false, reason: "failed" };
      }
    },

    async confirmTestPrint(labelCameOut) {
      testPrintConfirmed = labelCameOut;
      emit();
    },

    async configurePrinter() {
      // The window's confirm step sends the mode the setting has when the volunteer confirms.
      return setUpPrinter(prefs.get().cutLabels);
    },

    async setupPrinterFromMenu() {
      // The answer to the dialog is the mode that gets sent, whatever the saved setting says. Cancel changes nothing.
      const cutLabels = await deps.ui.confirmPrinterSetup();
      if (cutLabels === null) return;
      // Saving is best effort: the chosen mode is sent even when the save fails.
      await controller.setCutLabels(cutLabels).catch((error: unknown) =>
        log("warn", "printer-setup", `could not save cut labels: ${error instanceof Error ? error.name : "error"}`),
      );
      deps.ui.showPrinterSetupResult(await setUpPrinter(cutLabels), cutLabels);
    },

    async testPrintFromMenu() {
      const result = await controller.requestTestPrint();
      if (!result.ok) {
        deps.ui.showSetupWindow();
        return;
      }
      await controller.confirmTestPrint(await deps.ui.askLabelCameOut());
    },

    async setPaused(next) {
      paused = next;
      if (next) supervisor.pause();
      else supervisor.resume();
      emit();
    },

    async setOpenAtLogin(enabled) {
      await prefs.update({ openAtLogin: enabled });
      deps.applyOpenAtLogin(enabled);
      emit();
    },

    async setCutLabels(enabled) {
      // Memory changes even when the save fails, so the snapshot goes out either way: the window shows what setup will send.
      try {
        await prefs.update({ cutLabels: enabled });
      } finally {
        emit();
      }
    },

    async setChannel(channel) {
      if (!isUpdateChannel(channel)) return;
      await prefs.update({ channel });
      emit();
      await deps.updates.setChannel(channel);
    },

    migrateLegacyRelay() {
      if (migrating) return migrating;
      migrating = (async (): Promise<MigrateLegacyResult> => {
        // Nothing to move: do not run launchctl for no reason.
        if (!legacyLoaded) return { ok: true };

        let result: MigrateLegacyResult;
        try {
          result = await legacy.migrate();
          // Trust launchd, not the exit codes: the label must really be gone before anything else happens.
          legacyLoaded = (await legacy.detect()).loaded;
          if (result.ok && legacyLoaded) result = { ok: false, reason: "bootout_failed" };
        } catch (error) {
          log("error", "legacy", `could not move off the old relay: ${error instanceof Error ? error.name : "error"}`);
          result = { ok: false, reason: "bootout_failed" };
        }

        migrationFailed = !result.ok;
        // Fail closed: after any failure the old relay counts as still running, so ours stays blocked.
        if (!result.ok) legacyLoaded = true;
        else if (enrolled && !prefs.get().revoked && !settingUp) await supervisor.start();
        emit();
        return result;
      })().finally(() => {
        migrating = null;
      });
      return migrating;
    },

    async advance() {
      // Leaving the printer step needs a fresh look: the printer may have been unplugged since the last scan.
      if (setupStep === "printer") await freshScan();
      const next = advanceStep(flowContext());
      if (next === "printer") await scanOnce();
      setStep(next);
      emit();
      return snapshot();
    },

    beginReenroll() {
      // A swap, not a teardown: the saved pairing and the relay stay as they are until a new code is accepted.
      inUseElsewhere = false;
      reenrolling = enrolled && !prefs.get().revoked;
      setupStep = "code";
      emit();
      deps.ui.showSetupWindow();
    },

    cancelReenroll() {
      if (reenrolling) {
        reenrolling = false;
        setupStep = null;
        emit();
      }
      return snapshot();
    },

    openSetup() {
      // Reopening after leaving the code screen starts from the status screen, not from a half-finished re-pair.
      if (reenrolling) controller.cancelReenroll();
      controller.showSetup();
    },

    showSetup() {
      deps.ui.showSetupWindow();
      void syncCloudNames();
    },

    setUpdateState(state) {
      update = state;
      emit();
    },

    setUpdateCheckedAt(checkedAt) {
      updateCheckedAt = checkedAt;
      emit();
    },

    setUpdateStatus(status) {
      supervisor.setUpdateStatus(status);
    },

    setPowerContext(context) {
      power = { ...power, ...context };
      emit();
    },

    async refresh() {
      await refreshLegacy();
      await scanOnce();
      await syncCloudNames();
      emit();
    },

    async shutdown() {
      shuttingDown = true;
      // An exit or a bare stopped acknowledgement must not reuse pre-shutdown completion.
      lastReconciliation = "pending";
      if (scanTimer !== null) timers.clearInterval(scanTimer);
      scanTimer = null;
      if (configTimer !== null) timers.clearInterval(configTimer);
      configTimer = null;
      deps.power.dispose();
      const outcome = await supervisor.stop();
      return { outcome, jobInFlight: supervisor.jobInFlight() };
    },

    jobInFlight: () => supervisor.jobInFlight(),

    pendingEntries() {
      if (!lastRelayCounts) return 0;
      const { claimed, sent, failed, ambiguous } = lastRelayCounts;
      return Math.max(0, claimed - sent - failed - ambiguous);
    },

    reconciliationState: () => lastReconciliation,

    settled: () => supervisor.settled(),

    noRelayEmptySpool() {
      const unpaired = !enrolled || prefs.get().revoked;
      return pairingKnown && unpaired && enrolling === null && !supervisor.running() && spoolAbsentOrEmpty(relaySpoolDir(deps.appSupportDir));
    },
  };
  // The update policy reads this gate fresh at each quit decision.
  deps.updates.setNoRelayEmptySpool(() => controller.noRelayEmptySpool());
  return controller;
}
