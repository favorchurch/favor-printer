/**
 * What the tray and the setup window show. Derived in main from relay, cloud,
 * printer, update and pause state, then sent to the renderer as is.
 * Nothing here carries names, ZPL or security codes: counts, states and copy only.
 */

import type { UpdateChannel } from "./constants";
import type { FiveState, PrinterPresenceState } from "./statusReducer";

export type StatusColor = "green" | "amber" | "red";

export type StatusSummary = {
  color: StatusColor;
  headline: string;
  /** One line of help under the headline, when there is something to do. */
  detail: string | null;
};

export type JobCounts = {
  sent: number;
  failed: number;
  /** Sent to the printer but not confirmed: an operator should look at the label stock. */
  ambiguous: number;
};

export type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  /** An update was found and is downloading in the background. `version` is "" when the updater's text was not a version. */
  | { kind: "downloading"; version: string }
  /** Downloaded. Installs when the app quits with no job in flight. */
  | { kind: "ready"; version: string }
  | { kind: "error" };

export type SetupStep = "welcome" | "printer" | "code" | "connected" | "test-print" | "done";

/** A Zebra seen on USB. The serial is what enrollment binds the laptop to. */
export type PrinterDevice = {
  id: string;
  deviceUri: string;
  usbSerial: string | null;
  model: string;
};

export type QueueState = "ready" | "missing" | "disabled";

export type PrinterScan =
  | {
      kind: "none";
      /** Windows: a Zebra queue exists but cannot be used, and what to change. Absent when no Zebra was seen. */
      notice?: string;
    }
  | { kind: "found"; devices: PrinterDevice[]; selectedId: string | null; queue: QueueState };

export type AppSnapshot = {
  /** Used only to give Windows-specific setup instructions. */
  platform?: "win32" | "darwin";
  version: string;
  status: StatusSummary;
  /** Exactly one of the five operating states. */
  fiveState?: FiveState;
  /** Recovery action for the current operating state. */
  recoveryAction?: string;
  enrolled: boolean;
  /** Admin-chosen label of this laptop, shown in the menu. */
  label: string | null;
  /** The printer the cloud bound this laptop to at enrollment. Null until enrolled, or when an older cloud did not say. */
  printerName: string | null;
  /** Campus of that printer. Null when it has none or the cloud did not say. */
  campusId: number | null;
  paused: boolean;
  openAtLogin: boolean;
  channel: UpdateChannel;
  /** Whether Set up printer selects cutter mode. Off means tear-off mode. */
  cutLabels: boolean;
  update: UpdateState;
  /** ISO time of the last update check that reached the feed and got an answer. Null until one has. */
  updateCheckedAt: string | null;
  recentJobs: JobCounts;
  setupStep: SetupStep | null;
  printer: PrinterScan;
  printerPresence?: PrinterPresenceState;
  /** Set while the legacy launchd relay is loaded and the migration is still to do. */
  legacyRelayLoaded: boolean;
  /** Lid, sleep and battery warnings. Never claims printing works with the lid closed. */
  warnings: string[];
};
/** `v0.3.0-beta.5` for a release version, "" for none. Versions are checked before they get here, so this only adds the prefix. */
export function versionTag(version: string): string {
  return version ? `v${version}` : "";
}
