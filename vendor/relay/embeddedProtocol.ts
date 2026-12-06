/**
 * Messages between a host app and `relay/embedded.ts`, the relay run as a
 * child process (Electron `utilityProcess`, or Node `child_process.fork`).
 * Types and parsing only, so importing this never starts anything.
 */

import type { EmbeddedRelayOptions } from "./index";
import type { UpdateStatusReport } from "./protocol";
import type { RelayErrorCode, RelayEvent } from "./status";

/** `start` options as they cross the process boundary: data only, no callbacks. */
export type EmbeddedStartOptions = Omit<
  EmbeddedRelayOptions,
  | "printerAttached"
  | "logger"
  | "onEvent"
  | "fetch"
  | "transportOverride"
  | "now"
  | "updateStatus"
> & {
  /** Initial value. Update it later with `printerAttached` messages. */
  printerAttached?: boolean;
  /** Initial value. Replace or clear it later with `updateStatus` messages. */
  updateStatus?: UpdateStatusReport;
};

export type ParentMessage =
  | { type: "start"; options: EmbeddedStartOptions }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "stop" }
  | { type: "testPrint"; printerId: string }
  | { type: "printerAttached"; attached: boolean }
  /** `status: null` clears it. Invalid member types or values answer `bad_message`. */
  | { type: "updateStatus"; status: UpdateStatusReport | null };

export type ChildMessage =
  | { type: "event"; event: RelayEvent }
  /** The relay has finished everything it was doing and the process is about to exit. */
  | { type: "stopped" }
  | { type: "error"; code: RelayErrorCode | "bad_message" }
  | {
      type: "testPrintResult";
      printerId: string;
      ok: boolean;
      /** `sent` = the transport accepted the label (CUPS took it), not proof of paper. */
      transportOutcome?: "sent" | "unsent" | "ambiguous";
      /** Set when nothing was attempted: unknown_printer, paused, busy, or a cloud error code. */
      error?: string;
    };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

const isString = (value: unknown): value is string => typeof value === "string";

const UPDATE_STATUS_KEYS = new Set([
  "channel",
  "mechanism",
  "checkedAt",
  "availableVersion",
  "outcome",
  "error",
]);

const isOneOf = <T extends string>(allowed: readonly T[], value: unknown): value is T =>
  isString(value) && (allowed as readonly string[]).includes(value);

export function isUpdateStatusReport(value: unknown): value is UpdateStatusReport {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!UPDATE_STATUS_KEYS.has(key)) return false;
  }
  const own = (key: keyof UpdateStatusReport): unknown =>
    Object.hasOwn(value, key) ? value[key] : undefined;
  const channel = own("channel");
  if (channel !== undefined && !isOneOf(["stable", "preview"], channel)) return false;
  const mechanism = own("mechanism");
  if (mechanism !== undefined && !isOneOf(["ota", "testflight"], mechanism)) return false;
  const outcome = own("outcome");
  if (outcome !== undefined && !isOneOf(["up_to_date", "update_available", "failed"], outcome)) {
    return false;
  }
  const checkedAt = own("checkedAt");
  if (checkedAt !== undefined && !isString(checkedAt)) return false;
  const availableVersion = own("availableVersion");
  if (availableVersion !== undefined && !isString(availableVersion)) return false;
  const error = own("error");
  if (error !== undefined && !isString(error)) return false;
  return true;
}

/** Returns the message when it is well formed, else null. Start options are checked by the relay itself. */
export function parseParentMessage(raw: unknown): ParentMessage | null {
  if (!isObject(raw)) return null;
  switch (raw.type) {
    case "start": {
      const o = raw.options;
      if (!isObject(o)) return null;
      const t = o.transport;
      const transportOk =
        isObject(t) && (t.kind === "tcp" || (t.kind === "cups" && isString(t.queue)) ||
          (t.kind === "windows" && isString(t.queue) && isString(t.scriptPath)));
      const ok =
        transportOk &&
        isString(o.apiUrl) &&
        isString(o.relayId) &&
        isString(o.token) &&
        isString(o.spoolDir) &&
        isString(o.appVersion) &&
        isString(o.osVersion) &&
        (o.updateStatus === undefined || isUpdateStatusReport(o.updateStatus));
      return ok ? { type: "start", options: o as unknown as EmbeddedStartOptions } : null;
    }
    case "pause":
    case "resume":
    case "stop":
      return { type: raw.type };
    case "testPrint":
      return isString(raw.printerId) ? { type: "testPrint", printerId: raw.printerId } : null;
    case "printerAttached":
      return typeof raw.attached === "boolean"
        ? { type: "printerAttached", attached: raw.attached }
        : null;
    case "updateStatus":
      return raw.status === null || isUpdateStatusReport(raw.status)
        ? { type: "updateStatus", status: raw.status }
        : null;
    default:
      return null;
  }
}
