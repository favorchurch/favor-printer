/**
 * The renderer's only way to reach the app: `window.favorPrinter`, exposed by the
 * preload script. Main validates every payload it receives (see IPC_CHANNELS).
 * The renderer runs standalone with a mock of this API when it is absent.
 */

import type { UpdateChannel } from "./constants";
import type { EnrollFailure } from "./enrollment";
import type { AppSnapshot } from "./status";

export const IPC_CHANNELS = {
  getSnapshot: "favor-printer:get-snapshot",
  snapshot: "favor-printer:snapshot",
  scanPrinters: "favor-printer:scan-printers",
  selectPrinter: "favor-printer:select-printer",
  setUpPrinter: "favor-printer:set-up-printer",
  openPrinterSettings: "favor-printer:open-printer-settings",
  enroll: "favor-printer:enroll",
  requestTestPrint: "favor-printer:request-test-print",
  confirmTestPrint: "favor-printer:confirm-test-print",
  configurePrinter: "favor-printer:configure-printer",
  setPaused: "favor-printer:set-paused",
  setOpenAtLogin: "favor-printer:set-open-at-login",
  setCutLabels: "favor-printer:set-cut-labels",
  setChannel: "favor-printer:set-channel",
  migrateLegacyRelay: "favor-printer:migrate-legacy-relay",
  renameLaptop: "favor-printer:rename-laptop",
  renamePrinter: "favor-printer:rename-printer",
  advance: "favor-printer:advance",
  beginReenroll: "favor-printer:begin-reenroll",
  cancelReenroll: "favor-printer:cancel-reenroll",
  quit: "favor-printer:quit",
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export type EnrollResult = { ok: true } | EnrollFailure;

export type SetUpPrinterResult =
  | { ok: true }
  /** `permission`: macOS refused lpadmin, so the app guides the volunteer through System Settings. */
  | { ok: false; reason: "permission" | "failed" };

export type PrinterSetupStep = "mode" | "calibrate" | "save";

/** The "Set up printer" action: mode, calibration and save sent to the printer itself. */
export type PrinterSetupResult =
  | { ok: true }
  /** `no-queue`: no ready queue to send to. `busy`: a setup or a label is running. `rejected`: the window's call was refused or failed, so no step is known (renderer only). */
  | { ok: false; reason: "no-queue" | "busy" | "rejected" }
  /** `step` is the one that did not go through. Later steps were not sent. */
  | { ok: false; reason: "failed"; step: PrinterSetupStep };

const PRINTER_SETUP_STEP_COPY: Record<PrinterSetupStep, string> = {
  mode: "setting the print mode",
  calibrate: "calibrating",
  save: "saving the settings",
};

/** What a volunteer reads when "Set up printer" did not finish. Names the step that failed. */
export function printerSetupFailureCopy(result: Exclude<PrinterSetupResult, { ok: true }>): string {
  switch (result.reason) {
    case "no-queue":
      return "No printer is ready. Plug in the Zebra and check the Favor Printer icon.";
    case "busy":
      return "The printer is busy with a label or another setup. Wait a moment, then try again.";
    case "rejected":
      return "Setup could not be started. Check the printer, then try again.";
    case "failed":
      return `Setup stopped while ${PRINTER_SETUP_STEP_COPY[result.step]}. Check the printer, then try again.`;
  }
}

export type TestPrintResult =
  /** The relay handed the label to CUPS. This is not proof a label printed. */
  | { ok: true }
  /**
   * `no_printer`: no printer is known to the relay. `printer_not_ready`: the relay knows the id but the
   * cloud has not listed it as enabled: still starting (no heartbeat answer yet), or disabled or removed.
   */
  | { ok: false; reason: "no_printer" | "printer_not_ready" | "paused" | "busy" | "failed" };

export type MigrateLegacyResult =
  | { ok: true }
  | { ok: false; reason: "bootout_failed" | "disable_failed" };

/** The longest name a volunteer can type for the laptop or the printer. */
export const RENAME_MAX_LENGTH = 200;

/** `not_enrolled`: no saved pairing. `printer_not_ready`: the relay has not heard from the cloud about its printer yet. */
export type RenameResult =
  | { ok: true }
  | { ok: false; reason: "name_taken" | "invalid_name" | "not_found" | "not_enrolled" | "printer_not_ready" | "revoked" | "unreachable" };

export type FavorPrinterApi = {
  getSnapshot(): Promise<AppSnapshot>;
  /** Returns an unsubscribe function. */
  onSnapshot(listener: (snapshot: AppSnapshot) => void): () => void;
  scanPrinters(): Promise<AppSnapshot>;
  selectPrinter(deviceId: string): Promise<AppSnapshot>;
  setUpPrinter(): Promise<SetUpPrinterResult>;
  openPrinterSettings(): Promise<void>;
  enroll(code: string): Promise<EnrollResult>;
  requestTestPrint(): Promise<TestPrintResult>;
  /** The volunteer's answer to "Did a label come out?". */
  confirmTestPrint(labelCameOut: boolean): Promise<void>;
  /** Sends the printer its mode, calibration and save commands. The mode follows the cut-labels setting. Needs a ready queue. */
  configurePrinter(): Promise<PrinterSetupResult>;
  setPaused(paused: boolean): Promise<void>;
  setOpenAtLogin(enabled: boolean): Promise<void>;
  /** Saved for this laptop. The next Set up printer uses it. */
  setCutLabels(enabled: boolean): Promise<void>;
  setChannel(channel: UpdateChannel): Promise<void>;
  migrateLegacyRelay(): Promise<MigrateLegacyResult>;
  /** Renames this laptop in RSVP. Pairing is unchanged. */
  renameLaptop(label: string): Promise<RenameResult>;
  /** Renames the printer bound to this laptop in RSVP. Pairing is unchanged. */
  renamePrinter(name: string): Promise<RenameResult>;
  /** Moves the setup window to its next step. Main decides whether the step is reachable. */
  advance(): Promise<AppSnapshot>;
  /** The tray's "Enter a new code...": opens the code step. The saved pairing keeps printing until a new code is accepted. */
  beginReenroll(): Promise<AppSnapshot>;
  /** Leaves the code step of a re-pair. The saved pairing was never touched. */
  cancelReenroll(): Promise<AppSnapshot>;
  quit(): Promise<void>;
};

declare global {
  interface Window {
    favorPrinter?: FavorPrinterApi;
  }
}
