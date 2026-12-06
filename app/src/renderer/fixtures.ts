/**
 * Fixture states for `index.html?state=<name>`, served by `pnpm preview:renderer`
 * with no Electron around. The page falls back to a small in-memory API so every
 * screen can be opened and clicked through. Nothing here is real data.
 */

import {
  NO_ENABLED_PRINTERS_DETAIL,
  NO_ENABLED_PRINTERS_HEADLINE,
  NO_ENABLED_PRINTERS_RECOVERY,
  type AppSnapshot,
  type FavorPrinterApi,
  type PrinterDevice,
  type SetupStep,
} from "../shared";
import type { LocalState } from "./model";

const ZD421: PrinterDevice = {
  id: "usb://Zebra%20Technologies/ZTC%20ZD421-203dpi%20ZPL?serial=D2J190800123",
  deviceUri: "usb://Zebra%20Technologies/ZTC%20ZD421-203dpi%20ZPL?serial=D2J190800123",
  usbSerial: "D2J190800123",
  model: "ZD421-203dpi ZPL",
};
const GK420: PrinterDevice = {
  id: "usb://Zebra%20Technologies/ZTC%20GK420d?serial=50J123456789",
  deviceUri: "usb://Zebra%20Technologies/ZTC%20GK420d?serial=50J123456789",
  usbSerial: "50J123456789",
  model: "GK420d",
};

const base: AppSnapshot = {
  version: "0.1.0",
  status: { color: "amber", headline: "Not set up yet", detail: "Enter the six-digit code from an admin." },
  enrolled: false,
  label: null,
  printerName: null,
  campusId: null,
  paused: false,
  openAtLogin: true,
  cutLabels: false,
  channel: "stable",
  update: { kind: "idle" },
  updateCheckedAt: null,
  recentJobs: { sent: 0, failed: 0, ambiguous: 0 },
  setupStep: "welcome",
  printer: { kind: "none" },
  legacyRelayLoaded: false,
  warnings: ["Keep the lid open while printing. Closing the lid can stop labels from printing."],
};

/** A fixed time, so the status window and its screenshots read the same on every run. */
const CHECKED_AT = "2026-11-24T15:42:00.000Z";

const ready: AppSnapshot["status"] = { color: "green", headline: "Connected", detail: null };

const LEGACY_STATUS: AppSnapshot["status"] = {
  color: "amber",
  headline: "The old print relay is still running",
  detail: "Move to Favor Printer to start printing.",
};

const withStep = (setupStep: SetupStep | null, patch: Partial<AppSnapshot> = {}): AppSnapshot => ({ ...base, setupStep, ...patch });

export const FIXTURE_NAMES = [
  "default",
  "no-printer",
  "several-printers",
  "queue-fallback",
  "enter-code",
  "repair-code",
  "invalid-code",
  "connected",
  "test-print-confirm",
  "done",
  "revoked",
  "legacy-relay",
  "legacy-confirm",
  "legacy-failed",
  "status",
  "setup-printer-confirm",
  "setup-printer-running",
  "setup-printer-done",
  "setup-printer-failed",
  "unplugged",
  "waiting",
  "in-use-elsewhere",
  "no-enabled-printers",
  "reenroll-confirm",
  "backlog-warning",
  "update-available",
  "update-ready",
  "update-error",
] as const;
export type FixtureName = (typeof FIXTURE_NAMES)[number];

export type Fixture = {
  snapshot: AppSnapshot;
  local?: Partial<LocalState>;
  /** The mock API refuses to turn the old relay off, so the failure state can be walked through. */
  failMigration?: boolean;
};

/** Short names a capture script is likely to use, mapped to the fixture they mean. */
const ALIASES: Record<string, FixtureName> = {
  welcome: "default",
  noprinter: "no-printer",
  several: "several-printers",
  fallback: "queue-fallback",
  code: "enter-code",
  invalid: "invalid-code",
  test: "test-print-confirm",
  "test-print": "test-print-confirm",
  legacy: "legacy-relay",
  migrate: "legacy-relay",
};

/** `?state=x`, `#state=x` or `#x`. */
export function stateFromLocation(search: string, hash: string): string | null {
  const fromQuery = new URLSearchParams(search).get("state");
  if (fromQuery) return fromQuery;
  const fromHash = hash.replace(/^#/, "");
  if (!fromHash) return null;
  return new URLSearchParams(fromHash).get("state") ?? (fromHash.includes("=") ? null : fromHash);
}

export function normalizeFixtureName(name: string | null): FixtureName {
  const key = (name ?? "").trim().toLowerCase().replace(/_/g, "-");
  if ((FIXTURE_NAMES as readonly string[]).includes(key)) return key as FixtureName;
  return ALIASES[key] ?? ALIASES[key.replace(/-/g, "")] ?? "default";
}

export function fixtureFor(requested: string | null): Fixture {
  const name = normalizeFixtureName(requested);
  const oneReady: AppSnapshot["printer"] = { kind: "found", devices: [ZD421], selectedId: ZD421.id, queue: "ready" };
  const enrolled = { enrolled: true, label: "Front desk laptop", printerName: "Lobby Zebra", campusId: 7, status: ready, printer: oneReady };
  switch (name) {
    case "no-printer":
      return { snapshot: withStep("printer") };
    case "several-printers":
      return { snapshot: withStep("printer", { printer: { kind: "found", devices: [ZD421, GK420], selectedId: null, queue: "missing" } }) };
    case "queue-fallback":
      return {
        snapshot: withStep("printer", { printer: { kind: "found", devices: [ZD421], selectedId: ZD421.id, queue: "missing" } }),
        local: { setUpRefused: true },
      };
    case "repair-code":
      return { snapshot: withStep("code", { ...enrolled }) };
    case "enter-code":
      return { snapshot: withStep("code", { printer: oneReady }) };
    case "invalid-code":
      return { snapshot: withStep("code", { printer: oneReady }), local: { codeError: "invalid_code" } };
    case "connected":
      return { snapshot: withStep("connected", enrolled) };
    case "test-print-confirm":
      return { snapshot: withStep("test-print", enrolled), local: { testPrint: { kind: "sent" } } };
    case "done":
      return { snapshot: withStep("done", enrolled) };
    case "revoked":
      return {
        snapshot: withStep(null, {
          status: { color: "red", headline: "Needs re-enrollment", detail: null },
          printer: oneReady,
        }),
      };
    case "legacy-relay":
      return { snapshot: withStep("welcome", { legacyRelayLoaded: true, status: LEGACY_STATUS }) };
    case "legacy-confirm":
      return {
        snapshot: withStep("welcome", { legacyRelayLoaded: true, status: LEGACY_STATUS }),
        local: { confirmingMigration: true },
      };
    case "legacy-failed":
      return {
        snapshot: withStep("welcome", { legacyRelayLoaded: true, status: LEGACY_STATUS }),
        local: { migrateError: true },
        failMigration: true,
      };
    case "status":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          fiveState: "Connected",
          recoveryAction: "Run a local test print in Favor Printer to verify labels.",
          update: { kind: "idle" },
          updateCheckedAt: CHECKED_AT,
        }),
      };
    case "setup-printer-confirm":
      return { snapshot: withStep(null, enrolled), local: { printerSetup: { kind: "confirm" } } };
    case "setup-printer-running":
      return { snapshot: withStep(null, enrolled), local: { printerSetup: { kind: "running" } } };
    case "setup-printer-done":
      return { snapshot: withStep(null, enrolled), local: { printerSetup: { kind: "done" } } };
    case "setup-printer-failed":
      return {
        snapshot: withStep(null, enrolled),
        local: { printerSetup: { kind: "failed", result: { ok: false, reason: "failed", step: "calibrate" } } },
      };
    case "unplugged":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          status: { color: "amber", headline: "Printer unplugged", detail: null },
          fiveState: "Unplugged",
          recoveryAction: "Plug in the Zebra with its USB cable.",
          printerPresence: { presence: "detached", lastSeenAt: "2026-10-17T02:34:00.000Z", consecutiveFailures: 0 },
        }),
      };
    case "waiting":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          status: { color: "amber", headline: "Waiting for connection", detail: "Check the internet connection and wait for Favor RSVP to respond." },
          fiveState: "Waiting",
          recoveryAction: "Check the internet connection and wait for Favor RSVP to respond.",
        }),
      };
    case "in-use-elsewhere":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          status: { color: "amber", headline: "Printer in use elsewhere", detail: null },
          fiveState: "In use elsewhere",
          recoveryAction: "Ask an admin to disconnect this printer from the other laptop.",
        }),
      };
    case "no-enabled-printers":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          status: { color: "amber", headline: NO_ENABLED_PRINTERS_HEADLINE, detail: NO_ENABLED_PRINTERS_DETAIL },
          fiveState: "Waiting",
          recoveryAction: NO_ENABLED_PRINTERS_RECOVERY,
        }),
      };
    case "reenroll-confirm":
      return { snapshot: withStep(null, { ...enrolled, fiveState: "Connected" }), local: { confirmingReenroll: true } };
    case "backlog-warning":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          warnings: ["Print backlog is growing: 6 jobs are waiting to print. Check the printer and label stock."],
        }),
      };
    case "update-available":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          version: "0.3.0-beta.4",
          channel: "preview",
          update: { kind: "downloading", version: "0.3.0-beta.5" },
          updateCheckedAt: CHECKED_AT,
        }),
      };
    case "update-ready":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          update: { kind: "ready", version: "0.2.0" },
          updateCheckedAt: CHECKED_AT,
        }),
      };
    case "update-error":
      return {
        snapshot: withStep(null, {
          ...enrolled,
          update: { kind: "error" },
          updateCheckedAt: CHECKED_AT,
        }),
      };
    default:
      return { snapshot: base };
  }
}

/** A stand-in for the preload API: steps move forward as they would in the app. */
export function createMockApi(start: AppSnapshot, options: { failMigration?: boolean } = {}): FavorPrinterApi {
  let snapshot = start;
  const listeners = new Set<(next: AppSnapshot) => void>();
  const set = (patch: Partial<AppSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener(snapshot);
    return snapshot;
  };
  const next: Record<string, SetupStep | null> = {
    welcome: "printer",
    printer: "code",
    code: "connected",
    connected: "test-print",
    "test-print": "done",
    done: null,
  };
  return {
    getSnapshot: async () => snapshot,
    onSnapshot(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    scanPrinters: async () => set({ printer: { kind: "found", devices: [ZD421], selectedId: ZD421.id, queue: "missing" } }),
    selectPrinter: async (deviceId) => set({ printer: { kind: "found", devices: [ZD421, GK420], selectedId: deviceId, queue: "ready" } }),
    setUpPrinter: async () => {
      set({ printer: { kind: "found", devices: [ZD421], selectedId: ZD421.id, queue: "ready" } });
      return { ok: true };
    },
    openPrinterSettings: async () => undefined,
    enroll: async (code) => {
      if (code === "000000") return { ok: false, reason: "invalid_code" };
      set({ enrolled: true, label: "Front desk laptop", printerName: "Lobby Zebra", campusId: 7, status: ready });
      return { ok: true };
    },
    requestTestPrint: async () => ({ ok: true }),
    confirmTestPrint: async () => undefined,
    configurePrinter: async () => ({ ok: true }),
    setPaused: async () => undefined,
    setOpenAtLogin: async () => undefined,
    setCutLabels: async (enabled) => {
      set({ cutLabels: enabled });
    },
    setChannel: async () => undefined,
    renameLaptop: async (label) => {
      set({ label });
      return { ok: true };
    },
    renamePrinter: async (name) => {
      set({ printerName: name });
      return { ok: true };
    },
    migrateLegacyRelay: async () => {
      if (options.failMigration) return { ok: false, reason: "bootout_failed" };
      set({ legacyRelayLoaded: false, status: { color: "amber", headline: "Not set up yet", detail: "Enter the six-digit code from an admin." } });
      return { ok: true };
    },
    advance: async () => {
      const step = snapshot.setupStep;
      if (step === null) return set({ setupStep: "code" });
      return set({ setupStep: next[step] ?? null });
    },
    beginReenroll: async () => set({ setupStep: "code" }),
    cancelReenroll: async () => set({ setupStep: null }),
    quit: async () => undefined,
  };
}
