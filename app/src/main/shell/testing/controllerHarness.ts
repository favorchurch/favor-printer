/** Builds an `AppController` out of fakes, with the real supervisor and prefs store. Used by tests only. */

import { vi } from "vitest";

import type { PrinterDevice, PrinterSetupResult, QueueState } from "../../../shared";
import type { RelayRenameRequest } from "../../../../../vendor/relay/protocol";
import {
  createPowerController,
  type EnrollOutcome,
  type PrinterService,
  type PrinterSetup,
  type RenameCloudOutcome,
  type CloudNamesOutcome,
  type ScanOutcome,
  type SetUpOutcome,
  type StoredCredentials,
} from "../../services";
import { createFakeTimers } from "../../services/testing/fakes";
import { createAppController, type ControllerDeps } from "../controller";
import { createPrefsStore, type Prefs } from "../prefs";
import { createRelaySupervisor } from "../supervisor";
import { createForkHarness } from "./fakeChild";

export const DEVICE: PrinterDevice = {
  id: "usb://Zebra%20Technologies/ZTC%20ZD421?serial=S1",
  deviceUri: "usb://Zebra%20Technologies/ZTC%20ZD421?serial=S1",
  usbSerial: "S1",
  model: "ZD421",
};

export const NO_PRINTER: ScanOutcome = { scan: { kind: "none" }, queue: null, listFailed: false };
export const LIST_FAILED: ScanOutcome = { scan: { kind: "none" }, queue: null, listFailed: true };

export function foundPrinter(queue: QueueState = "ready", queueName = "Favor_S1"): ScanOutcome {
  return {
    scan: { kind: "found", devices: [DEVICE], selectedId: DEVICE.id, queue },
    queue: queue === "ready" ? queueName : null,
    listFailed: false,
  };
}

export const CREDENTIALS: StoredCredentials = { relayId: "relay-1", token: "tok-secret-value" };

export function memoryPrefsFs(initial?: Partial<Prefs>, options: { failWrites?: boolean } = {}) {
  let content: string | null = initial ? JSON.stringify(initial) : null;
  return {
    fs: {
      read: async () => content,
      write: async (_file: string, data: string) => {
        if (options.failWrites) throw new Error("disk full");
        content = data;
      },
    },
    saved: (): Partial<Prefs> | null => (content === null ? null : (JSON.parse(content) as Partial<Prefs>)),
  };
}

export type HarnessOptions = {
  platform?: NodeJS.Platform;
  windowsScriptPath?: string;
  prefs?: Partial<Prefs>;
  /** Every save of the prefs file fails, as on a full or read-only disk. */
  failPrefsWrites?: boolean;
  credentials?: StoredCredentials | null;
  scan?: ScanOutcome;
  legacyLoaded?: boolean;
  /** How the fake launchd answers a move: `ok`, a failing step, `still_loaded` (exit 0 but the label stays), or `throws`. */
  /** Use the real power controller against a fake blocker and clock, instead of a spy. */
  realPower?: boolean;
  migrate?: "ok" | "bootout_failed" | "disable_failed" | "still_loaded" | "throws";
  enroll?: () => Promise<EnrollOutcome>;
  setUp?: () => Promise<SetUpOutcome>;
  /** Answers a rename. The default echoes the name the cloud was sent, as RSVP does. */
  rename?: (request: RelayRenameRequest) => Promise<RenameCloudOutcome>;
  readCloudNames?: () => Promise<CloudNamesOutcome>;
  /** Replaces the fake printer setup, so a test can run the real senders against a fake runner. The returned `printerSetup` stays the fake. */
  printerSetup?: PrinterSetup;
  /** Defaults to a folder that does not exist, so no spool is seen. */
  appSupportDir?: string;
  /** A real update policy, so the controller's install-on-quit gate can be observed. Defaults to a stub. */
  updates?: ControllerDeps["updates"];
};

export function createControllerHarness(options: HarnessOptions = {}) {
  const prefsFs = memoryPrefsFs(options.prefs, { failWrites: options.failPrefsWrites });
  const prefs = createPrefsStore({ file: "/prefs.json", fs: prefsFs.fs });
  let credentials = options.credentials ?? null;
  const secrets = {
    load: vi.fn(async () => credentials),
    save: vi.fn(async (next: StoredCredentials) => {
      credentials = next;
    }),
    clear: vi.fn(async () => {
      credentials = null;
    }),
  };

  let legacyLoaded = options.legacyLoaded ?? false;
  const migrateMode = { current: options.migrate ?? "ok" };
  let legacyFailure: "bootout_failed" | "disable_failed" | null = null;
  const events: string[] = [];
  /** Mirrors services/legacyRelay.ts: a failed move blocks the relay until a move succeeds. */
  const legacy = {
    detect: vi.fn(async () => {
      events.push("detect");
      return { plistPresent: legacyLoaded, loaded: legacyLoaded };
    }),
    migrate: vi.fn(async () => {
      events.push("migrate");
      const mode = migrateMode.current;
      if (mode === "throws") throw new Error("launchctl exploded");
      if (mode === "bootout_failed" || mode === "disable_failed") {
        legacyFailure = mode;
        return { ok: false, reason: mode } as const;
      }
      legacyFailure = null;
      if (mode === "ok") legacyLoaded = false;
      return { ok: true } as const;
    }),
    canStartRelay: vi.fn(async () => {
      events.push("canStart");
      if (legacyFailure) return { allowed: false, reason: legacyFailure } as const;
      return legacyLoaded ? ({ allowed: false, reason: "legacy_loaded" } as const) : ({ allowed: true } as const);
    }),
  };
  const setLegacyLoaded = (value: boolean) => {
    legacyLoaded = value;
  };

  const state = { scan: options.scan ?? NO_PRINTER };
  const printers: PrinterService = {
    scan: vi.fn(async () => state.scan),
    setUp: vi.fn(options.setUp ?? (async () => ({ ok: true, queue: "Favor_S1" }) as SetUpOutcome)),
  };

  const printerSetup = {
    run: vi.fn(async (_queue: string | null, _cutLabels: boolean): Promise<PrinterSetupResult> => ({ ok: true })),
    applyMode: vi.fn(async (_queue: string, _cutLabels: boolean): Promise<PrinterSetupResult> => ({ ok: true })),
  };

  const enroll = vi.fn(
    options.enroll ?? (async () => ({ ok: true, credentials: { ...CREDENTIALS, label: "Front desk", printer: { name: "Lobby Zebra", campusId: 7 } } }) as EnrollOutcome),
  );

  const rename = vi.fn(
    options.rename ??
      (async (request: RelayRenameRequest): Promise<RenameCloudOutcome> =>
        "label" in request ? { ok: true, label: request.label, printerName: null } : { ok: true, label: null, printerName: request.name }),
  );

  const forks = createForkHarness();
  const origFork = forks.fork;
  forks.fork = () => {
    events.push("fork");
    return origFork();
  };
  const timers = createFakeTimers();
  const clock = { now: new Date("2026-10-04T01:00:00.000Z") };
  const blocker = {
    nextId: 1,
    active: new Set<number>(),
    start: vi.fn((_type: "prevent-app-suspension") => {
      const id = blocker.nextId++;
      blocker.active.add(id);
      return id;
    }),
    stop: vi.fn((id: number) => void blocker.active.delete(id)),
  };
  const spyPower = { update: vi.fn(), dispose: vi.fn() };
  const power = options.realPower ? createPowerController({ blocker, now: () => clock.now, timers: timers.timers }) : spyPower;
  const updates = options.updates ?? {
    setChannel: vi.fn(async () => undefined),
    checkNow: vi.fn(async () => undefined),
    setNoRelayEmptySpool: vi.fn(),
  };
  const ui = {
    showSetupWindow: vi.fn(),
    closeSetupWindow: vi.fn(),
    askLabelCameOut: vi.fn(async () => true),
    confirmPrinterSetup: vi.fn(async (): Promise<boolean | null> => true),
    showPrinterSetupResult: vi.fn(),
    openPrinterSettings: vi.fn(async () => undefined),
  };
  const applyOpenAtLogin = vi.fn();
  const logLines: string[] = [];

  const deps: ControllerDeps = {
    version: "0.1.0",
    osVersion: options.platform === "win32" ? "Windows 11" : "macOS 15",
    platform: options.platform,
    windowsScriptPath: options.windowsScriptPath,
    appSupportDir: options.appSupportDir ?? "/Users/v/Library/Application Support/Favor Printer",
    prefs,
    secrets,
    printers,
    printerSetup: options.printerSetup ?? printerSetup,
    legacy,
    enroll,
    rename,
    readCloudNames: options.readCloudNames,
    createSupervisor: (hooks) =>
      createRelaySupervisor({
        fork: forks.fork,
        log: deps.log,
        timers: timers.timers,
        tuning: { stopWaitMs: 100, inFlightCeilingMs: 300, testPrintTimeoutMs: 700, healthyAfterMs: 5_000 },
        ...hooks,
      }),
    power,
    updates,
    ui,
    applyOpenAtLogin,
    log: (level, scope, message) => void logLines.push(`${level} ${scope} ${message}`),
    timers: timers.timers,
  };
  let supervisorPhase = "idle";
  const controller = createAppController({
    ...deps,
    createSupervisor: (hooks) =>
      deps.createSupervisor({
        ...hooks,
        onChange: (state) => {
          supervisorPhase = state.phase;
          hooks.onChange(state);
        },
      }),
  });

  return {
    blocker,
    clock,
    migrateMode,
    setLegacyLoaded,
    events,
    supervisorPhase: () => supervisorPhase, controller, prefsFs, prefs, secrets, legacy, printers, printerSetup, state, enroll, rename, forks, timers, power: spyPower, updates, ui, applyOpenAtLogin, logLines };
}

export type ControllerHarness = ReturnType<typeof createControllerHarness>;
