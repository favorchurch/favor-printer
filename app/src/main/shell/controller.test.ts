import { describe, expect, it, vi } from "vitest";

import { parseParentMessage } from "../../../../vendor/relay/embeddedProtocol";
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
import { NO_ENABLED_PRINTERS_DETAIL, NO_ENABLED_PRINTERS_HEADLINE, NO_ENABLED_PRINTERS_RECOVERY } from "../../shared";
import type { EnrollOutcome, ScanOutcome } from "../services";
import { LEGACY_FAILED_DETAIL } from "./controller";
import { relayStatus } from "./testing/fakeChild";

const ENROLLED: HarnessOptions = {
  credentials: CREDENTIALS,
  scan: foundPrinter(),
  prefs: { openAtLogin: true, setupComplete: true },
};

async function started(options: HarnessOptions = ENROLLED) {
  const h = createControllerHarness(options);
  await h.controller.initialize();
  return h;
}

/** Waits until the supervisor has posted `stop` to the current child, then lets it finish. */
async function finishStop(h: ControllerHarness) {
  await vi.waitFor(() => expect(h.forks.last().types()).toContain("stop"));
  h.forks.last().emitMessage({ type: "stopped" });
  h.forks.last().emitExit(0);
}

describe("first run and login item", () => {
  it("turns open at login on by default and remembers it", async () => {
    const h = await started({ scan: NO_PRINTER });
    expect(h.applyOpenAtLogin).toHaveBeenCalledExactlyOnceWith(true);
    expect(h.prefsFs.saved()).toMatchObject({ openAtLogin: true });
    expect(h.controller.snapshot().openAtLogin).toBe(true);
  });

  it("does not override a saved choice on later launches", async () => {
    const h = await started({ scan: NO_PRINTER, prefs: { openAtLogin: false } });
    expect(h.applyOpenAtLogin).not.toHaveBeenCalled();
    expect(h.controller.snapshot().openAtLogin).toBe(false);
  });

  it("on Windows re-applies the saved choice each launch without changing it", async () => {
    for (const openAtLogin of [true, false]) {
      const h = await started({ scan: NO_PRINTER, platform: "win32", prefs: { openAtLogin } });
      // keepApproval: the re-register must not undo a Startup apps entry turned off in Windows.
      expect(h.applyOpenAtLogin).toHaveBeenCalledExactlyOnceWith(openAtLogin, { keepApproval: true });
      expect(h.controller.snapshot().openAtLogin).toBe(openAtLogin);
    }
  });

  it("persists the toggle and applies it", async () => {
    const h = await started();
    await h.controller.setOpenAtLogin(false);
    expect(h.applyOpenAtLogin).toHaveBeenLastCalledWith(false);
    expect(h.prefsFs.saved()).toMatchObject({ openAtLogin: false });
    expect(h.controller.snapshot().openAtLogin).toBe(false);

    await h.controller.setOpenAtLogin(true);
    expect(h.prefsFs.saved()).toMatchObject({ openAtLogin: true });
  });
});

describe("startup", () => {
  it("starts at the welcome step and does not run a relay before enrollment", async () => {
    const h = await started({ scan: foundPrinter() });
    const snapshot = h.controller.snapshot();
    expect(snapshot.setupStep).toBe("welcome");
    expect(snapshot.enrolled).toBe(false);
    expect(h.forks.children).toHaveLength(0);
  });

  it("starts the relay for an enrolled laptop and shows no setup step", async () => {
    const h = await started();
    expect(h.forks.children).toHaveLength(1);
    expect(h.controller.snapshot()).toMatchObject({ enrolled: true, setupStep: null });

    const start = parseParentMessage(h.forks.last().messages[0]);
    expect(start).toMatchObject({
      type: "start",
      options: { relayId: "relay-1", transport: { kind: "cups", queue: "Favor_S1" }, printerAttached: true },
    });
  });

  it("resumes setup for an enrolled laptop that never finished it", async () => {
    const h = await started({ ...ENROLLED, prefs: { openAtLogin: true, setupComplete: false } });
    expect(h.controller.snapshot().setupStep).toBe("connected");
  });

  it("starts the relay with the printer unplugged, using the queue it remembered", async () => {
    const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: { openAtLogin: true, setupComplete: true, queue: "Favor_S1" } });
    expect(h.forks.children).toHaveLength(1);
    expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_S1" }, printerAttached: false } });
    expect(h.controller.snapshot().status.headline).toBe("Printer unplugged");
  });

  describe("a remembered queue is not trusted while the printer is attached", () => {
    const SAVED = { openAtLogin: true, setupComplete: true, queue: "Favor_S1" };
    const TWO: ScanOutcome = {
      scan: { kind: "found", devices: [DEVICE, { ...DEVICE, id: "usb://other", deviceUri: "usb://other", usbSerial: "S2" }], selectedId: null, queue: "missing" },
      queue: null,
      listFailed: false,
    };

    it.each(["missing", "disabled"] as const)("does not start the relay when the attached printer's queue is %s", async (queue) => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter(queue), prefs: SAVED });
      expect(h.forks.children).toHaveLength(0);
      expect(h.controller.snapshot().status.color).toBe("amber");
      expect(h.supervisorPhase()).toBe("blocked");
    });

    it("forgets the stale queue name", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter("missing"), prefs: SAVED });
      expect(h.prefsFs.saved()?.queue ?? null).toBeNull();
    });

    it("does not start while several printers are attached and none is chosen", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: TWO, prefs: SAVED });
      expect(h.forks.children).toHaveLength(0);
    });

    it("starts once set up produces a ready queue, with that queue and not the old name", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter("missing"), prefs: SAVED });
      h.state.scan = foundPrinter("ready", "Favor_New");
      await expect(h.controller.setUpPrinter()).resolves.toEqual({ ok: true });
      expect(h.forks.children).toHaveLength(1);
      expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_New" } } });
      expect(h.prefsFs.saved()).toMatchObject({ queue: "Favor_New" });
    });

    it("still uses the remembered queue when the printer is absent", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: SAVED });
      expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_S1" }, printerAttached: false } });
    });

    it("does not use it when the listing failed, because the printer may be attached", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: LIST_FAILED, prefs: SAVED });
      expect(h.forks.children).toHaveLength(0);
      // The next listing shows the printer is really absent: now the remembered queue is safe.
      h.state.scan = NO_PRINTER;
      await h.controller.scanPrinters();
      expect(h.forks.children).toHaveLength(1);
      expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_S1" } } });
    });

    it("does not let a scan that lands during quit start the relay again", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: { openAtLogin: true, setupComplete: true } });
      expect(h.forks.children).toHaveLength(0);
      const shutdown = h.controller.shutdown();
      h.state.scan = foundPrinter();
      await h.controller.scanPrinters();
      await shutdown;
      expect(h.forks.children).toHaveLength(0);
    });
  });

  it("does not start while the legacy agent is loaded", async () => {
    const h = await started({ ...ENROLLED, legacyLoaded: true });
    expect(h.forks.children).toHaveLength(0);
    expect(h.controller.snapshot()).toMatchObject({ legacyRelayLoaded: true });
    expect(h.controller.snapshot().status.headline).toBe("Waiting for connection");
  });

  it("starts after the legacy agent is migrated", async () => {
    const h = await started({ ...ENROLLED, legacyLoaded: true });
    await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: true });
    expect(h.forks.children).toHaveLength(1);
    expect(h.controller.snapshot().legacyRelayLoaded).toBe(false);
  });

  it("stays red and does not start after a revocation, even with a saved token", async () => {
    const h = await started({ ...ENROLLED, prefs: { openAtLogin: true, setupComplete: true, revoked: true } });
    expect(h.forks.children).toHaveLength(0);
    const snapshot = h.controller.snapshot();
    expect(snapshot.status.color).toBe("red");
    expect(snapshot.enrolled).toBe(false);
  });
});

describe("legacy relay migration", () => {
  const LEGACY: HarnessOptions = { ...ENROLLED, legacyLoaded: true };

  it("offers the move but runs nothing by itself", async () => {
    const h = await started(LEGACY);
    await h.controller.refresh();
    await h.controller.scanPrinters();

    expect(h.legacy.migrate).not.toHaveBeenCalled();
    expect(h.forks.children).toHaveLength(0);
    const snapshot = h.controller.snapshot();
    expect(snapshot.legacyRelayLoaded).toBe(true);
    expect(snapshot.status).toMatchObject({
      color: "amber",
      headline: "Waiting for connection",
      detail: "Move to Favor Printer to start printing.",
    });
  });

  it("holds setup at the welcome step until the old relay is moved", async () => {
    const h = createControllerHarness({ scan: foundPrinter(), legacyLoaded: true });
    await h.controller.initialize();
    expect((await h.controller.advance()).setupStep).toBe("welcome");
    expect((await h.controller.advance()).setupStep).toBe("welcome");

    await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: true });
    expect((await h.controller.advance()).setupStep).toBe("printer");
  });

  describe("on success", () => {
    it("waits for the old relay move to finish before starting", async () => {
      const h = await started(LEGACY);
      let finishMove: (result: { ok: true }) => void = () => undefined;
      h.setLegacyLoaded(false);
      h.legacy.migrate.mockImplementationOnce(
        () => new Promise((resolve) => {
          finishMove = (result) => {
            h.setLegacyLoaded(false);
            resolve(result);
          };
        }),
      );

      const migration = h.controller.migrateLegacyRelay();
      await vi.waitFor(() => expect(h.legacy.migrate).toHaveBeenCalled());
      expect(h.forks.children).toHaveLength(0);

      finishMove({ ok: true });
      await expect(migration).resolves.toEqual({ ok: true });
      expect(h.forks.children).toHaveLength(1);
    });

    it("does not start a relay for a laptop that is not enrolled yet", async () => {
      const h = createControllerHarness({ scan: foundPrinter(), legacyLoaded: true });
      await h.controller.initialize();
      await h.controller.migrateLegacyRelay();
      expect(h.forks.children).toHaveLength(0);
      expect(h.controller.snapshot().legacyRelayLoaded).toBe(false);
    });

    it("does not start a relay for a revoked laptop", async () => {
      const h = await started({ ...LEGACY, prefs: { openAtLogin: true, setupComplete: true, revoked: true } });
      await h.controller.migrateLegacyRelay();
      expect(h.forks.children).toHaveLength(0);
    });

    it("runs nothing when there is no old relay to move", async () => {
      const h = await started();
      await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: true });
      expect(h.legacy.migrate).not.toHaveBeenCalled();
    });

    it("answers a double click with one move", async () => {
      const h = await started(LEGACY);
      const first = h.controller.migrateLegacyRelay();
      const second = h.controller.migrateLegacyRelay();
      await Promise.all([first, second]);
      expect(h.legacy.migrate).toHaveBeenCalledTimes(1);
      expect(h.forks.children).toHaveLength(1);
    });
  });

  describe("fails closed", () => {
    it.each(["bootout_failed", "disable_failed"] as const)("keeps the relay blocked and says so after %s", async (reason) => {
      const h = await started(LEGACY);
      h.migrateMode.current = reason;
      await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: false, reason });

      expect(h.forks.children).toHaveLength(0);
      const snapshot = h.controller.snapshot();
      expect(snapshot.legacyRelayLoaded).toBe(true);
      expect(snapshot.status).toMatchObject({ color: "amber", headline: "Waiting for connection", detail: LEGACY_FAILED_DETAIL });
    });

    it("treats a zero exit with the label still loaded as a failure", async () => {
      const h = await started(LEGACY);
      h.migrateMode.current = "still_loaded";
      await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: false, reason: "bootout_failed" });
      expect(h.forks.children).toHaveLength(0);
      expect(h.controller.snapshot().legacyRelayLoaded).toBe(true);
      expect(h.controller.snapshot().status.detail).toBe(LEGACY_FAILED_DETAIL);
    });

    it("treats an unexpected error as a failure and never logs its text", async () => {
      const h = await started(LEGACY);
      h.migrateMode.current = "throws";
      await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: false, reason: "bootout_failed" });
      expect(h.forks.children).toHaveLength(0);
      expect(h.controller.snapshot().legacyRelayLoaded).toBe(true);
      expect(h.logLines.join("\n")).not.toContain("exploded");
    });

    it("stays blocked on later scans and refreshes, even when launchd no longer lists the label", async () => {
      const h = await started(LEGACY);
      h.migrateMode.current = "disable_failed";
      await h.controller.migrateLegacyRelay();
      // The bootout did work, but the disable did not: it could come back at login.
      h.setLegacyLoaded(false);

      await h.controller.refresh();
      await h.controller.scanPrinters();
      expect(h.forks.children).toHaveLength(0);
      expect(h.controller.snapshot().legacyRelayLoaded).toBe(true);
      expect(h.controller.snapshot().status.detail).toBe(LEGACY_FAILED_DETAIL);
    });

    it("stays blocked after a refresh until a move succeeds", async () => {
      const h = await started(LEGACY);
      h.migrateMode.current = "bootout_failed";
      await h.controller.migrateLegacyRelay();
      await h.controller.refresh();
      expect(h.forks.children).toHaveLength(0);
    });

    it("recovers when a later try succeeds: starts the relay and clears the error", async () => {
      const h = await started(LEGACY);
      h.migrateMode.current = "bootout_failed";
      await h.controller.migrateLegacyRelay();
      expect(h.forks.children).toHaveLength(0);

      h.migrateMode.current = "ok";
      await expect(h.controller.migrateLegacyRelay()).resolves.toEqual({ ok: true });
      expect(h.forks.children).toHaveLength(1);
      const snapshot = h.controller.snapshot();
      expect(snapshot.legacyRelayLoaded).toBe(false);
      expect(snapshot.status.detail).not.toBe(LEGACY_FAILED_DETAIL);
    });

    it("keeps setup at the welcome step after a failure", async () => {
      const h = createControllerHarness({ scan: foundPrinter(), legacyLoaded: true });
      await h.controller.initialize();
      h.migrateMode.current = "bootout_failed";
      await h.controller.migrateLegacyRelay();
      expect((await h.controller.advance()).setupStep).toBe("welcome");
    });
  });
});

describe("update status for the relay", () => {
  it("passes the update check's report to the running relay, as the relay parses it", async () => {
    const h = await started();
    const status = { channel: "stable", mechanism: "ota", checkedAt: "2026-12-03T09:00:00.000Z", outcome: "up_to_date" } as const;
    h.controller.setUpdateStatus(status);
    const forwarded = h.forks.last().messages.slice(1);
    expect(forwarded).toEqual([{ type: "updateStatus", status }]);
    expect(forwarded.map(parseParentMessage)).toEqual(forwarded);
  });
});

describe("printer attach and detach", () => {
  it("tells the relay when the printer is unplugged and plugged back in", async () => {
    const h = await started();
    h.state.scan = NO_PRINTER;
    await h.controller.scanPrinters();
    h.state.scan = foundPrinter();
    await h.controller.scanPrinters();

    const forwarded = h.forks.last().messages.slice(1);
    expect(forwarded).toEqual([
      { type: "printerAttached", attached: false },
      { type: "printerAttached", attached: true },
    ]);
    expect(forwarded.map(parseParentMessage)).toEqual(forwarded);
  });

  it("does not send the same state twice", async () => {
    const h = await started();
    await h.controller.scanPrinters();
    await h.controller.scanPrinters();
    expect(h.forks.last().types()).toEqual(["start"]);
  });

  it("does not treat a failed listing as an unplug", async () => {
    const h = await started();
    h.state.scan = LIST_FAILED;
    await h.controller.scanPrinters();
    expect(h.forks.last().types()).toEqual(["start"]);
    expect(h.controller.snapshot().printerPresence?.presence).toBe("attached");
    expect(h.controller.snapshot().status.headline).toBe("Waiting for connection");
    await h.controller.scanPrinters();
    expect(h.controller.snapshot().printerPresence?.presence).toBe("unknown");
    expect(h.controller.snapshot().status.headline).not.toBe("Connected");
  });

  it("scans again on a timer", async () => {
    const h = await started();
    h.state.scan = NO_PRINTER;
    h.timers.fire("interval");
    await vi.waitFor(() => expect(h.controller.snapshot().status.headline).toBe("Printer unplugged"));
  });

  it("keeps the power hold in step with the printer and the last job", async () => {
    const h = await started();
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ lastJobAt: "2026-10-04T01:00:00.000Z" }) });
    expect(h.power.update).toHaveBeenLastCalledWith({ printerAttached: true, lastJobAt: "2026-10-04T01:00:00.000Z" });

    h.state.scan = NO_PRINTER;
    await h.controller.scanPrinters();
    expect(h.power.update).toHaveBeenLastCalledWith({ printerAttached: false, lastJobAt: "2026-10-04T01:00:00.000Z" });
  });

  it("records the last successful printer sighting and starts unknown after failed startup scans", async () => {
    const h = await started({ scan: LIST_FAILED });
    expect(h.controller.snapshot().printerPresence).toEqual({ presence: "unknown", lastSeenAt: null, consecutiveFailures: 1 });
    expect(h.controller.snapshot().status.headline).toBe("Needs re-enrollment");

    h.state.scan = foundPrinter();
    await h.controller.scanPrinters();
    const lastSeenAt = h.controller.snapshot().printerPresence?.lastSeenAt ?? null;
    expect(lastSeenAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(h.controller.snapshot().printerPresence?.presence).toBe("attached");

    h.state.scan = NO_PRINTER;
    await h.controller.scanPrinters();
    expect(h.controller.snapshot().printerPresence).toEqual({ presence: "detached", lastSeenAt, consecutiveFailures: 0 });
  });

  it("keeps a printer found by lpinfo attached when its CUPS queue lookup fails", async () => {
    const h = await started({ scan: { ...foundPrinter(), listFailed: true } });
    expect(h.controller.snapshot().printerPresence?.presence).toBe("attached");
    expect(h.controller.snapshot().status.headline).not.toBe("Printer unplugged");
    expect(h.power.update).toHaveBeenLastCalledWith({ printerAttached: true, lastJobAt: null });
  });
});

describe("the running relay follows the selected printer's queue", () => {
  const SAVED = { openAtLogin: true, setupComplete: true, queue: "Favor_S1" };

  /** Starts a scan and finishes the relay's stop while it waits, as a real relay would. */
  async function scanThroughStop(h: ControllerHarness) {
    const scan = h.controller.scanPrinters();
    await vi.waitFor(() => expect(h.forks.last().types()).toContain("stop"));
    h.forks.last().emitMessage({ type: "stopped" });
    h.forks.last().emitExit(0);
    await scan;
  }

  describe("offline start, then the printer appears with no queue", () => {
    async function offlineThenAttached(queue: "missing" | "disabled" = "missing") {
      const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: SAVED });
      // Started offline on the remembered queue.
      expect(h.forks.children).toHaveLength(1);
      expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_S1" }, printerAttached: false } });

      h.state.scan = foundPrinter(queue);
      await scanThroughStop(h);
      return h;
    }

    it.each(["missing", "disabled"] as const)("stops the relay when the queue is %s, so it cannot claim jobs", async (queue) => {
      const h = await offlineThenAttached(queue);
      expect(h.forks.last().types()).toEqual(["start", "printerAttached", "stop"]);
      expect(h.forks.last().messages[1]).toEqual({ type: "printerAttached", attached: true });
      expect(h.forks.children).toHaveLength(1);
      expect(h.controller.snapshot().status.headline).toBe("Waiting for connection");
    });

    it("forgets the stale queue name", async () => {
      const h = await offlineThenAttached();
      expect(h.prefsFs.saved()?.queue ?? null).toBeNull();
    });

    it("does not start again on later scans while there is still no queue", async () => {
      const h = await offlineThenAttached();
      await h.controller.scanPrinters();
      await h.controller.scanPrinters();
      expect(h.forks.children).toHaveLength(1);
    });

    it("starts again with the new queue once setup produces one", async () => {
      const h = await offlineThenAttached();
      h.state.scan = foundPrinter("ready", "Favor_New");
      await expect(h.controller.setUpPrinter()).resolves.toEqual({ ok: true });

      expect(h.forks.children).toHaveLength(2);
      expect(h.forks.last().messages[0]).toMatchObject({
        type: "start",
        options: { transport: { queue: "Favor_New" }, printerAttached: true },
      });
      expect(h.prefsFs.saved()).toMatchObject({ queue: "Favor_New" });
    });

    it("does not touch the relay when the printer is merely absent again", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: SAVED });
      await h.controller.scanPrinters();
      expect(h.forks.last().types()).toEqual(["start"]);
    });
  });

  describe("queue replacement", () => {
    it("restarts the relay on the new queue", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter("ready", "Favor_S1"), prefs: SAVED });
      expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_S1" } } });

      h.state.scan = foundPrinter("ready", "Favor_S2");
      await scanThroughStop(h);
      await vi.waitFor(() => expect(h.forks.children).toHaveLength(2));

      expect(h.forks.children[0].types()).toContain("stop");
      expect(h.forks.last().messages[0]).toMatchObject({ type: "start", options: { transport: { queue: "Favor_S2" } } });
      expect(h.prefsFs.saved()).toMatchObject({ queue: "Favor_S2" });
    });

    it("restarts a relay that was started offline when the printer shows up on a different queue", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: SAVED });
      h.state.scan = foundPrinter("ready", "Favor_Other");
      await scanThroughStop(h);
      await vi.waitFor(() => expect(h.forks.children).toHaveLength(2));
      expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { queue: "Favor_Other" }, printerAttached: true } });
    });

    it("leaves the relay alone when the queue is the same", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter("ready", "Favor_S1"), prefs: SAVED });
      await h.controller.scanPrinters();
      await h.controller.scanPrinters();
      expect(h.forks.children).toHaveLength(1);
      expect(h.forks.last().types()).toEqual(["start"]);
    });

    it("leaves the relay alone when the listing failed", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter("ready", "Favor_S1"), prefs: SAVED });
      h.state.scan = LIST_FAILED;
      await h.controller.scanPrinters();
      expect(h.forks.last().types()).toEqual(["start"]);
    });

    it("does not restart the relay during quit", async () => {
      const h = await started({ credentials: CREDENTIALS, scan: foundPrinter("ready", "Favor_S1"), prefs: SAVED });
      const shutdown = h.controller.shutdown();
      h.state.scan = foundPrinter("ready", "Favor_S2");
      const scan = h.controller.scanPrinters();
      h.forks.last().emitMessage({ type: "stopped" });
      h.forks.last().emitExit(0);
      await shutdown;
      await scan;
      expect(h.forks.children).toHaveLength(1);
    });
  });
});

describe("printer selection and set up", () => {
  it("selects only a printer it has seen", async () => {
    const h = await started({ scan: foundPrinter("missing") });
    await h.controller.selectPrinter("usb://unknown");
    expect(h.prefsFs.saved()).not.toHaveProperty("selectedPrinterId", "usb://unknown");
    await h.controller.selectPrinter(DEVICE.id);
    expect(h.prefsFs.saved()).toMatchObject({ selectedPrinterId: DEVICE.id });
  });

  it("fails to set up when no printer is selected", async () => {
    const h = await started({ scan: NO_PRINTER });
    await expect(h.controller.setUpPrinter()).resolves.toEqual({ ok: false, reason: "failed" });
    expect(h.printers.setUp).not.toHaveBeenCalled();
  });

  it("sets up the selected printer and scans again", async () => {
    const h = await started({ scan: foundPrinter("missing") });
    h.state.scan = foundPrinter("ready");
    await expect(h.controller.setUpPrinter()).resolves.toEqual({ ok: true });
    expect(h.printers.setUp).toHaveBeenCalledWith(DEVICE);
    expect(h.controller.snapshot().printer).toMatchObject({ queue: "ready" });
  });

  it("passes a permission refusal through so the window can guide the volunteer", async () => {
    const h = await started({ scan: foundPrinter("missing"), setUp: async () => ({ ok: false, reason: "permission", queue: null }) });
    await expect(h.controller.setUpPrinter()).resolves.toEqual({ ok: false, reason: "permission" });
  });

  it("starts a relay that was waiting for a queue", async () => {
    const h = await started({ credentials: CREDENTIALS, scan: NO_PRINTER, prefs: { openAtLogin: true, setupComplete: true } });
    expect(h.forks.children).toHaveLength(0);
    h.state.scan = foundPrinter();
    await h.controller.scanPrinters();
    expect(h.forks.children).toHaveLength(1);
  });

  it("opens the printer settings through the UI hook", async () => {
    const h = await started();
    await h.controller.openPrinterSettings();
    expect(h.ui.openPrinterSettings).toHaveBeenCalled();
  });
});

describe("enroll", () => {
  const setup = () => started({ scan: foundPrinter(), prefs: { openAtLogin: true } });

  it("sends the code with the printer's serial and keeps the token only in the secret store", async () => {
    const h = await setup();
    await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: true });

    expect(h.enroll).toHaveBeenCalledWith({
      apiUrl: "https://rsvp.favor.church",
      code: "123456",
      usbSerial: "S1",
      appVersion: "0.1.0",
      osVersion: "macOS 15",
    });
    expect(h.secrets.save).toHaveBeenCalledWith({ relayId: "relay-1", token: "tok-secret-value" });
    expect(JSON.stringify(h.prefsFs.saved())).not.toContain("tok-secret-value");
    expect(JSON.stringify(h.controller.snapshot())).not.toContain("tok-secret-value");
    expect(h.logLines.join("\n")).not.toContain("tok-secret-value");

    expect(h.prefsFs.saved()).toMatchObject({ label: "Front desk", revoked: false });
    expect(h.controller.snapshot()).toMatchObject({ enrolled: true, setupStep: "connected", label: "Front desk" });
  });

  it("remembers the bound printer name and campus id and shows them", async () => {
    const h = await setup();
    await h.controller.enroll("123456");
    expect(h.prefsFs.saved()).toMatchObject({ printerName: "Lobby Zebra", campusId: 7 });
    expect(h.controller.snapshot()).toMatchObject({ printerName: "Lobby Zebra", campusId: 7 });
  });

  it.each([
    ["a printer with no campus", { name: "Cafe Zebra", campusId: null }, { printerName: "Cafe Zebra", campusId: null }],
    ["no printer from an older cloud", null, { printerName: null, campusId: null }],
  ])("remembers %s", async (_title, printer, expected) => {
    const h = createControllerHarness({
      scan: foundPrinter(),
      prefs: { openAtLogin: true, printerName: "Old printer", campusId: 3 },
      enroll: async () => ({ ok: true, credentials: { ...CREDENTIALS, label: null, printer } }),
    });
    await h.controller.initialize();
    await h.controller.enroll("123456");
    expect(h.prefsFs.saved()).toMatchObject(expected);
    expect(h.controller.snapshot()).toMatchObject({ enrolled: true, ...expected });
  });

  it("shows no bound printer before enrolling, even if one is in the saved prefs", async () => {
    const h = await started({ scan: foundPrinter(), prefs: { openAtLogin: true, printerName: "Old printer", campusId: 3 } });
    expect(h.controller.snapshot()).toMatchObject({ enrolled: false, printerName: null, campusId: null });
  });

  it("passes a printer conflict through with its reason, logs the reason, and saves nothing", async () => {
    const h = createControllerHarness({
      scan: foundPrinter(),
      enroll: async () => ({ ok: false, reason: "printer_conflict", conflict: "serial_in_use", status: 409 }),
    });
    await h.controller.initialize();
    await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: false, reason: "printer_conflict", conflict: "serial_in_use" });
    expect(h.secrets.save).not.toHaveBeenCalled();
    expect(h.prefsFs.saved()?.printerName ?? null).toBeNull();
    expect(h.controller.snapshot()).toMatchObject({ enrolled: false, printerName: null });
    expect(h.logLines.join("\n")).toContain("printer_conflict (serial_in_use) (HTTP 409)");
  });

  it("propagates RSVP serial_in_use conflict into In use elsewhere fiveState and clears when resolved", async () => {
    let enrollOutcome: EnrollOutcome = { ok: false, reason: "printer_conflict", conflict: "serial_in_use", status: 409 };
    const h = await started({
      ...ENROLLED,
      enroll: async () => enrollOutcome,
    });
    // Established connected state
    h.forks.last().emitMessage({
      type: "event",
      event: relayStatus({ state: "running", cloud: "ok" }),
    });
    expect(h.controller.snapshot().fiveState).toBe("Connected");

    // Re-enroll attempt fails with serial_in_use conflict
    await h.controller.enroll("123456");
    const conflictSnap = h.controller.snapshot();
    expect(conflictSnap.fiveState).toBe("In use elsewhere");
    expect(conflictSnap.recoveryAction).toBe("Ask an admin to disconnect this printer from the other laptop.");

    // Resolves when enrolled successfully
    enrollOutcome = {
      ok: true,
      credentials: { ...CREDENTIALS, label: "Front desk", printer: { name: "Lobby Zebra", campusId: 7 } },
    };
    const enrolling = h.controller.enroll("123456");
    await finishStop(h);
    await enrolling;
    const resolvedSnap = h.controller.snapshot();
    expect(resolvedSnap.fiveState).not.toBe("In use elsewhere");
    expect(resolvedSnap.enrolled).toBe(true);
  });

  it("clears In use elsewhere on the next healthy relay status after a conflict", async () => {
    const h = await started({
      ...ENROLLED,
      enroll: async () => ({ ok: false, reason: "printer_conflict", conflict: "serial_in_use", status: 409 }),
    });
    await h.controller.enroll("123456");
    expect(h.controller.snapshot().fiveState).toBe("In use elsewhere");

    // A running relay that cannot reach the cloud proves nothing about the claim.
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "running", cloud: "unreachable" }) });
    expect(h.controller.snapshot().fiveState).toBe("In use elsewhere");

    // Running and back at the cloud under the binding it holds: the conflict is over.
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "running", cloud: "ok" }) });
    expect(h.controller.snapshot().fiveState).toBe("Connected");
  });

  describe("no enabled printers", () => {
    const answered = (patch: Partial<ReturnType<typeof relayStatus>>) =>
      relayStatus({ state: "running", cloud: "ok", lastHeartbeatAt: "2026-10-04T01:00:00.000Z", ...patch });

    it("says so and names the fix when RSVP answers with no printer for this laptop", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: answered({ printerIds: [] }) });
      const snap = h.controller.snapshot();
      expect(snap.status).toEqual({ color: "amber", headline: NO_ENABLED_PRINTERS_HEADLINE, detail: NO_ENABLED_PRINTERS_DETAIL });
      expect(snap.status.headline).not.toBe("Waiting for connection");
      expect(snap.fiveState).toBe("Waiting");
      expect(snap.recoveryAction).toBe(NO_ENABLED_PRINTERS_RECOVERY);
      expect(snap.recoveryAction).toMatch(/admin/);
      expect(snap.recoveryAction).toMatch(/new code/);
    });

    it("covers a printer handed to another host", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: answered({ printerIds: [], handedOverPrinterIds: ["printer-1"], lastError: "printer_handed_over" }) });
      expect(h.controller.snapshot().recoveryAction).toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });

    // The relay never sends a heartbeat for a printer RSVP does not list, so lastHeartbeatAt stays null.
    const silent = (patch: Partial<ReturnType<typeof relayStatus>>) =>
      relayStatus({ state: "running", cloud: "ok", lastHeartbeatAt: null, printerIds: [], ...patch });

    it.each([
      ["disabled or removed", { lastError: "config_invalid" as const }],
      ["handed over", { lastError: "printer_handed_over" as const, handedOverPrinterIds: ["printer-1"] }],
      ["handed over without the error code", { handedOverPrinterIds: ["printer-1"] }],
    ])("fires at startup for a printer that is %s, with no heartbeat ever sent", async (_name, patch) => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: silent(patch) });
      const snap = h.controller.snapshot();
      expect(snap.status).toEqual({ color: "amber", headline: NO_ENABLED_PRINTERS_HEADLINE, detail: NO_ENABLED_PRINTERS_DETAIL });
      expect(snap.recoveryAction).toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });

    it("fires at startup even when the local printer is unplugged", async () => {
      const h = await started({ ...ENROLLED });
      h.state.scan = NO_PRINTER;
      await h.controller.scanPrinters();
      expect(h.controller.snapshot().fiveState).toBe("Unplugged");
      h.forks.last().emitMessage({ type: "event", event: silent({ lastError: "config_invalid" }) });
      const snap = h.controller.snapshot();
      expect(snap.status.headline).toBe(NO_ENABLED_PRINTERS_HEADLINE);
      expect(snap.recoveryAction).toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });

    it("fires again after a relay restart that still has no printer and no heartbeat", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: answered({}) });
      expect(h.controller.snapshot().recoveryAction).not.toBe(NO_ENABLED_PRINTERS_RECOVERY);
      h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "starting" }) });
      h.forks.last().emitMessage({ type: "event", event: silent({ lastError: "config_invalid" }) });
      expect(h.controller.snapshot().recoveryAction).toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });

    it("fires for an empty printer list with cloud ok and neither a heartbeat nor an error", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: silent({ lastError: null }) });
      const snap = h.controller.snapshot();
      expect(snap.status).toEqual({ color: "amber", headline: NO_ENABLED_PRINTERS_HEADLINE, detail: NO_ENABLED_PRINTERS_DETAIL });
      expect(snap.recoveryAction).toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });

    it("stays Connected while the relay has not asked RSVP yet", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "starting", printerIds: [], lastHeartbeatAt: null }) });
      expect(h.controller.snapshot().recoveryAction).not.toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });

    it("stays Connected when RSVP lists a printer", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: answered({}) });
      const snap = h.controller.snapshot();
      expect(snap.fiveState).toBe("Connected");
      expect(snap.recoveryAction).not.toBe(NO_ENABLED_PRINTERS_RECOVERY);
    });
  });

  describe("pairing again (a swap, not a teardown)", () => {
    const rejecting = (reason: "invalid_code" | "code_expired"): Partial<HarnessOptions> => ({
      enroll: async (): Promise<EnrollOutcome> => ({ ok: false, reason }),
    });

    it("keeps the old pairing, the relay and printing while the code screen is open", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "running", cloud: "ok" }) });
      h.controller.beginReenroll();
      const snap = h.controller.snapshot();
      expect(snap.setupStep).toBe("code");
      expect(snap.enrolled).toBe(true);
      expect(snap.fiveState).toBe("Connected");
      expect(h.secrets.clear).not.toHaveBeenCalled();
      expect(h.forks.last().types()).not.toContain("stop");
      expect(h.forks.children).toHaveLength(1);
    });

    it("does not skip the code step to connected without a new code", async () => {
      const h = await started({ ...ENROLLED });
      h.controller.beginReenroll();
      expect((await h.controller.advance()).setupStep).toBe("code");
    });

    it.each(["invalid_code", "code_expired"] as const)("a %s leaves the old pairing printing and goes back to status", async (reason) => {
      const h = await started({ ...ENROLLED, ...rejecting(reason) });
      h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "running", cloud: "ok" }) });
      h.controller.beginReenroll();
      await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: false, reason });
      const after = h.controller.snapshot();
      expect(after.setupStep).toBeNull();
      expect(after.fiveState).toBe("Connected");
      expect(after.status.color).toBe("green");
      expect(h.controller.snapshot().enrolled).toBe(true);
      expect(h.secrets.clear).not.toHaveBeenCalled();
      expect(h.forks.children).toHaveLength(1);
      expect(h.forks.last().types()).not.toContain("stop");
    });

    it("a conflict on the new code does not mark the live pairing as in use elsewhere", async () => {
      const h = await started({
        ...ENROLLED,
        enroll: async () => ({ ok: false, reason: "printer_conflict", conflict: "serial_in_use", status: 409 }),
      });
      h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "running", cloud: "ok" }) });
      h.controller.beginReenroll();
      await h.controller.enroll("123456");
      expect(h.controller.snapshot().fiveState).toBe("Connected");
    });

    it("leaving the code screen returns to status with the old pairing intact", async () => {
      const h = await started({ ...ENROLLED });
      h.controller.beginReenroll();
      const snap = h.controller.cancelReenroll();
      expect(snap.setupStep).toBeNull();
      expect(snap.enrolled).toBe(true);
      expect(h.secrets.clear).not.toHaveBeenCalled();
      expect(h.forks.last().types()).not.toContain("stop");
      // Nothing was waiting: a second cancel changes nothing.
      expect(h.controller.cancelReenroll().setupStep).toBeNull();
    });

    it("abandoning the re-pair (window closed) returns the tray and status to the normal paired state", async () => {
      const h = await started({ ...ENROLLED });
      h.forks.last().emitMessage({ type: "event", event: relayStatus({ state: "running", cloud: "ok" }) });
      h.controller.beginReenroll();
      expect(h.controller.snapshot().setupStep).toBe("code");
      const snap = h.controller.cancelReenroll();
      expect(snap.setupStep).toBeNull();
      expect(snap.fiveState).toBe("Connected");
      expect((await h.controller.advance()).setupStep).toBeNull();
    });

    it("reopening the window after leaving starts at status, not at the code step", async () => {
      const h = await started({ ...ENROLLED });
      h.controller.beginReenroll();
      h.controller.openSetup();
      expect(h.controller.snapshot().setupStep).toBeNull();
    });

    it("activating the app during a re-pair shows the window and keeps the code step", async () => {
      const h = await started({ ...ENROLLED });
      h.controller.beginReenroll();
      h.ui.showSetupWindow.mockClear();
      h.controller.showSetup();
      expect(h.ui.showSetupWindow).toHaveBeenCalledTimes(1);
      expect(h.controller.snapshot().setupStep).toBe("code");
      expect(h.controller.snapshot().enrolled).toBe(true);
    });

    it("cancel does nothing outside a re-pair, so it cannot close first-time setup", async () => {
      const h = createControllerHarness({ scan: foundPrinter() });
      await h.controller.initialize();
      expect(h.controller.snapshot().setupStep).toBe("welcome");
      expect(h.controller.cancelReenroll().setupStep).toBe("welcome");
    });

    it("a restart mid re-pair comes back printing on the old pairing, at status", async () => {
      const first = await started({ ...ENROLLED });
      first.controller.beginReenroll();
      expect(first.secrets.clear).not.toHaveBeenCalled();
      // The restart sees exactly what the first run left on disk: its saved prefs and its stored credentials.
      const restarted = await started({
        prefs: { ...first.prefsFs.saved() },
        credentials: await first.secrets.load(),
        scan: foundPrinter(),
      });
      expect(first.prefsFs.saved()).not.toMatchObject({ revoked: true });
      const snap = restarted.controller.snapshot();
      expect(snap.enrolled).toBe(true);
      expect(snap.setupStep).toBeNull();
      expect(restarted.forks.last().messages[0]).toMatchObject({ type: "start" });
    });

    it("a failed save after a new code says printing goes on, not that it stays off", async () => {
      const h = await started({ ...ENROLLED });
      h.prefsFs.fs.write = async () => {
        throw new Error("disk full");
      };
      h.controller.beginReenroll();
      const enrolling = h.controller.enroll("654321");
      await finishStop(h);
      await expect(enrolling).resolves.toEqual({ ok: true });
      const logged = h.logLines.join("\n");
      expect(logged).toContain("could not save the pairing details (label, printer name); printing is not affected");
      expect(logged).not.toContain("stays off");
      expect(h.forks.children).toHaveLength(2);
    });

    it("a failed save after a revoked laptop pairs again says printing stops after a restart", async () => {
      const h = await started({ ...ENROLLED, prefs: { openAtLogin: true, setupComplete: true, revoked: true } });
      expect(h.controller.snapshot().enrolled).toBe(false);
      h.prefsFs.fs.write = async () => {
        throw new Error("disk full");
      };
      await expect(h.controller.enroll("654321")).resolves.toEqual({ ok: true });
      const logged = h.logLines.join("\n");
      expect(logged).toContain("could not save the new pairing; printing works until Favor Printer restarts, then stays off until this laptop is paired again");
      expect(logged).not.toContain("printing is not affected");
    });

    it("a new code replaces the pairing and restarts the relay", async () => {
      const h = await started({ ...ENROLLED });
      h.controller.beginReenroll();
      const enrolling = h.controller.enroll("654321");
      await finishStop(h);
      await expect(enrolling).resolves.toEqual({ ok: true });
      expect(h.controller.snapshot().setupStep).toBe("connected");
      expect(h.forks.children).toHaveLength(2);
      // The re-pair is over: the flow now moves on normally.
      expect(h.controller.cancelReenroll().setupStep).toBe("connected");
    });
  });

  it("starts the relay once enrolled", async () => {
    const h = await setup();
    await h.controller.enroll("123456");
    expect(h.forks.children).toHaveLength(1);
    expect(h.forks.last().messages[0]).toMatchObject({ type: "start", options: { relayId: "relay-1", token: "tok-secret-value" } });
  });

  it.each(["", "12345", "1234567", "12 456", "abcdef", "١٢٣٤٥٦"])("does not contact the cloud for %j", async (code) => {
    const h = await setup();
    await expect(h.controller.enroll(code)).resolves.toEqual({ ok: false, reason: "invalid_code" });
    expect(h.enroll).not.toHaveBeenCalled();
  });

  it.each(["invalid_code", "code_used", "throttled", "disabled", "unreachable", "invalid_request"] as const)(
    "reports %s and saves nothing",
    async (reason) => {
      const h = createControllerHarness({ scan: foundPrinter(), enroll: async () => ({ ok: false, reason }) });
      await h.controller.initialize();
      await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: false, reason });
      expect(h.secrets.save).not.toHaveBeenCalled();
      expect(h.controller.snapshot().enrolled).toBe(false);
      expect(h.forks.children).toHaveLength(0);
    },
  );

  it("does not enroll when the printer is gone, and goes back to the printer step", async () => {
    const h = createControllerHarness({ scan: foundPrinter() });
    await h.controller.initialize();
    await h.controller.advance();
    await h.controller.advance();
    expect(h.controller.snapshot().setupStep).toBe("code");

    h.state.scan = NO_PRINTER;
    await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: false, reason: "printer_not_found" });
    expect(h.enroll).not.toHaveBeenCalled();
    expect(h.controller.snapshot().setupStep).toBe("printer");
    expect(h.logLines.join("\n")).toContain("printer_not_found");
  });

  it("does not reuse a scan that began before the printer was unplugged", async () => {
    const h = createControllerHarness({ scan: foundPrinter() });
    await h.controller.initialize();
    await h.controller.advance();
    await h.controller.advance();
    let release: (outcome: ScanOutcome) => void = () => undefined;
    vi.mocked(h.printers.scan).mockImplementationOnce(() => new Promise<ScanOutcome>((resolve) => (release = resolve)));
    const inFlight = h.controller.scanPrinters();
    h.state.scan = NO_PRINTER;
    const result = h.controller.enroll("123456");
    release(foundPrinter());
    await inFlight;
    await expect(result).resolves.toEqual({ ok: false, reason: "printer_not_found" });
    expect(h.enroll).not.toHaveBeenCalled();
  });

  it("does not leave the printer step when the printer was unplugged after the last scan", async () => {
    const h = createControllerHarness({ scan: foundPrinter() });
    await h.controller.initialize();
    await h.controller.advance();
    h.state.scan = NO_PRINTER;
    expect((await h.controller.advance()).setupStep).toBe("printer");
  });

  it("does not leave the printer step for a printer with no usable serial", async () => {
    const h = createControllerHarness({ scan: foundPrinter() });
    await h.controller.initialize();
    await h.controller.advance();
    const ready = foundPrinter();
    h.state.scan = { ...ready, scan: { kind: "found", devices: [{ ...DEVICE, usbSerial: null }], selectedId: DEVICE.id, queue: "ready" } };
    expect((await h.controller.advance()).setupStep).toBe("printer");
  });

  it("logs every enroll outcome without the code, the token or the serial", async () => {
    const secretCode = "482915";
    const outcomes = [
      { ok: false, reason: "invalid_code", status: 404 },
      { ok: false, reason: "throttled", status: 429 },
      { ok: false, reason: "unreachable" },
      { ok: true, credentials: { ...CREDENTIALS, label: null, printer: null } },
    ] as const;
    for (const outcome of outcomes) {
      const device = { ...DEVICE, usbSerial: "ZSERIAL9876" };
      const scan: ScanOutcome = { scan: { kind: "found", devices: [device], selectedId: device.id, queue: "ready" }, queue: "Favor_S1", listFailed: false };
      const h = createControllerHarness({ scan, enroll: async () => outcome as never });
      await h.controller.initialize();
      await h.controller.enroll(secretCode);
      const text = h.logLines.join("\n");
      expect(text).toMatch(/enroll/);
      expect(text).toContain(outcome.ok ? "enrolled" : outcome.reason);
      if (!outcome.ok && "status" in outcome) expect(text).toContain(`HTTP ${outcome.status}`);
      expect(text).not.toContain(secretCode);
      expect(text).not.toContain("tok-secret-value");
      expect(text).not.toContain("ZSERIAL9876");
    }
  });

  it("fails without keeping the token when secure storage is unavailable", async () => {
    const h = await setup();
    h.secrets.save.mockRejectedValueOnce(new Error("Secure storage is not available"));
    await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: false, reason: "disabled" });
    expect(h.controller.snapshot().enrolled).toBe(false);
    expect(h.forks.children).toHaveLength(0);
    expect(h.logLines.join("\n")).not.toContain("tok-secret-value");
  });

  it("answers a double submit with one request", async () => {
    let finish: () => void = () => undefined;
    const h = createControllerHarness({
      scan: foundPrinter(),
      enroll: () =>
        new Promise((resolve) => {
          finish = () => resolve({ ok: true, credentials: { ...CREDENTIALS, label: null, printer: null } });
        }),
    });
    await h.controller.initialize();
    const first = h.controller.enroll("123456");
    const second = h.controller.enroll("123456");
    await vi.waitFor(() => expect(h.enroll).toHaveBeenCalledTimes(1));
    finish();
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(h.enroll).toHaveBeenCalledTimes(1);
  });
});

describe("revocation and re-enrollment", () => {
  async function revoked() {
    const h = await started();
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ cloud: "revoked", lastError: "credentials_rejected" }) });
    await finishStop(h);
    await vi.waitFor(() => expect(h.controller.snapshot().status.color).toBe("red"));
    return h;
  }

  it("goes red, drops the dead token and stops the relay", async () => {
    const h = await revoked();
    const snapshot = h.controller.snapshot();
    expect(snapshot.status).toMatchObject({ color: "red", headline: "Needs re-enrollment" });
    expect(snapshot.enrolled).toBe(false);
    expect(h.secrets.clear).toHaveBeenCalled();
    expect(h.prefsFs.saved()).toMatchObject({ revoked: true });
    expect(h.forks.last().types()).toContain("stop");
  });

  it("opens the code step from the red state", async () => {
    const h = await revoked();
    h.controller.beginReenroll();
    expect(h.controller.snapshot().setupStep).toBe("code");
    expect(h.ui.showSetupWindow).toHaveBeenCalled();
  });

  it("reaches the code step through advance, without the printer step", async () => {
    const h = await revoked();
    expect((await h.controller.advance()).setupStep).toBe("code");
  });

  it("clears the red state and restarts the relay after a new code", async () => {
    const h = await revoked();
    h.controller.beginReenroll();
    await expect(h.controller.enroll("654321")).resolves.toEqual({ ok: true });

    expect(h.prefsFs.saved()).toMatchObject({ revoked: false });
    expect(h.controller.snapshot().enrolled).toBe(true);
    expect(h.forks.children).toHaveLength(2);
    expect(h.forks.last().messages[0]).toMatchObject({ type: "start" });
  });

  it("goes back to the code step when a revocation lands during setup", async () => {
    const h = createControllerHarness({ scan: foundPrinter() });
    await h.controller.initialize();
    await h.controller.enroll("123456");
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ cloud: "revoked" }) });
    await finishStop(h);
    await vi.waitFor(() => expect(h.controller.snapshot().setupStep).toBe("code"));
  });
});

describe("setup flow", () => {
  it("moves welcome -> printer -> code -> connected -> test print -> done, gated by main", async () => {
    const h = createControllerHarness({ scan: NO_PRINTER });
    await h.controller.initialize();
    expect(h.controller.snapshot().setupStep).toBe("welcome");

    expect((await h.controller.advance()).setupStep).toBe("printer");
    // No printer yet: the step holds.
    expect((await h.controller.advance()).setupStep).toBe("printer");

    h.state.scan = foundPrinter("missing");
    await h.controller.scanPrinters();
    expect((await h.controller.advance()).setupStep).toBe("printer");

    h.state.scan = foundPrinter("ready");
    await h.controller.scanPrinters();
    expect((await h.controller.advance()).setupStep).toBe("code");
    // Not enrolled yet: the step holds.
    expect((await h.controller.advance()).setupStep).toBe("code");

    await h.controller.enroll("123456");
    expect(h.controller.snapshot().setupStep).toBe("connected");
    // The cloud has not answered yet.
    expect((await h.controller.advance()).setupStep).toBe("connected");

    h.forks.last().emitMessage({ type: "event", event: relayStatus() });
    expect((await h.controller.advance()).setupStep).toBe("test-print");
    expect((await h.controller.advance()).setupStep).toBe("test-print");

    await h.controller.confirmTestPrint(false);
    expect((await h.controller.advance()).setupStep).toBe("test-print");
    await h.controller.confirmTestPrint(true);
    expect((await h.controller.advance()).setupStep).toBe("done");

    expect(h.ui.closeSetupWindow).not.toHaveBeenCalled();
    expect((await h.controller.advance()).setupStep).toBeNull();
    expect(h.ui.closeSetupWindow).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(h.prefsFs.saved()).toMatchObject({ setupComplete: true }));
  });

  it("does not skip ahead from welcome by calling advance repeatedly", async () => {
    const h = createControllerHarness({ scan: NO_PRINTER });
    await h.controller.initialize();
    for (let i = 0; i < 6; i += 1) await h.controller.advance();
    expect(h.controller.snapshot().setupStep).toBe("printer");
  });
});

describe("test print", () => {
  async function running(options: HarnessOptions = ENROLLED) {
    const h = await started(options);
    h.forks.last().emitMessage({ type: "event", event: relayStatus() });
    return h;
  }

  it("reports no printer before the relay knows one", async () => {
    const h = await started();
    await expect(h.controller.requestTestPrint()).resolves.toEqual({ ok: false, reason: "no_printer" });
  });

  it("asks the relay to print on the cloud's printer", async () => {
    const h = await running();
    const pending = h.controller.requestTestPrint();
    await vi.waitFor(() => expect(h.forks.last().messages.at(-1)).toEqual({ type: "testPrint", printerId: "printer-1" }));
    h.forks.last().emitMessage({ type: "testPrintResult", printerId: "printer-1", ok: true, transportOutcome: "sent" });
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it.each([
    ["paused", "paused"],
    ["busy", "busy"],
    ["unknown_printer", "no_printer"],
    ["printer_unavailable", "printer_not_ready"],
    ["cloud_unreachable", "failed"],
  ] as const)("maps the relay's %s to %s", async (error, reason) => {
    const h = await running();
    const pending = h.controller.requestTestPrint();
    await vi.waitFor(() => expect(h.forks.last().messages.at(-1)).toMatchObject({ type: "testPrint" }));
    h.forks.last().emitMessage({ type: "testPrintResult", printerId: "printer-1", ok: false, error });
    await expect(pending).resolves.toEqual({ ok: false, reason });
  });

  it("refuses while paused, without bothering the relay", async () => {
    const h = await running();
    await h.controller.setPaused(true);
    await expect(h.controller.requestTestPrint()).resolves.toEqual({ ok: false, reason: "paused" });
    expect(h.forks.last().types()).not.toContain("testPrint");
  });

  it("from the menu, asks whether a label came out and remembers a yes", async () => {
    const h = await running();
    const pending = h.controller.testPrintFromMenu();
    await vi.waitFor(() => expect(h.forks.last().messages.at(-1)).toMatchObject({ type: "testPrint" }));
    h.forks.last().emitMessage({ type: "testPrintResult", printerId: "printer-1", ok: true });
    await pending;
    expect(h.ui.askLabelCameOut).toHaveBeenCalledTimes(1);
  });

  it("from the menu, shows the window instead when the test could not be sent", async () => {
    const h = await started();
    await h.controller.testPrintFromMenu();
    expect(h.ui.askLabelCameOut).not.toHaveBeenCalled();
    expect(h.ui.showSetupWindow).toHaveBeenCalled();
  });
});

describe("set up printer", () => {
  it("runs the setup on the queue the scan resolved and returns its result", async () => {
    const h = await started();
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    expect(await pending).toEqual({ ok: true });
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", false);
  });

  it("sends cutter mode when the saved setting is on", async () => {
    const h = await started({ ...ENROLLED, prefs: { ...ENROLLED.prefs, cutLabels: true } });
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    await pending;
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", true);
  });

  it("saves the cut-labels setting and the next setup reads it", async () => {
    const h = await started();
    expect(h.controller.snapshot().cutLabels).toBe(false);
    await h.controller.setCutLabels(true);
    expect(h.prefsFs.saved()).toMatchObject({ cutLabels: true });
    expect(h.controller.snapshot().cutLabels).toBe(true);

    const pending = h.controller.configurePrinter();
    await finishStop(h);
    await pending;
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", true);
  });

  it("pushes the snapshot even when the save fails, so the window shows the mode setup will send", async () => {
    const h = await started({ ...ENROLLED, failPrefsWrites: true });
    const pushed = vi.fn();
    h.controller.subscribe(pushed);
    await expect(h.controller.setCutLabels(true)).rejects.toThrow("disk full");
    expect(pushed).toHaveBeenLastCalledWith(expect.objectContaining({ cutLabels: true }));
    expect(h.controller.snapshot().cutLabels).toBe(true);
  });

  it("from the menu, No sends tear-off mode, saves it, and reports tear-off mode", async () => {
    const h = await started({ ...ENROLLED, prefs: { ...ENROLLED.prefs, cutLabels: true } });
    h.ui.confirmPrinterSetup.mockResolvedValueOnce(false);
    const pending = h.controller.setupPrinterFromMenu();
    await finishStop(h);
    await pending;
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", false);
    expect(h.prefsFs.saved()).toMatchObject({ cutLabels: false });
    expect(h.controller.snapshot().cutLabels).toBe(false);
    expect(h.ui.showPrinterSetupResult).toHaveBeenCalledExactlyOnceWith({ ok: true }, false);
  });

  it("from the menu, Yes sends cutter mode, saves it, and reports cutter mode", async () => {
    const h = await started();
    h.ui.confirmPrinterSetup.mockResolvedValueOnce(true);
    const pending = h.controller.setupPrinterFromMenu();
    await finishStop(h);
    await pending;
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", true);
    expect(h.prefsFs.saved()).toMatchObject({ cutLabels: true });
    expect(h.controller.snapshot().cutLabels).toBe(true);
    expect(h.ui.showPrinterSetupResult).toHaveBeenCalledExactlyOnceWith({ ok: true }, true);
  });

  it("from the menu, Cancel sends nothing and saves nothing", async () => {
    const h = await started({ ...ENROLLED, prefs: { ...ENROLLED.prefs, cutLabels: true } });
    const before = h.prefsFs.saved();
    h.ui.confirmPrinterSetup.mockResolvedValueOnce(null);
    await h.controller.setupPrinterFromMenu();
    expect(h.ui.confirmPrinterSetup).toHaveBeenCalledTimes(1);
    expect(h.printerSetup.run).not.toHaveBeenCalled();
    expect(h.ui.showPrinterSetupResult).not.toHaveBeenCalled();
    expect(h.prefsFs.saved()).toEqual(before);
    expect(h.controller.snapshot().cutLabels).toBe(true);
  });

  it("from the menu, with no ready queue, sends no queue and still saves the chosen mode", async () => {
    const h = await started({ ...ENROLLED, scan: NO_PRINTER });
    h.ui.confirmPrinterSetup.mockResolvedValueOnce(true);
    h.printerSetup.run.mockResolvedValueOnce({ ok: false, reason: "no-queue" });
    await h.controller.setupPrinterFromMenu();
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith(null, true);
    expect(h.prefsFs.saved()).toMatchObject({ cutLabels: true });
    expect(h.ui.showPrinterSetupResult).toHaveBeenCalledExactlyOnceWith({ ok: false, reason: "no-queue" }, true);
  });

  it("from the menu, still sends the chosen mode when the save fails", async () => {
    const h = await started({ ...ENROLLED, failPrefsWrites: true });
    h.ui.confirmPrinterSetup.mockResolvedValueOnce(true);
    const pending = h.controller.setupPrinterFromMenu();
    await finishStop(h);
    await pending;
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", true);
    expect(h.ui.showPrinterSetupResult).toHaveBeenCalledExactlyOnceWith({ ok: true }, true);
    expect(h.logLines).toContainEqual("warn printer-setup could not save cut labels: Error");
  });

  it("passes no queue when no printer is attached, so nothing is sent and the relay is left alone", async () => {
    const h = await started({ ...ENROLLED, scan: NO_PRINTER });
    h.printerSetup.run.mockResolvedValueOnce({ ok: false, reason: "no-queue" });
    expect(await h.controller.configurePrinter()).toEqual({ ok: false, reason: "no-queue" });
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith(null, false);
  });

  it("never uses a remembered queue name when the scan has no ready queue", async () => {
    const h = await started({ ...ENROLLED, scan: foundPrinter("missing"), prefs: { ...ENROLLED.prefs, queue: "Remembered" } });
    await h.controller.configurePrinter();
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith(null, false);
  });

  it("passes no queue when the printer's queue is disabled", async () => {
    // The real printer service reports the disabled queue's name, so a stale-name bug cannot hide behind null.
    const h = await started({ ...ENROLLED, scan: { ...foundPrinter("disabled"), queue: "Favor_S1" } });
    await h.controller.configurePrinter();
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith(null, false);
  });

  it("passes no queue when the listing failed after a ready scan, not the stale one", async () => {
    const h = await started();
    h.state.scan = LIST_FAILED;
    await h.controller.scanPrinters();
    await h.controller.configurePrinter();
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith(null, false);
  });

  it("leaves the relay running when there is nothing to send", async () => {
    const h = await started();
    h.state.scan = LIST_FAILED;
    await h.controller.scanPrinters();
    await h.controller.configurePrinter();
    expect(h.forks.children).toHaveLength(1);
    expect(h.forks.last().types()).not.toContain("stop");
  });

  it("stops the relay and waits for it to exit before sending, then starts it again", async () => {
    const h = await started();
    const first = h.forks.last();
    let sawStopped = false;
    h.printerSetup.run.mockImplementationOnce(async () => {
      sawStopped = first.types().includes("stop") && h.supervisorPhase() !== "running";
      return { ok: true };
    });
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(sawStopped).toBe(true);
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", false);
    expect(h.forks.children).toHaveLength(2);
  });

  it("starts the relay again when setup fails", async () => {
    const h = await started();
    h.printerSetup.run.mockResolvedValueOnce({ ok: false, reason: "failed", step: "save" });
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    await expect(pending).resolves.toEqual({ ok: false, reason: "failed", step: "save" });
    expect(h.forks.children).toHaveLength(2);
  });

  it("keeps the relay paused across setup", async () => {
    const h = await started();
    await h.controller.setPaused(true);
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    await pending;
    expect(h.forks.last().types()).toContain("pause");
  });

  it("sends nothing while a label is still writing, and brings the relay back once it has exited", async () => {
    const h = await started();
    const first = h.forks.last();
    first.emitMessage({ type: "event", event: relayStatus({ inFlight: true }) });
    const pending = h.controller.configurePrinter();
    h.timers.fire("timeout");
    h.timers.fire("timeout");
    h.timers.fire("timeout");
    await expect(pending).resolves.toEqual({ ok: false, reason: "busy" });
    expect(h.printerSetup.run).not.toHaveBeenCalled();
    expect(h.forks.children).toHaveLength(1);
    first.emitMessage({ type: "stopped" });
    first.emitExit(0);
    await vi.waitFor(() => expect(h.forks.children).toHaveLength(2));
  });

  it("a queue-change restart in progress does not start the relay under setup, and setup resumes it", async () => {
    const h = await started();
    let childrenDuringRun = -1;
    h.printerSetup.run.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      childrenDuringRun = h.forks.children.length;
      return { ok: true };
    });
    h.state.scan = foundPrinter("ready", "Other_Q");
    const scan = h.controller.scanPrinters();
    await vi.waitFor(() => expect(h.forks.last().types()).toContain("stop"));
    const setup = h.controller.configurePrinter();
    h.forks.last().emitMessage({ type: "stopped" });
    h.forks.last().emitExit(0);
    await Promise.all([scan, setup]);
    expect(childrenDuringRun).toBe(1);
    expect(h.forks.children).toHaveLength(2);
  });

  it("a retry after an abandoned stop still brings the relay back", async () => {
    const h = await started();
    const first = h.forks.last();
    first.emitMessage({ type: "event", event: relayStatus({ inFlight: true }) });
    const abandoned = h.controller.configurePrinter();
    h.timers.fire("timeout");
    h.timers.fire("timeout");
    h.timers.fire("timeout");
    await expect(abandoned).resolves.toEqual({ ok: false, reason: "busy" });
    first.emitMessage({ event: relayStatus({ inFlight: false }), type: "event" });
    const retry = h.controller.configurePrinter();
    first.emitMessage({ type: "stopped" });
    first.emitExit(0);
    await expect(retry).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(h.forks.children).toHaveLength(2));
  });

  it("a second call while setup runs is busy and sends nothing", async () => {
    const h = await started();
    let release: (() => void) | undefined;
    h.printerSetup.run.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ ok: true }))));
    const first = h.controller.configurePrinter();
    await finishStop(h);
    await vi.waitFor(() => expect(h.printerSetup.run).toHaveBeenCalledTimes(1));
    await expect(h.controller.configurePrinter()).resolves.toEqual({ ok: false, reason: "busy" });
    expect(h.printerSetup.run).toHaveBeenCalledTimes(1);
    release?.();
    await first;
  });

  it("a scan during setup does not start the relay", async () => {
    const h = await started();
    let release: (() => void) | undefined;
    h.printerSetup.run.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve({ ok: true }))));
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    await vi.waitFor(() => expect(h.printerSetup.run).toHaveBeenCalledTimes(1));
    await h.controller.scanPrinters();
    expect(h.forks.children).toHaveLength(1);
    release?.();
    await pending;
    expect(h.forks.children).toHaveLength(2);
  });

  it("returns a failed step as is and logs it without the queue name", async () => {
    const h = await started();
    h.printerSetup.run.mockResolvedValueOnce({ ok: false, reason: "failed", step: "calibrate" });
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    expect(await pending).toEqual({ ok: false, reason: "failed", step: "calibrate" });
    expect(h.logLines.join("\n")).toContain("failed at calibrate");
    expect(h.logLines.join("\n")).not.toContain("Favor_S1");
  });
});

describe("pause and settings", () => {
  it("forwards pause and resume and shows them", async () => {
    const h = await started();
    await h.controller.setPaused(true);
    expect(h.controller.snapshot().paused).toBe(true);
    await h.controller.setPaused(false);
    expect(h.forks.last().types()).toEqual(["start", "pause", "resume"]);
    expect(h.controller.snapshot().paused).toBe(false);
  });

  it("changes the update channel, remembers it and tells the updater", async () => {
    const h = await started();
    await h.controller.setChannel("preview");
    expect(h.prefsFs.saved()).toMatchObject({ channel: "preview" });
    expect(h.updates.setChannel).toHaveBeenCalledWith("preview");
    expect(h.controller.snapshot().channel).toBe("preview");
  });

  it("ignores a channel it does not know", async () => {
    const h = await started();
    await h.controller.setChannel("nightly" as never);
    expect(h.updates.setChannel).not.toHaveBeenCalled();
    expect(h.controller.snapshot().channel).toBe("stable");
  });

  it("shows the update state in the snapshot", async () => {
    const h = await started();
    h.controller.setUpdateState({ kind: "ready", version: "0.2.0" });
    expect(h.controller.snapshot().update).toEqual({ kind: "ready", version: "0.2.0" });
  });

  it("shows the installed version, the channel and when an update check last answered", async () => {
    const h = await started({ prefs: { channel: "preview" } });
    expect(h.controller.snapshot()).toMatchObject({ version: "0.1.0", channel: "preview", updateCheckedAt: null });

    const seen: (string | null)[] = [];
    h.controller.subscribe((snapshot) => seen.push(snapshot.updateCheckedAt));
    h.controller.setUpdateCheckedAt("2026-11-24T15:42:00.000Z");
    expect(h.controller.snapshot().updateCheckedAt).toBe("2026-11-24T15:42:00.000Z");
    expect(seen).toEqual(["2026-11-24T15:42:00.000Z"]);

    h.controller.setUpdateState({ kind: "downloading", version: "0.3.0-beta.5" });
    expect(h.controller.snapshot()).toMatchObject({
      update: { kind: "downloading", version: "0.3.0-beta.5" },
      updateCheckedAt: "2026-11-24T15:42:00.000Z",
    });
  });
});

describe("warnings", () => {
  it("always warns about the lid, never claims it works closed, and adds battery, sleep and lock notes", async () => {
    const h = await started();
    const base = h.controller.snapshot().warnings;
    expect(base).toHaveLength(1);
    expect(base[0]).toMatch(/keep the lid open/i);

    h.controller.setPowerContext({ onBattery: true });
    h.controller.setPowerContext({ asleep: true });
    h.controller.setPowerContext({ locked: true });
    const all = h.controller.snapshot().warnings;
    expect(all).toHaveLength(4);
    expect(all.join(" ")).toMatch(/battery/i);
    expect(all.join(" ")).toMatch(/asleep|sleep/i);
    expect(all.join(" ")).toMatch(/locked/i);
    expect(all.join(" ")).not.toMatch(/works? with the lid closed|prints? with the lid closed/i);

    h.controller.setPowerContext({ onBattery: false, asleep: false, locked: false });
    expect(h.controller.snapshot().warnings).toEqual(base);
  });

  it("re-reads the printer and the legacy agent on refresh", async () => {
    const h = await started();
    const scans = vi.mocked(h.printers.scan).mock.calls.length;
    await h.controller.refresh();
    expect(vi.mocked(h.printers.scan).mock.calls.length).toBe(scans + 1);
    expect(h.legacy.detect).toHaveBeenCalledTimes(2);
  });
});

describe("snapshots", () => {
  it("notifies subscribers and stops after unsubscribe", async () => {
    const h = await started();
    const listener = vi.fn();
    const off = h.controller.subscribe(listener);
    await h.controller.setPaused(true);
    expect(listener).toHaveBeenCalled();
    listener.mockClear();
    off();
    await h.controller.setPaused(false);
    expect(listener).not.toHaveBeenCalled();
  });

  it("carries counts only: no token, no ZPL, no names", async () => {
    const h = await started();
    h.forks.last().emitMessage({
      type: "event",
      event: relayStatus({ counts: { claimed: 3, sent: 2, failed: 1, ambiguous: 0 } }),
    });
    const snapshot = h.controller.snapshot();
    expect(snapshot.recentJobs).toEqual({ sent: 2, failed: 1, ambiguous: 0 });
    expect(JSON.stringify(snapshot)).not.toMatch(/tok-secret|\^XA/);
  });
});

describe("shutdown", () => {
  it("stops the relay, releases the power hold and the scan timer", async () => {
    const h = await started();
    const pending = h.controller.shutdown();
    h.forks.last().emitMessage({ type: "stopped" });
    await expect(pending).resolves.toEqual({ outcome: "stopped", jobInFlight: false });
    expect(h.power.dispose).toHaveBeenCalled();
    expect([...h.timers.pending.values()].filter((timer) => timer.kind === "interval")).toHaveLength(0);
  });

  it("reports abandoned while a label is writing, and settles only when the relay stops", async () => {
    const h = await started();
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ inFlight: true }) });
    const shutdown = h.controller.shutdown();
    h.timers.fire("timeout");
    h.timers.fire("timeout");
    h.timers.fire("timeout");
    await expect(shutdown).resolves.toEqual({ outcome: "abandoned", jobInFlight: true });
    expect(h.forks.last().kills).toBe(0);

    const settled = vi.fn();
    void h.controller.settled().then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    h.forks.last().emitMessage({ type: "stopped" });
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  });

  it("reports a send that was still writing", async () => {
    const h = await started();
    h.forks.last().emitMessage({ type: "event", event: relayStatus({ inFlight: true }) });
    expect(h.controller.jobInFlight()).toBe(true);
  });

  it("exposes fiveState and recoveryAction on snapshot", async () => {
    const h = await started();
    // Initially starting up, so state is Waiting
    expect(h.controller.snapshot().fiveState).toBe("Waiting");
    expect(h.controller.snapshot().recoveryAction).toBe(
      "Check the internet connection and wait for Favor RSVP to respond.",
    );

    // When relay reports running and cloud ok, transition to Connected
    h.forks.last().emitMessage({
      type: "event",
      event: relayStatus({ state: "running", cloud: "ok" }),
    });

    const snap = h.controller.snapshot();
    expect(snap.fiveState).toBe("Connected");
    expect(snap.recoveryAction).toBe("Run a local test print in Favor Printer to verify labels.");

    // Revocation triggers Needs re-enrollment
    h.forks.last().emitMessage({
      type: "event",
      event: relayStatus({ state: "running", cloud: "revoked" }),
    });
    const revokedSnap = h.controller.snapshot();
    expect(revokedSnap.fiveState).toBe("Needs re-enrollment");
    expect(revokedSnap.recoveryAction).toBe("Ask an admin for a new six-digit code in Favor RSVP.");
  });

  it("exposes Unplugged when no printer is attached", async () => {
    const h = await started({ ...ENROLLED, scan: NO_PRINTER });
    expect(h.controller.snapshot().fiveState).toBe("Unplugged");
    expect(h.controller.snapshot().recoveryAction).toBe("Plug in the Zebra with its USB cable.");
  });

  it("adds backlog warning when queued jobs exceed threshold, and clears on recovery", async () => {
    const h = await started();
    expect(h.controller.snapshot().warnings.some((w) => w.includes("backlog"))).toBe(false);

    // Relay reports 6 claimed jobs, none sent (exceeds threshold 5)
    h.forks.last().emitMessage({
      type: "event",
      event: relayStatus({ counts: { claimed: 6, sent: 0, failed: 0, ambiguous: 0 } }),
    });

    const snapWithWarning = h.controller.snapshot();
    const backlogWarning = snapWithWarning.warnings.find((w) => w.includes("backlog"));
    expect(backlogWarning).toBeDefined();
    expect(backlogWarning).toContain("Print backlog is growing: 6 jobs are waiting to print.");

    // Relay drains all 6 jobs -> warning clears on recovery!
    h.forks.last().emitMessage({
      type: "event",
      event: relayStatus({ counts: { claimed: 6, sent: 6, failed: 0, ambiguous: 0 } }),
    });

    const snapRecovered = h.controller.snapshot();
    expect(snapRecovered.warnings.some((w) => w.includes("backlog"))).toBe(false);
  });
});


describe("rename", () => {
  async function withRelay(options: HarnessOptions = ENROLLED) {
    const h = await started(options);
    h.forks.last().emitMessage({ type: "event", event: relayStatus() });
    return h;
  }

  it("renames the laptop in the cloud and keeps the pairing", async () => {
    const h = await started();
    const before = h.secrets.save.mock.calls.length;
    await expect(h.controller.renameLaptop("  Lobby desk  ")).resolves.toEqual({ ok: true });
    expect(h.rename).toHaveBeenCalledWith({ label: "Lobby desk" }, { apiUrl: "https://rsvp.favor.church", credentials: CREDENTIALS });
    expect(h.controller.snapshot().label).toBe("Lobby desk");
    expect(h.prefs.get().label).toBe("Lobby desk");
    expect(h.enroll).not.toHaveBeenCalled();
    expect(h.secrets.save.mock.calls.length).toBe(before);
    expect(h.secrets.clear).not.toHaveBeenCalled();
    expect(h.prefs.get().revoked).toBe(false);
  });

  it("renames the bound printer by the cloud id the relay heard from", async () => {
    const h = await withRelay();
    await expect(h.controller.renamePrinter("Front Zebra")).resolves.toEqual({ ok: true });
    expect(h.rename).toHaveBeenCalledWith({ printerId: "printer-1", name: "Front Zebra" }, expect.anything());
    expect(h.prefs.get().printerName).toBe("Front Zebra");
    expect(h.enroll).not.toHaveBeenCalled();
  });

  it("does not ask the cloud for the printer before the relay knows its id", async () => {
    const h = await started();
    await expect(h.controller.renamePrinter("Front Zebra")).resolves.toEqual({ ok: false, reason: "printer_not_ready" });
    expect(h.rename).not.toHaveBeenCalled();
  });

  it("refuses an empty name without calling the cloud", async () => {
    const h = await started();
    await expect(h.controller.renameLaptop("   ")).resolves.toEqual({ ok: false, reason: "invalid_name" });
    expect(h.rename).not.toHaveBeenCalled();
  });

  it("refuses when there is no pairing", async () => {
    const h = await started({ credentials: null, scan: foundPrinter(), prefs: { setupComplete: false } });
    await expect(h.controller.renameLaptop("Desk")).resolves.toEqual({ ok: false, reason: "not_enrolled" });
    expect(h.rename).not.toHaveBeenCalled();
  });

  it("keeps the old name when the cloud refuses it, and says why", async () => {
    const h = await withRelay({ ...ENROLLED, prefs: { ...ENROLLED.prefs, printerName: "Lobby Zebra" }, rename: async () => ({ ok: false, reason: "name_taken" }) });
    await expect(h.controller.renamePrinter("Lobby Zebra")).resolves.toEqual({ ok: false, reason: "name_taken" });
    expect(h.prefs.get().printerName).toBe("Lobby Zebra");
    expect(h.secrets.clear).not.toHaveBeenCalled();
  });

  it("keeps the pairing when the cloud cannot be reached", async () => {
    const h = await started({ ...ENROLLED, prefs: { ...ENROLLED.prefs, label: "Front desk" }, rename: async () => ({ ok: false, reason: "unreachable" }) });
    await expect(h.controller.renameLaptop("Desk")).resolves.toEqual({ ok: false, reason: "unreachable" });
    expect(h.prefs.get().label).toBe("Front desk");
    expect(h.secrets.clear).not.toHaveBeenCalled();
    expect(h.prefs.get().revoked).toBe(false);
  });

  it("revokes the laptop when the cloud rejects its token, and does not re-enroll", async () => {
    const h = await withRelay({ ...ENROLLED, rename: async () => ({ ok: false, reason: "revoked" }) });
    const pending = h.controller.renamePrinter("Front Zebra");
    await finishStop(h);
    await expect(pending).resolves.toEqual({ ok: false, reason: "revoked" });
    expect(h.prefs.get().revoked).toBe(true);
    expect(h.secrets.clear).toHaveBeenCalled();
    expect(h.enroll).not.toHaveBeenCalled();
  });
});


describe("cloud name synchronization", () => {
  const names = { ok: true as const, label: "Cloud desk", printers: [{ id: "cloud-printer", name: "Cloud Zebra" }] };

  it("refreshes names and uses the cloud printer id for a local rename", async () => {
    const h = await started({ ...ENROLLED, readCloudNames: async () => names });
    await h.controller.refresh();
    expect(h.controller.snapshot()).toMatchObject({ label: "Cloud desk", printerName: "Cloud Zebra" });
    await expect(h.controller.renamePrinter("Local Zebra")).resolves.toEqual({ ok: true });
    expect(h.rename).toHaveBeenCalledWith({ printerId: "cloud-printer", name: "Local Zebra" }, expect.anything());
  });

  it("tracks a changed cloud printer binding between reads", async () => {
    let current = names;
    const h = await started({ ...ENROLLED, readCloudNames: async () => current });
    await h.controller.refresh();
    current = { ok: true, label: "Cloud desk", printers: [{ id: "new-printer", name: "New Zebra" }] };
    await h.controller.refresh();
    expect(h.controller.snapshot().printerName).toBe("New Zebra");
    await h.controller.renamePrinter("Renamed");
    expect(h.rename).toHaveBeenCalledWith({ printerId: "new-printer", name: "Renamed" }, expect.anything());
  });

  it("reads on opening setup and on a healthy relay report", async () => {
    const read = vi.fn(async () => names);
    const h = await started({ ...ENROLLED, readCloudNames: read });
    h.controller.openSetup();
    await vi.waitFor(() => expect(h.controller.snapshot().label).toBe("Cloud desk"));
    h.forks.last().emitMessage({ type: "event", event: relayStatus() });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it("reads once per cloud reconnect, not on every relay status event", async () => {
    const read = vi.fn(async () => names);
    const h = await started({ ...ENROLLED, readCloudNames: read });
    const fork = h.forks.last();
    fork.emitMessage({ type: "event", event: relayStatus() });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    // Heartbeats and per-label changes keep the cloud ok: no further reads.
    fork.emitMessage({ type: "event", event: relayStatus({ lastHeartbeatAt: "2026-11-15T01:00:00.000Z" }) });
    fork.emitMessage({ type: "event", event: relayStatus({ inFlight: true }) });
    await new Promise((done) => setTimeout(done, 20));
    expect(read).toHaveBeenCalledTimes(1);
    // The cloud drops and comes back: one more read.
    fork.emitMessage({ type: "event", event: relayStatus({ cloud: "unreachable" }) });
    fork.emitMessage({ type: "event", event: relayStatus() });
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });

  it("ignores a stale read when a local rename starts", async () => {
    let resolve!: (value: typeof names) => void;
    const h = await started({ ...ENROLLED, readCloudNames: () => new Promise<typeof names>((done) => { resolve = done; }) });
    const refresh = h.controller.refresh();
    await vi.waitFor(() => expect(resolve).toBeDefined());
    await h.controller.renameLaptop("Local desk");
    resolve(names);
    await refresh;
    expect(h.controller.snapshot().label).toBe("Local desk");
  });

  it("ignores results for changed credentials", async () => {
    let resolve!: (value: typeof names) => void;
    const h = await started({ ...ENROLLED, readCloudNames: () => new Promise<typeof names>((done) => { resolve = done; }) });
    const refresh = h.controller.refresh();
    await vi.waitFor(() => expect(resolve).toBeDefined());
    await h.secrets.save({ relayId: "new", token: "new-token" });
    resolve(names);
    await refresh;
    expect(h.controller.snapshot().label).not.toBe("Cloud desk");
  });

  it("keeps enrollment on an unreachable cloud and revokes on rejection", async () => {
    let revoked = false;
    const h = await started({ ...ENROLLED, readCloudNames: async () => ({ ok: false, reason: revoked ? "revoked" : "unreachable" }) });
    await h.controller.refresh();
    expect(h.controller.snapshot().enrolled).toBe(true);
    revoked = true;
    const pending = h.controller.refresh();
    await finishStop(h);
    await pending;
    expect(h.prefs.get().revoked).toBe(true);
    expect(h.secrets.clear).toHaveBeenCalled();
  });
});

describe("Windows relay launch and device binding", () => {
  const WINDOWS = { platform: "win32" as const, windowsScriptPath: "C:\\Program Files\\Favor Printer\\resources\\windows\\print-raw.ps1" };
  const current = { ...ENROLLED, ...WINDOWS, prefs: { openAtLogin: true, setupComplete: true, pairedUsbSerial: DEVICE.usbSerial, queue: "Favor_S1" } };

  it("starts the Windows RAW relay for an enrolled printer with a verified matching USB serial", async () => {
    const h = await started(current);
    expect(h.forks.children).toHaveLength(1);
    expect(parseParentMessage(h.forks.last().messages[0])).toMatchObject({
      type: "start", options: {
        transport: { kind: "windows", queue: "Favor_S1", scriptPath: WINDOWS.windowsScriptPath },
        printerAttached: true,
      },
    });
  });

  it("fails closed when a prior Windows enrollment lacks proof of the serial or the selected printer changed", async () => {
    for (const pairedUsbSerial of [null, "S2"]) {
      const h = await started({ ...current, prefs: { ...current.prefs, pairedUsbSerial } });
      expect(h.forks.children).toHaveLength(0);
      expect(h.supervisorPhase()).toBe("blocked");
    }
  });

  it("sets up only the Zebra whose USB serial matches the pairing", async () => {
    const h = await started(current);
    const pending = h.controller.configurePrinter();
    await finishStop(h);
    expect(await pending).toEqual({ ok: true });
    expect(h.printerSetup.run).toHaveBeenCalledExactlyOnceWith("Favor_S1", false);

    for (const pairedUsbSerial of [null, "S2"]) {
      const other = await started({ ...current, prefs: { ...current.prefs, pairedUsbSerial } });
      other.printerSetup.run.mockResolvedValueOnce({ ok: false, reason: "no-queue" });
      expect(await other.controller.configurePrinter()).toEqual({ ok: false, reason: "no-queue" });
      expect(other.printerSetup.run).toHaveBeenCalledExactlyOnceWith(null, false);
    }
  });

  it("does not trust cached Windows spooler queue names after an unplug or failed discovery", async () => {
    for (const scan of [NO_PRINTER, LIST_FAILED]) {
      const h = await started({ ...current, scan });
      expect(h.forks.children).toHaveLength(0);
      h.state.scan = foundPrinter();
      await h.controller.scanPrinters();
      expect(h.forks.children).toHaveLength(1);
    }
  });

  it("keeps printing off and says why while PowerShell blocks the helpers, then recovers", async () => {
    const blocked = { ...LIST_FAILED, failureWarning: "Windows is blocking the helpers" };
    const h = await started({ ...current, scan: blocked });
    expect(h.forks.children).toHaveLength(0);
    expect(h.controller.snapshot().warnings).toContain("Windows is blocking the helpers");
    h.state.scan = foundPrinter();
    await h.controller.scanPrinters();
    expect(h.forks.children).toHaveLength(1);
    expect(h.controller.snapshot().warnings).not.toContain("Windows is blocking the helpers");
  });

  it("passes on why a Zebra queue cannot be used, and drops it once a printer is found", async () => {
    const notice = 'Favor Printer cannot print to a queue named "Kids Zebra #1".';
    const h = await started({ ...current, scan: { ...NO_PRINTER, scan: { kind: "none", notice } } });
    expect(h.forks.children).toHaveLength(0);
    expect(h.controller.snapshot().printer).toEqual({ kind: "none", notice });
    expect(h.controller.snapshot().warnings).toContain(notice);
    h.state.scan = foundPrinter();
    await h.controller.scanPrinters();
    expect(h.controller.snapshot().warnings).not.toContain(notice);
  });

  it("a failed save of a re-pair on Windows says when printing stops, by whether the serial changed", async () => {
    for (const [serial, expected] of [
      [DEVICE.usbSerial, "could not save the pairing details (label, printer name); printing is not affected"],
      ["OLD-SERIAL", "could not save the paired printer serial; printing works until Favor Printer restarts, then stays off until this laptop is paired again"],
    ] as const) {
      const h = await started({ ...current, prefs: { ...current.prefs, pairedUsbSerial: serial } });
      h.prefsFs.fs.write = async () => {
        throw new Error("disk full");
      };
      const running = h.forks.children.length;
      h.controller.beginReenroll();
      const enrolling = h.controller.enroll("654321");
      if (running > 0) await finishStop(h);
      await expect(enrolling).resolves.toEqual({ ok: true });
      expect(h.logLines.join("\n")).toContain(expected);
      // Printing goes on now: the new serial is held in memory, so the relay starts for this printer.
      expect(h.forks.children).toHaveLength(running + 1);
    }
  });

  it("refuses to launch against an invalid helper path without forwarding a token", async () => {
    const h = await started({ ...current, windowsScriptPath: "https://untrusted.example/print-raw.ps1" });
    expect(h.forks.children).toHaveLength(0);
    expect(h.supervisorPhase()).toBe("blocked");
    expect(h.logLines.join(" ")).not.toContain(CREDENTIALS.token);
  });

  it("records the verified serial of a Windows OTP enrollment before launching a relay", async () => {
    const h = await started({ ...WINDOWS, scan: foundPrinter(), prefs: { openAtLogin: true } });
    await expect(h.controller.enroll("123456")).resolves.toEqual({ ok: true });
    expect(h.prefsFs.saved()).toMatchObject({ pairedUsbSerial: "S1", campusId: 7 });
    expect(h.forks.children).toHaveLength(1);
    expect(h.forks.last().messages[0]).toMatchObject({ options: { transport: { kind: "windows" } } });
  });
});
