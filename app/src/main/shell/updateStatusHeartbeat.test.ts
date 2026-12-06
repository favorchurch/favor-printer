/**
 * The update status on the wire. The real relay child (vendor/relay/embedded.ts, bundled the way
 * scripts/build.mjs does) runs under the real supervisor and the real update controller, against a
 * loopback stand-in for the cloud. What these tests read is the heartbeat body the cloud receives.
 */

import { fork, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { createUpdateController, type UpdaterAdapter, type UpdaterEvent } from "../services";
import { createFakeTimers } from "../services/testing/fakes";
import { createRelaySupervisor, type RelayChild } from "./supervisor";

const ROOT = path.resolve(__dirname, "../../../..");
/** Nothing of these may appear in any heartbeat body: a URL, a file path, the updater's own error text, the bearer token. */
const LEAKS = ["https://", "/Users", "ENOTFOUND", "s3cr3t-token"];

type Beat = Record<string, unknown>;

let bundleDir = "";
let relayEntry = "";

beforeAll(async () => {
  bundleDir = await mkdtemp(path.join(os.tmpdir(), "relay-bundle-"));
  relayEntry = path.join(bundleDir, "relay.js");
  await build({
    absWorkingDir: ROOT,
    entryPoints: ["vendor/relay/embedded.ts"],
    outfile: relayEntry,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
}, 60_000);

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function until<T>(read: () => T | undefined | false, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function startCloud() {
  const beats: Beat[] = [];
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const endpoint = request.url?.split("/").pop();
      const json = (value: unknown) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      if (endpoint === "config") return json({ apiVersion: 1, relayId: "relay-1", label: "Test", printerIds: ["printer-1"], printers: [{ id: "printer-1", name: "Zebra" }] });
      if (endpoint === "claim") return json({ jobs: [], rejectedPrinterIds: [] });
      if (endpoint === "heartbeat") {
        beats.push(JSON.parse(body) as Beat);
        return json({ ok: true, serverTime: new Date().toISOString(), printers: [] });
      }
      return json({});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))));
  return { beats, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function setup() {
  const cloud = await startCloud();
  const spoolDir = await mkdtemp(path.join(os.tmpdir(), "relay-spool-"));
  cleanups.push(() => rm(spoolDir, { recursive: true, force: true }));

  const children: ChildProcess[] = [];
  const supervisor = createRelaySupervisor({
    fork: () => {
      const child = fork(relayEntry, [], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
      children.push(child);
      return {
        postMessage: (message: unknown) => void child.send(message as never),
        on: (event: string, listener: (value: never) => void) => child.on(event, listener as never),
        kill: () => child.kill(),
      } as unknown as RelayChild;
    },
    resolveStart: async () => ({
      ok: true,
      options: {
        apiUrl: cloud.url,
        relayId: "relay-1",
        token: "s3cr3t-token",
        spoolDir,
        transport: { kind: "tcp" },
        appVersion: "0.4.0",
        osVersion: "macOS 15",
        heartbeatMs: 50,
        pollMs: 50,
        configRefreshMs: 200,
      },
    }),
  });
  cleanups.push(async () => {
    await supervisor.stop();
    for (const child of children) child.kill("SIGKILL");
  });

  let emit: (event: UpdaterEvent) => void = () => undefined;
  const adapter: UpdaterAdapter = {
    configure: () => undefined,
    subscribe: (listener) => void (emit = listener),
    check: async () => undefined,
    quitAndInstall: () => undefined,
  };
  const updates = createUpdateController({
    adapter,
    channel: "stable",
    timers: createFakeTimers().timers,
    now: () => new Date("2026-12-03T09:00:00.000Z"),
    onStatus: (status) => supervisor.setUpdateStatus(status),
  });
  return { cloud, supervisor, updates, emit: (event: UpdaterEvent) => emit(event) };
}

const withStatus = (beats: Beat[]) => beats.filter((beat) => "updateStatus" in beat);

describe("heartbeat body with the real relay child", () => {
  it("carries no updateStatus before a check and the report after it, then follows each later check", async () => {
    const { cloud, supervisor, updates, emit } = await setup();
    await supervisor.start();

    await until(() => cloud.beats.length >= 3, "heartbeats before any check");
    expect(withStatus(cloud.beats)).toEqual([]);
    expect(cloud.beats[0]).toMatchObject({ printerIds: ["printer-1"], appVersion: "0.4.0", osVersion: "macOS 15" });
    expect(updates.heartbeatIdentity()).toEqual({});

    emit({ kind: "not-available" });
    const upToDate = await until(() => withStatus(cloud.beats)[0], "a heartbeat with the status");
    expect(upToDate.updateStatus).toEqual({ channel: "stable", mechanism: "ota", checkedAt: "2026-12-03T09:00:00.000Z", outcome: "up_to_date" });
    expect(upToDate.appVersion).toBe("0.4.0");

    emit({ kind: "available", version: "0.5.0" });
    const available = await until(() => cloud.beats.find((beat) => (beat.updateStatus as Beat | undefined)?.outcome === "update_available"), "update_available beat");
    expect(available.updateStatus).toMatchObject({ outcome: "update_available", availableVersion: "0.5.0" });
    expect(available.updateStatus).not.toHaveProperty("error");

    emit({ kind: "error" });
    const failed = await until(() => cloud.beats.find((beat) => (beat.updateStatus as Beat | undefined)?.outcome === "failed"), "failed beat");
    expect(failed.updateStatus).toEqual({ channel: "stable", mechanism: "ota", checkedAt: "2026-12-03T09:00:00.000Z", outcome: "failed", error: "Update check failed" });
    for (const beat of cloud.beats) for (const leak of LEAKS) expect(JSON.stringify(beat)).not.toContain(leak);
  }, 30_000);

  it("keeps reporting after the relay restarts, from the start options", async () => {
    const { cloud, supervisor, emit } = await setup();
    emit({ kind: "not-available" });
    await supervisor.start();
    const first = await until(() => withStatus(cloud.beats)[0], "a heartbeat with the status at start");
    expect(first.updateStatus).toMatchObject({ outcome: "up_to_date" });
    expect(cloud.beats.indexOf(first)).toBe(0);

    const before = cloud.beats.length;
    await supervisor.restart();
    await until(() => cloud.beats.length > before + 1, "heartbeats after the restart");
    expect(cloud.beats.slice(before).every((beat) => (beat.updateStatus as Beat | undefined)?.outcome === "up_to_date")).toBe(true);
  }, 30_000);
});
