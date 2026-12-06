import { describe, expect, it } from "vitest";

import type { CommandOptions, CommandResult, CommandRunner } from "./command";
import { BINARIES } from "./command";
import { CALIBRATE_PAYLOAD, createPrinterSetup, createWindowsPrinterSetup, modePayload, SAVE_PAYLOAD } from "./printerSetup";
import { expectArgvOnly, fail, ok } from "./testing/fakes";

type Call = { file: string; args: readonly string[]; input: string | undefined };

/** A fake runner: never starts a process. `reply` decides each call's result. */
function fakeRunner(reply: (call: Call, index: number) => CommandResult | Promise<CommandResult> = () => ok()) {
  const calls: Call[] = [];
  const run: CommandRunner = async (file, args, options?: CommandOptions) => {
    const call = { file, args: [...args], input: options?.input };
    calls.push(call);
    return reply(call, calls.length - 1);
  };
  return { run, calls };
}

describe("printer setup", () => {
  it("sends mode, calibrate, then save as three separate raw jobs to the queue", async () => {
    const { run, calls } = fakeRunner();
    const result = await createPrinterSetup({ run }).run("Favor_S1", false);

    expect(result).toEqual({ ok: true });
    expect(calls.map((call) => call.input)).toEqual(["^XA^MMT^XZ\n", CALIBRATE_PAYLOAD, SAVE_PAYLOAD]);
    for (const call of calls) {
      expect(call.file).toBe(BINARIES.lp);
      expect(call.args).toEqual(["-d", "Favor_S1", "-o", "raw"]);
    }
    expectArgvOnly(calls);
  });

  it.each([
    [false, "^XA^MMT^XZ\n"],
    [true, "^XA^MMC^XZ\n"],
  ] as const)("sends the mode for cut=%s as the first job on the lp path", async (cutLabels, mode) => {
    const { run, calls } = fakeRunner();
    await createPrinterSetup({ run }).run("Favor_S1", cutLabels);
    expect(calls.map((call) => call.input)).toEqual([mode, CALIBRATE_PAYLOAD, SAVE_PAYLOAD]);
  });

  it("builds the mode payload from the cut choice: cutter mode for true, tear-off mode for false", () => {
    expect(modePayload(false)).toBe("^XA^MMT^XZ\n");
    expect(modePayload(true)).toBe("^XA^MMC^XZ\n");
  });

  it("keeps the immediate calibrate command out of the mode and save streams", () => {
    for (const cutLabels of [false, true]) expect(modePayload(cutLabels)).not.toContain("~JC");
    expect(CALIBRATE_PAYLOAD).toContain("~JC");
    expect(CALIBRATE_PAYLOAD).not.toContain("^");
    expect(SAVE_PAYLOAD).toContain("^JUS");
    expect(SAVE_PAYLOAD).not.toContain("~JC");
    for (const payload of [modePayload(false), modePayload(true), SAVE_PAYLOAD]) {
      expect(payload.startsWith("^XA")).toBe(true);
      expect(payload.trimEnd().endsWith("^XZ")).toBe(true);
    }
  });

  it("waits for each job to finish before it sends the next", async () => {
    let active = 0;
    let overlapped = false;
    const { run } = fakeRunner(async () => {
      active++;
      overlapped ||= active > 1;
      await Promise.resolve();
      active--;
      return ok();
    });
    await createPrinterSetup({ run }).run("Q", false);
    expect(overlapped).toBe(false);
  });

  it.each([
    [0, "mode"],
    [1, "calibrate"],
    [2, "save"],
  ] as const)("stops at the first failed step (%i) and reports %s", async (failAt, step) => {
    const { run, calls } = fakeRunner((_call, index) => (index === failAt ? fail(1, "lp: error") : ok()));
    const result = await createPrinterSetup({ run }).run("Q", false);

    expect(result).toEqual({ ok: false, reason: "failed", step });
    expect(calls).toHaveLength(failAt + 1);
  });

  it("counts a command that could not start or timed out as a failure", async () => {
    for (const bad of [fail(null, "spawn ENOENT"), fail(null, "", true)]) {
      const { run, calls } = fakeRunner(() => bad);
      expect(await createPrinterSetup({ run }).run("Q", false)).toEqual({ ok: false, reason: "failed", step: "mode" });
      expect(calls).toHaveLength(1);
    }
  });

  it("returns no-queue and spawns nothing without a queue", async () => {
    const { run, calls } = fakeRunner();
    const setup = createPrinterSetup({ run });
    expect(await setup.run(null, false)).toEqual({ ok: false, reason: "no-queue" });
    expect(await setup.run("", false)).toEqual({ ok: false, reason: "no-queue" });
    expect(calls).toHaveLength(0);
  });

  it("returns busy for a second call while one runs, and spawns nothing for it", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { run, calls } = fakeRunner(async (_call, index) => {
      if (index === 0) await gate;
      return ok();
    });
    const setup = createPrinterSetup({ run });

    const first = setup.run("Q", false);
    await Promise.resolve();
    expect(calls).toHaveLength(1);
    expect(await setup.run("Q", false)).toEqual({ ok: false, reason: "busy" });
    expect(calls).toHaveLength(1);

    release?.();
    expect(await first).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
  });

  it("can run again after a failure", async () => {
    let failing = true;
    const { run } = fakeRunner(() => (failing ? fail(1) : ok()));
    const setup = createPrinterSetup({ run });
    expect(await setup.run("Q", false)).toMatchObject({ ok: false, reason: "failed" });
    failing = false;
    expect(await setup.run("Q", false)).toEqual({ ok: true });
  });

  it("can run again after the runner rejects", async () => {
    let rejecting = true;
    const { run } = fakeRunner(() => {
      if (rejecting) throw new Error("boom");
      return ok();
    });
    const setup = createPrinterSetup({ run });
    await expect(setup.run("Q", false)).rejects.toThrow("boom");
    rejecting = false;
    expect(await setup.run("Q", false)).toEqual({ ok: true });
  });
});

describe("Windows printer setup", () => {
  const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const PRINT = "C:\\Program Files\\Favor Printer\\resources\\windows\\print-raw.ps1";
  const accepted = () => ok("FAVOR_SPOOL_ACCEPTED\r\n");
  const windowsSetup = (run: CommandRunner) => createWindowsPrinterSetup({ run, powershellPath: POWERSHELL, printPath: PRINT });

  it("sends mode, calibrate, then save as three RAW jobs through the bundled helper, never lp", async () => {
    const { run, calls } = fakeRunner(accepted);
    expect(await windowsSetup(run).run("ZDesigner ZD421-203dpi ZPL", false)).toEqual({ ok: true });

    expect(calls.map((call) => call.input)).toEqual(["^XA^MMT^XZ\n", CALIBRATE_PAYLOAD, SAVE_PAYLOAD]);
    for (const call of calls) {
      expect(call.file).toBe(POWERSHELL);
      expect(call.args).toEqual(["-NoLogo", "-NoProfile", "-NonInteractive", "-File", PRINT, "-Action", "Print", "-PrinterName", "ZDesigner ZD421-203dpi ZPL"]);
      expect(call.args).not.toContain("-ExecutionPolicy");
    }
  });

  it.each([
    [false, "^XA^MMT^XZ\n"],
    [true, "^XA^MMC^XZ\n"],
  ] as const)("sends the mode for cut=%s as the first RAW job on the PowerShell path", async (cutLabels, mode) => {
    const { run, calls } = fakeRunner(accepted);
    expect(await windowsSetup(run).run("ZDesigner ZD421-203dpi ZPL", cutLabels)).toEqual({ ok: true });
    expect(calls.map((call) => call.input)).toEqual([mode, CALIBRATE_PAYLOAD, SAVE_PAYLOAD]);
  });

  it.each([
    ["an execution-policy refusal", fail(1, "UnauthorizedAccess")],
    ["a pre-write helper exit", fail(4, "printer-queue-unavailable")],
    ["an ambiguous spooler failure", fail(6, "spooler-submit-failed")],
    ["a timeout", fail(null, "", true)],
    ["exit 0 without the accepted marker", ok("")],
  ])("stops at the step where %s happens", async (_name, bad) => {
    const { run, calls } = fakeRunner((_call, index) => (index === 1 ? bad : accepted()));
    expect(await windowsSetup(run).run("Q", false)).toEqual({ ok: false, reason: "failed", step: "calibrate" });
    expect(calls).toHaveLength(2);
  });

  it("returns no-queue and spawns nothing without a queue", async () => {
    const { run, calls } = fakeRunner(accepted);
    expect(await windowsSetup(run).run(null, false)).toEqual({ ok: false, reason: "no-queue" });
    expect(calls).toHaveLength(0);
  });
});

describe("mode apply, both senders", () => {
  const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
  const PRINT = "C:\\Program Files\\Favor Printer\\resources\\windows\\print-raw.ps1";
  const senders = [
    {
      name: "lp",
      file: BINARIES.lp,
      queue: "Favor_S1",
      accept: () => ok(),
      make: (run: CommandRunner) => createPrinterSetup({ run }),
      hasQueue: (args: readonly string[], queue: string) => args[args.indexOf("-d") + 1] === queue,
    },
    {
      name: "PowerShell",
      file: POWERSHELL,
      queue: "ZDesigner ZD421-203dpi ZPL",
      accept: () => ok("FAVOR_SPOOL_ACCEPTED\r\n"),
      make: (run: CommandRunner) => createWindowsPrinterSetup({ run, powershellPath: POWERSHELL, printPath: PRINT }),
      hasQueue: (args: readonly string[], queue: string) => args[args.indexOf("-PrinterName") + 1] === queue,
    },
  ] as const;

  it.each(senders)("$name sends the mode and the save for each cut setting, and never calibrates", async (sender) => {
    for (const cutLabels of [false, true]) {
      const { run, calls } = fakeRunner(sender.accept);
      expect(await sender.make(run).applyMode(sender.queue, cutLabels)).toEqual({ ok: true });
      expect(calls.map((call) => call.input)).toEqual([modePayload(cutLabels), SAVE_PAYLOAD]);
      expect(calls.every((call) => call.file === sender.file && sender.hasQueue(call.args, sender.queue))).toBe(true);
    }
  });

  it.each(senders)("$name names the step that failed and sends nothing after it", async (sender) => {
    const failMode = fakeRunner(() => fail(1, "refused"));
    expect(await sender.make(failMode.run).applyMode(sender.queue, true)).toEqual({ ok: false, reason: "failed", step: "mode" });
    expect(failMode.calls).toHaveLength(1);

    const failSave = fakeRunner((_call, index) => (index === 1 ? fail(1, "refused") : sender.accept()));
    expect(await sender.make(failSave.run).applyMode(sender.queue, false)).toEqual({ ok: false, reason: "failed", step: "save" });
    expect(failSave.calls).toHaveLength(2);
  });

  it.each(senders)("$name shares one busy guard with setup in both directions", async (sender) => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { run, calls } = fakeRunner(async (_call, index) => {
      if (index === 0) await gate;
      return sender.accept();
    });
    const setup = sender.make(run);

    const apply = setup.applyMode(sender.queue, true);
    await Promise.resolve();
    expect(await setup.run(sender.queue, false)).toEqual({ ok: false, reason: "busy" });
    expect(calls).toHaveLength(1);
    release?.();
    expect(await apply).toEqual({ ok: true });

    // And the other way: a setup in flight refuses an apply, which sends nothing.
    let finish: (() => void) | undefined;
    const held = new Promise<void>((resolve) => (finish = resolve));
    const second = fakeRunner(async (_call, index) => {
      if (index === 0) await held;
      return sender.accept();
    });
    const other = sender.make(second.run);
    const running = other.run(sender.queue, false);
    await Promise.resolve();
    expect(await other.applyMode(sender.queue, true)).toEqual({ ok: false, reason: "busy" });
    expect(second.calls).toHaveLength(1);
    finish?.();
    expect(await running).toEqual({ ok: true });
  });
});
