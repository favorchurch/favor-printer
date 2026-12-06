/**
 * RSVP's cut setting, applied to the printer by the controller on each config read. Each case runs on
 * both platform senders: the lp raw job on macOS and the print-raw.ps1 RAW job on Windows.
 */

import { describe, expect, it, vi } from "vitest";

import type { CloudNamesOutcome, ScanOutcome } from "../services";
import { createPrinterSetup, createWindowsPrinterSetup, SAVE_PAYLOAD, type PrinterSetup } from "../services/printerSetup";
import type { CommandResult, CommandRunner } from "../services/command";
import { fail, ok } from "../services/testing/fakes";
import { CONFIG_POLL_MS } from "./controller";
import type { Prefs } from "./prefs";
import {
  CREDENTIALS,
  createControllerHarness,
  DEVICE,
  foundPrinter,
  LIST_FAILED,
  NO_PRINTER,
  type ControllerHarness,
  type HarnessOptions,
} from "./testing/controllerHarness";
import { fireTimer, pendingDelays, relayStatus } from "./testing/fakeChild";

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PRINT = "C:\\Program Files\\Favor Printer\\resources\\windows\\print-raw.ps1";
const QUEUE = "Favor_S1";
const CUTTER = "^XA^MMC^XZ\n";
const TEAR_OFF = "^XA^MMT^XZ\n";
const CALIBRATE = "~JC\n";
/** CUPS still takes jobs for a disabled queue, so a scan that names one must not be sent to. */
const DISABLED_QUEUE: ScanOutcome = { scan: { kind: "found", devices: [DEVICE], selectedId: DEVICE.id, queue: "disabled" }, queue: QUEUE, listFailed: false };
const OTHER_ZEBRA = { ...DEVICE, id: "usb://Zebra%20Technologies/ZTC%20ZD421?serial=S2", deviceUri: "usb://Zebra%20Technologies/ZTC%20ZD421?serial=S2", usbSerial: "S2" };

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
 * each raw job. `cut` is what the next config read says. `failNext` makes the next jobs fail, and `refuse`
 * makes every job whose payload it names fail.
 */
type CloudPrinterInput = { id: string; name: string; usbSerial?: string; cutLabels?: boolean };

async function rig(platform: Platform, options: { cut?: boolean; prefs?: Partial<Prefs>; scan?: ScanOutcome; printers?: CloudPrinterInput[] } = {}) {
  const sent: { file: string; args: readonly string[]; payload: string | undefined }[] = [];
  let failures = 0;
  let refuse: (payload: string | undefined) => boolean = () => false;
  const run: CommandRunner = async (file, args, runOptions) => {
    sent.push({ file, args: [...args], payload: runOptions?.input });
    if (failures > 0 || refuse(runOptions?.input)) {
      failures = Math.max(0, failures - 1);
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
      printers: options.printers ?? [{ id: "printer-1", name: "Lobby Zebra", usbSerial: DEVICE.usbSerial ?? undefined, cutLabels: cloud.cut }],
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
    refuse: (predicate: (payload: string | undefined) => boolean) => {
      refuse = predicate;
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

  it("sends tear-off mode and saves it on first sight when RSVP says no cutter", async () => {
    const r = await rig(platform, { cut: false });
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([TEAR_OFF, SAVE_PAYLOAD]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: false, appliedCutModes: { [QUEUE]: false } });
  });

  it("records the mode per queue, so a record for another queue does not stand in for this one", async () => {
    const r = await rig(platform, { cut: true, prefs: { cutLabels: true, appliedCutModes: { Old_Queue: true } } });
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD]);
    expect(r.h.prefs.get().appliedCutModes).toEqual({ Old_Queue: true, [QUEUE]: true });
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

  it("changes nothing when the cut field is absent, even with a recorded mode that differs from the local setting", async () => {
    const r = await rig(platform, { cut: undefined, prefs: { cutLabels: true, appliedCutModes: { [QUEUE]: true } } });
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: true, appliedCutModes: { [QUEUE]: true } });
  });

  it("does not send without an attached printer, even to a remembered queue, and sends once one is there", async () => {
    const r = await rig(platform, { cut: true, scan: NO_PRINTER, prefs: { queue: QUEUE } });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);

    r.h.state.scan = foundPrinter();
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD]);
  });

  it("does not send to a queue CUPS reports disabled, which would hold the mode until it is re-enabled", async () => {
    const r = await rig(platform, { cut: true, scan: DISABLED_QUEUE });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);
  });

  // macOS only: Windows clears its queue on a failed listing and stops the relay, which is not this case.
  it.runIf(platform.name.startsWith("macOS"))("does not send from the queue a clean listing saw before, once the listing fails", async () => {
    const r = await rig(platform, { cut: true });
    r.h.state.scan = LIST_FAILED;
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);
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
    expect(r.payloads()).toEqual([TEAR_OFF, CALIBRATE, SAVE_PAYLOAD]);
  });

  it("after Set up printer sends a different mode, the next read sends RSVP's mode again", async () => {
    const r = await rig(platform, { cut: true });
    await r.h.controller.refresh();
    await r.h.controller.setCutLabels(false);
    const setup = r.h.controller.configurePrinter();
    await finishStop(r.h);
    expect(await setup).toEqual({ ok: true });

    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD, TEAR_OFF, CALIBRATE, SAVE_PAYLOAD, CUTTER, SAVE_PAYLOAD]);
  });

  it("after a Set up printer that fails partway, the next read sends RSVP's mode again", async () => {
    const r = await rig(platform, { cut: true });
    await r.h.controller.refresh();
    await r.h.controller.setCutLabels(false);
    r.refuse((payload) => payload === CALIBRATE);
    const setup = r.h.controller.configurePrinter();
    await finishStop(r.h);
    expect(await setup).toEqual({ ok: false, reason: "failed", step: "calibrate" });

    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD, TEAR_OFF, CALIBRATE, CUTTER, SAVE_PAYLOAD]);
  });

  it("sends the mode again after pairing, since a printer that replaced the old one may hold its own mode", async () => {
    const r = await rig(platform, { cut: true });
    await r.h.controller.refresh();
    const pairing = r.h.controller.enroll("123456");
    await finishStop(r.h);
    expect(await pairing).toEqual({ ok: true });

    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([CUTTER, SAVE_PAYLOAD, CUTTER, SAVE_PAYLOAD]);
  });

  it("reads the cloud config again every five minutes", async () => {
    const r = await rig(platform, { cut: true });
    expect(pendingDelays(r.h.timers)).toContain(CONFIG_POLL_MS);
  });

  it("retries a failed send on a later config poll, and printing is not blocked meanwhile", async () => {
    const r = await rig(platform, { cut: true });
    r.h.forks.last().emitMessage({ type: "event", event: relayStatus({ cloud: "unreachable" }) });
    r.failNext(1);
    await r.h.controller.refresh();

    expect(r.payloads()).toEqual([CUTTER]);
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: false, appliedCutModes: {} });
    expect(r.h.logLines).toContain("warn printer-setup label cut mode not applied: failed at mode");
    // The same relay child keeps running: nothing was stopped and no restart was started.
    expect(r.h.supervisorPhase()).toBe("running");
    expect(r.h.forks.children).toHaveLength(1);
    expect(r.h.forks.last().types()).not.toContain("stop");

    fireTimer(r.h.timers, CONFIG_POLL_MS);
    await vi.waitFor(() => expect(r.payloads()).toEqual([CUTTER, CUTTER, SAVE_PAYLOAD]));
    expect(r.h.prefs.get()).toMatchObject({ cutLabels: true, appliedCutModes: { [QUEUE]: true } });
  });
});

describe("Windows, when the scanned Zebra is not the paired one", () => {
  it("sends nothing, because its queue is not the one this laptop verified", async () => {
    const other: ScanOutcome = { scan: { kind: "found", devices: [OTHER_ZEBRA], selectedId: OTHER_ZEBRA.id, queue: "ready" }, queue: QUEUE, listFailed: false };
    const r = await rig(PLATFORMS[1]!, { cut: true, scan: other });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);
  });
});

describe("Windows cut setting follows the paired Zebra", () => {
  const WINDOWS = PLATFORMS[1]!;

  it("applies the setting of the listed printer with the paired serial, not the first one listed", async () => {
    const r = await rig(WINDOWS, {
      printers: [
        { id: "other", name: "Other Zebra", usbSerial: "S2", cutLabels: true },
        { id: "printer-1", name: "Lobby Zebra", usbSerial: DEVICE.usbSerial ?? undefined, cutLabels: false },
      ],
    });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([TEAR_OFF, SAVE_PAYLOAD]);
    expect(r.queues()).toEqual([QUEUE, QUEUE]);
  });

  it("applies nothing when no listed printer carries the paired serial", async () => {
    const r = await rig(WINDOWS, { printers: [{ id: "printer-1", name: "Lobby Zebra", cutLabels: true }] });
    await r.h.controller.refresh();
    expect(r.payloads()).toEqual([]);
  });
});
