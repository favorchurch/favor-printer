/**
 * RSVP's cut setting, applied to the printer by the controller on each config read. Each case runs on
 * both platform senders: the lp raw job on macOS and the print-raw.ps1 RAW job on Windows.
 */

import { describe, expect, it, vi } from "vitest";

import type { CloudNamesOutcome, ScanOutcome } from "../services";
import { createPrinterSetup, createWindowsPrinterSetup, SAVE_PAYLOAD, type PrinterSetup } from "../services/printerSetup";
import type { CommandResult, CommandRunner } from "../services/command";
import { fail, ok } from "../services/testing/fakes";
import type { Prefs } from "./prefs";
import {
  CREDENTIALS,
  createControllerHarness,
  DEVICE,
  foundPrinter,
  NO_PRINTER,
  type ControllerHarness,
  type HarnessOptions,
} from "./testing/controllerHarness";
import { relayStatus } from "./testing/fakeChild";

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PRINT = "C:\\Program Files\\Favor Printer\\resources\\windows\\print-raw.ps1";
const QUEUE = "Favor_S1";
const CUTTER = "^XA^MMC^XZ\n";
const TEAR_OFF = "^XA^MMT^XZ\n";

type Platform = {
  name: string;
  /** A factory, so each rig gets its own scan and prefs objects. */
  options: () => HarnessOptions;
  accepted: CommandResult;
  sender: (run: CommandRunner) => PrinterSetup;
  queueOf: (args: readonly string[]) => string | undefined;
};

const PLATFORMS: Platform[] = [
  {
    name: "macOS lp",
    options: () => ({ credentials: CREDENTIALS, scan: foundPrinter(), prefs: { openAtLogin: true, setupComplete: true } }),
    accepted: ok(),
    sender: (run) => createPrinterSetup({ run }),
    queueOf: (args) => args[args.indexOf("-d") + 1],
  },
  {
    name: "Windows PowerShell",
    options: () => ({
      credentials: CREDENTIALS,
      scan: foundPrinter(),
      platform: "win32",
      windowsScriptPath: PRINT,
      prefs: { openAtLogin: true, setupComplete: true, pairedUsbSerial: DEVICE.usbSerial, queue: QUEUE },
    }),
    accepted: ok("FAVOR_SPOOL_ACCEPTED\r\n"),
    sender: (run) => createWindowsPrinterSetup({ run, powershellPath: POWERSHELL, printPath: PRINT }),
    queueOf: (args) => args[args.indexOf("-PrinterName") + 1],
  },
];

/** Waits until the supervisor has posted `stop` to the current child, then lets it finish. */
async function finishStop(h: ControllerHarness) {
  await vi.waitFor(() => expect(h.forks.last().types()).toContain("stop"));
  h.forks.last().emitMessage({ type: "stopped" });
  h.forks.last().emitExit(0);
}

/**
 * A started controller whose printer sends go through the real platform sender to a runner that records
 * each raw job. `cut` is what the next config read says; `failNext` makes the next jobs fail.
 */
async function rig(platform: Platform, options: { cut?: boolean; prefs?: Partial<Prefs>; scan?: ScanOutcome } = {}) {
  const sent: { file: string; args: readonly string[]; payload: string | undefined }[] = [];
  let failures = 0;
  const run: CommandRunner = async (file, args, runOptions) => {
    sent.push({ file, args: [...args], payload: runOptions?.input });
    if (failures > 0) {
      failures -= 1;
      return fail(1, "refused");
    }
    return platform.accepted;
  };
  const cloud: { cut: boolean | undefined } = { cut: options.cut };
  const base = platform.options();
  const h = createControllerHarness({
    ...base,
    scan: options.scan ?? base.scan,
    prefs: { ...base.prefs, ...options.prefs },
    printerSetup: platform.sender(run),
    readCloudNames: async (): Promise<CloudNamesOutcome> => ({
      ok: true,
      label: "Front desk",
      printers: [{ id: "printer-1", name: "Lobby Zebra", cutLabels: cloud.cut }],
    }),
  });
  await h.controller.initialize();
  return {
    h,
    payloads: () => sent.map((call) => call.payload),
    queues: () => sent.map((call) => platform.queueOf(call.args)),
    setCut: (value: boolean | undefined) => {
      cloud.cut = value;
    },
    failNext: (count: number) => {
      failures = count;
    },
  };
}

describe.each(PLATFORMS)("RSVP cut labels on $name", (platform) => {
  it("sends the mode and then the save on first sight, with no calibration, and records both", async () => {
    const r = await rig(platform, { cut: true });
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD]);
    expect(r.queues()).toEqual([QUEUE, QUEUE]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: true, appliedCutModes: { [QUEUE]: true } });
    expect(r.h.controller.snapshot().cutLabels).toBe(true);
    expect(r.h.logLines).toContain("info printer-setup label cut mode applied: cutter");
  });

  it("sends nothing when the cut mode matches the one last sent to this queue", async () => {
    const r = await rig(platform, { cut: true });
    await r.h.controller.refresh();
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD]);
  });

  it("sends the new mode when RSVP changes the cut setting", async () => {
    const r = await rig(platform, { cut: true });
    await r.h.controller.refresh();
    r.setCut(false);
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD, TEAR_OFF, SAVE_PAYLOAD]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: false, appliedCutModes: { [QUEUE]: false } });
  });

  it("changes nothing when the cut field is absent, even when the local setting differs", async () => {
    const r = await rig(platform, { cut: undefined, prefs: { cutLabels: true } });
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: true, appliedCutModes: {} });
  });

  it("does not send without an attached printer, and sends once one is there", async () => {
    const r = await rig(platform, { cut: true, scan: NO_PRINTER });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);

    r.h.state.scan = foundPrinter();
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD]);
  });

  it("defers while a label is sending and sends after it finishes", async () => {
    const r = await rig(platform, { cut: true });
    // `cloud: "unreachable"` keeps this event from triggering a config read of its own.
    r.h.forks.last().emitMessage({ type: "event", event: relayStatus({ cloud: "unreachable", inFlight: true }) });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);

    r.h.forks.last().emitMessage({ type: "event", event: relayStatus({ cloud: "unreachable", inFlight: false }) });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD]);
  });

  it("does not send while Set up printer runs, and the setup sends only its own steps", async () => {
    const r = await rig(platform, { cut: true });
    const setup = r.h.controller.configurePrinter();
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);

    await finishStop(r.h);
    await setup;
    expect(r.payloads()).toEqual([TEAR_OFF, "~JC\n", SAVE_PAYLOAD]);
  });

  it("retries a failed send on a later config poll, and printing is not blocked meanwhile", async () => {
    const r = await rig(platform, { cut: true });
    r.failNext(1);
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([CUTTER]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: false, appliedCutModes: {} });
    expect(r.h.logLines).toContain("warn printer-setup label cut mode not applied: failed at mode");
    expect(r.h.controller.snapshot().enrolled).toBe(true);
    expect(r.h.supervisorPhase()).not.toBe("blocked");

    r.h.timers.fire("interval");
    await vi.waitFor(() => expect(r.payloads()).toEqual([CUTTER, CUTTER, SAVE_PAYLOAD]));
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: true, appliedCutModes: { [QUEUE]: true } });
  });
});
