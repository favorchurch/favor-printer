/**
 * The venue relay: polls the cloud for jobs routed to its printers, spools them
 * on disk, sends them to the printer (TCP 9100, or a CUPS queue for USB; see
 * cups.ts) and reports sent / failed / ambiguous.
 *
 * Safety rules that shape the code:
 *  - Every claimed job is on disk before anything else happens, so a restart
 *    never loses a claim.
 *  - The local stage is advanced to `sending` BEFORE the cloud is told and
 *    before any byte is written. A job found in `sending` after a restart might
 *    have printed, so it is reported ambiguous. It is never sent again.
 *  - An outcome is written to disk before it is delivered, and the entry is
 *    only removed once the cloud has accepted or rejected the report.
 *  - `failed` is reported only when the connection never opened (TCP) or lp
 *    never started (CUPS).
 *  - The ZPL and label live on disk only while a job is `claimed`. They are
 *    dropped the moment the stage moves to `sending`; nothing later needs them.
 *  - Pause and stop never cut a send short. They stop new claims and new
 *    sends, and wait for a send that is already writing.
 */

import {
  RelayAuthError,
  RelayNetworkError,
  RelayPrinterHandedOverError,
  type RelayApiClient,
} from "./apiClient";
import type { PrinterTarget, ReportOutcome, RelayTrace, UpdateStatusReport } from "./protocol";
import type { PrinterTransport, ProbeResult } from "./printer";
import {
  stripPayload,
  type ClaimedEntry,
  type FileSpool,
  type ReportEntry,
  type SpoolEntry,
} from "./spool";

export type RelayLogger = (
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) => void;

/**
 * What a relay observer learns. Counts and states only: never a label, ZPL,
 * name or code, so it is safe to forward to a UI or a log.
 */
export type RelaySignal =
  | { kind: "claimed" }
  /** The cloud moved these printers to another host. This relay stopped claiming them. */
  | { kind: "handedOver"; printerIds: string[] }
  /** An outcome was recorded for a job (before it reaches the cloud). */
  | { kind: "outcome"; outcome: ReportOutcome }
  | { kind: "inFlight"; value: boolean }
  | { kind: "reconciliation"; value: "pending" | "complete" };

/** Why a test label was not attempted. */
export type TestSendRefusal = "paused" | "busy" | "printer_unavailable";

export type TestSendResult =
  | { kind: "refused"; reason: TestSendRefusal }
  /** `sent` means the transport accepted the bytes (CUPS took the job), not that paper came out. */
  | { kind: "done"; outcome: "sent" | "unsent" | "ambiguous" };

export type HeartbeatIdentity = {
  appVersion?: string;
  osVersion?: string;
  printerAttached?: boolean;
  /** The host's last update check. Left out of the beat while the host has none to report. */
  updateStatus?: UpdateStatusReport;
};

export type RelayOptions = {
  api: Pick<RelayApiClient, "claim" | "heartbeat" | "sending" | "report">;
  spool: FileSpool;
  transport: PrinterTransport;
  /**
   * Ids of the printers this relay serves. The cloud still checks ownership.
   * A function is read every cycle, so a list fetched from the cloud can change;
   * while it is empty the relay claims nothing and sends no heartbeat.
   */
  printerIds: string[] | (() => string[]);
  /** Added to every heartbeat. The env-mode relay leaves it out. */
  heartbeatIdentity?: () => HeartbeatIdentity;
  signal?: (signal: RelaySignal) => void;
  version?: string;
  /** Most jobs held locally at once. */
  maxSpool?: number;
  claimLimit?: number;
  pollMs?: number;
  /** Keep `pollMs` for every sleep instead of the cloud's poll hint (default: honour the hint). For a relay that runs with its own short test interval. */
  ignorePollHint?: boolean;
  heartbeatMs?: number;
  /** Wait after the cloud rejects the credentials, so a revoked relay does not hammer it. */
  authBackoffMs?: number;
  log?: RelayLogger;
  now?: () => Date;
  /** Monotonic elapsed milliseconds for heartbeat cadence; never the host wall clock. */
  monotonicNow?: () => number;
};

/** Bounds on the cloud's poll hint, so a bad value can neither spin the loop nor stall it. */
const POLL_HINT_MIN_MS = 1_000;
const POLL_HINT_MAX_MS = 10_000;

/** The hint as a clamped interval, or null when the cloud sent none (an older cloud) or something else. */
export function clampPollHint(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.min(Math.max(Math.round(value), POLL_HINT_MIN_MS), POLL_HINT_MAX_MS);
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export class Relay {
  private readonly maxSpool: number;
  private readonly claimLimit: number;
  private readonly pollMs: number;
  private readonly heartbeatMs: number;
  private readonly authBackoffMs: number;
  private readonly log: RelayLogger;
  private readonly now: () => Date;
  private readonly monotonicNow: () => number;

  private chain: Promise<unknown> = Promise.resolve();
  private stopped = true;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private authBlocked = false;
  private holdsLock = false;

  private paused = false;
  /** A test label is being written; real sends wait for it. */
  private testing = false;
  /** Settles when the test label now being written has left the transport. */
  private testSend: Promise<void> | null = null;
  /** Set by stop() and kept until the next start(): no new claims or sends. */
  private halted = false;
  private startup: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;

  private lastHeartbeatAt: number | null = null;
  private knownPrinters: Array<PrinterTarget & { id: string }> = [];
  /** True once a heartbeat answer has been received by this process. */
  private heartbeatAnswered = false;
  private readonly busy = new Set<string>();
  /** Jobs this process is working right now, from the start of a send to the end of its report. */
  private readonly live = new Set<string>();
  /** Every real send in progress, so stop() can wait for each of them. */
  private readonly activeSends = new Set<Promise<unknown>>();
  /** Monotonic ms when this process received each job's claim. Not persisted: a reading does not survive a restart. */
  private readonly claimedAt = new Map<string, number>();
  /** The last claim filled its batch, so the next cycle claims at once. Cleared at the start of every cycle. */
  private repollNow = false;
  /** The cloud's poll hint (`X-Relay-Poll-After-Ms`, surfaced by the API client as `pollAfterMs`) from the latest claim, clamped. Used for one sleep, then cleared. */
  private pollHintMs: number | null = null;

  constructor(private readonly options: RelayOptions) {
    this.maxSpool = options.maxSpool ?? 20;
    this.claimLimit = options.claimLimit ?? 5;
    this.pollMs = options.pollMs ?? 2_000;
    this.heartbeatMs = options.heartbeatMs ?? 15_000;
    this.authBackoffMs = options.authBackoffMs ?? 30_000;
    this.log = options.log ?? (() => undefined);
    this.now = options.now ?? (() => new Date());
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
  }

  /** One full cycle. Calls are serialized, so ticks never overlap. */
  tick(): Promise<void> {
    const run = this.chain.then(() => this.runTick());
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Throws SpoolLockedError when another relay process already owns the spool. */
  start(): Promise<void> {
    if (this.startup) return this.startup;
    const run = this.begin();
    this.startup = run;
    run.catch(() => {
      if (this.startup === run) this.startup = null;
    });
    return run;
  }

  private async begin() {
    this.options.signal?.({ kind: "reconciliation", value: "pending" });
    await this.options.spool.acquireLock();
    this.holdsLock = true;
    // stop() arrived while the lock was being taken: do not start a loop.
    if (this.stopping) return;
    // Printer eligibility comes from a heartbeat answer received in this start
    // cycle, never from an earlier one: the cloud may have disabled or removed a
    // printer while the relay was stopped.
    this.forgetPrinters();
    this.stopped = false;
    this.halted = false;
    this.loop = this.runLoop();
  }

  private async runLoop() {
    while (!this.stopped) {
      this.pollHintMs = null;
      try {
        await this.tick();
      } catch (error) {
        this.log("error", `cycle failed: ${errorText(error)}`);
      }
      if (this.stopped) break;
      // A full claim batch means more jobs are probably waiting. Auth backoff still applies.
      if (this.repollNow && !this.authBlocked) {
        this.repollNow = false;
        continue;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          resolve,
          this.authBlocked ? this.authBackoffMs : (this.pollHintMs ?? this.pollMs),
        );
        this.pollHintMs = null;
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }

  /** No new claims and no new sends. A send that is already writing finishes. */
  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.wake?.();
  }

  /** Wake a sleeping poll loop, for example once the printer list has arrived. */
  nudge() {
    this.wake?.();
  }

  get isPaused() {
    return this.paused;
  }

  /**
   * Stop claiming and sending, wait for a send that is already writing, then
   * release the spool. Resolves only once nothing of this relay is in flight.
   * Calling it again while it runs returns the same promise.
   */
  stop(): Promise<void> {
    this.stopping ??= this.halt().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  private async halt() {
    this.options.signal?.({ kind: "reconciliation", value: "pending" });
    this.halted = true;
    this.stopped = true;
    this.wake?.();
    await this.startup?.catch(() => undefined);
    await this.loop;
    await this.chain;
    // Never release the spool, or report stopped, while any send is open:
    // every real send, and a test label (written outside the loop and chain).
    while (this.activeSends.size > 0) await Promise.allSettled([...this.activeSends]);
    await this.testSend;
    // Current-run counters do not include recovered spool entries. Read the
    // durable spool while the lock is still held; any residue blocks an update.
    const spoolEmpty = await this.options.spool.isReconciled();
    this.forgetPrinters();
    this.loop = null;
    this.startup = null;
    if (this.holdsLock) {
      await this.options.spool.releaseLock();
      this.holdsLock = false;
    }
    this.options.signal?.({ kind: "reconciliation", value: spoolEmpty ? "complete" : "pending" });
  }

  /** Drop everything learned from heartbeat answers, so the next cycle asks again before any send. */
  private forgetPrinters() {
    this.knownPrinters = [];
    this.heartbeatAnswered = false;
    this.lastHeartbeatAt = null;
  }

  /** Why a test label cannot go out right now, or null. Cheap, so callers can ask before fetching one. */
  testSendBlocker(): "paused" | "busy" | null {
    if (!this.accepting) return "paused";
    if (this.testing || this.busy.size > 0) return "busy";
    return null;
  }

  /**
   * Write a test label to one of this relay's printers. It is not a job: no
   * spool entry, no claim, no `sending` or report call, so a test can never be
   * retried or recorded as a real print. Refused while paused or while any real
   * send is in flight. The ZPL is never logged.
   */
  async sendTestLabel(printerId: string, zpl: string): Promise<TestSendResult> {
    const blocked = this.testSendBlocker();
    if (blocked) return { kind: "refused", reason: blocked };
    // Only an enabled printer this relay is configured for, as the cloud's last
    // heartbeat answer listed it. CUPS ignores the address, but the printer
    // still has to be one of those: a disabled or unknown one gets nothing.
    const target = this.knownPrinters.find((printer) => printer.id === printerId);
    if (!target || !this.canSendTo(printerId)) {
      return { kind: "refused", reason: "printer_unavailable" };
    }

    // Nothing awaits between the check above and these lines, so no real send
    // can start in between.
    this.testing = true;
    this.markBusy(printerId);
    try {
      const sending = this.options.transport.send(target, zpl, {
        // A pause or stop that lands while the connection is opening must win:
        // decline here and the transport writes nothing. A send already past
        // this gate finishes, and stop() waits for it.
        beforeWrite: async () => this.accepting,
      });
      this.testSend = sending.then(
        () => undefined,
        () => undefined,
      );
      const result = await sending;
      // Only our own gate aborts a test label, and only for a pause or stop.
      if (result.kind === "aborted") return { kind: "refused", reason: "paused" };
      const outcome = result.kind;
      this.log(outcome === "sent" ? "info" : "warn", `test label ${outcome}`, { printerId });
      return { kind: "done", outcome };
    } finally {
      this.testing = false;
      this.testSend = null;
      this.markIdle(printerId);
    }
  }

  /** Monotonic ms since this process received the job's claim, or undefined for a claim from an earlier run. */
  private elapsedSinceClaim(jobId: string): number | undefined {
    const start = this.claimedAt.get(jobId);
    return start === undefined ? undefined : Math.max(0, Math.round(this.monotonicNow() - start));
  }

  /** What the cloud is told about a job on a sending or report call. JSON drops unset fields. */
  private traceOf(entry: { lifecycleId?: string }, elapsedMs: number | undefined): RelayTrace {
    return { lifecycleId: entry.lifecycleId, elapsedMs };
  }

  /**
   * Printers drain in parallel, so `inFlight` follows the set of printers with
   * a send open (real or test), not the last one to finish.
   */
  private markBusy(printerId: string) {
    this.busy.add(printerId);
    this.options.signal?.({ kind: "inFlight", value: true });
  }

  private markIdle(printerId: string) {
    this.busy.delete(printerId);
    this.options.signal?.({ kind: "inFlight", value: this.busy.size > 0 });
  }

  private get accepting() {
    return !this.paused && !this.halted;
  }

  /** Whether a new send may begin: not paused, not stopping, no test label being written. */
  private get mayStartSend() {
    return this.accepting && !this.testing;
  }

  /**
   * Allow-list, not deny-list: a printer is sent to only when it is one of this
   * relay's configured printers AND the cloud's heartbeat answer, received by
   * this process, lists it as enabled. Until that first answer nothing is known,
   * so a claimed entry left in the spool by an earlier run waits untouched; a
   * printer the cloud has since disabled or removed never gets a byte.
   */
  private canSendTo(printerId: string) {
    return (
      this.printerIds.includes(printerId) &&
      this.knownPrinters.some((printer) => printer.id === printerId)
    );
  }

  private mayStartSendTo(printerId: string) {
    return this.mayStartSend && this.canSendTo(printerId);
  }

  private get printerIds() {
    const { printerIds } = this.options;
    const all = typeof printerIds === "function" ? printerIds() : printerIds;
    return all.filter((id) => !this.handedOver.has(id));
  }

  /** Printers the cloud told us moved to another host. Never claimed again until the list is refreshed. */
  private readonly handedOver = new Set<string>();

  /** The cloud's printer list was just re-read: it is the authority on what this relay serves. */
  forgetHandedOver() {
    this.handedOver.clear();
  }

  private markHandedOver(ids: string[]) {
    const fresh = ids.filter((id) => !this.handedOver.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) this.handedOver.add(id);
    this.log("warn", "printers moved to another host; no longer claiming them", { printerIds: fresh });
    this.options.signal?.({ kind: "handedOver", printerIds: fresh });
  }

  private async runTick() {
    this.options.signal?.({ kind: "reconciliation", value: "pending" });
    try {
      this.authBlocked = false;
      this.repollNow = false;
      // Once the cloud rejects the credentials, every further call this cycle
      // would be rejected too. Stop here and let the backoff run.
      // Learn which printers are enabled before the first send of this process.
      if (!this.heartbeatAnswered && !this.halted) {
        await this.guarded("heartbeat", () => this.heartbeatIfDue());
        if (this.authBlocked) return;
      }
      await this.guarded("drain", () => this.drain());
      if (this.authBlocked) return;
      if (this.accepting) await this.guarded("claim", () => this.claimNew());
      if (this.authBlocked) return;
      await this.guarded("drain", () => this.drain());
      if (this.authBlocked) return;
      if (!this.halted) await this.guarded("heartbeat", () => this.heartbeatIfDue());
    } finally {
      // A failed read leaves pending in place. No payload or job identifier is
      // exposed, and persisted entries from an earlier process cannot be lost
      // behind this process's zeroed counters.
      const empty = await this.options.spool.isReconciled();
      // Once stop begins, only halt() may confirm completion, after the lock
      // was released. An overlapping tick must not leave a stale complete
      // signal behind if shutdown later fails.
      this.options.signal?.({ kind: "reconciliation", value: empty && !this.halted ? "complete" : "pending" });
    }
  }

  /** One failing stage (cloud down, bad credentials) must not skip the others. */
  private async guarded(stage: string, run: () => Promise<void>) {
    try {
      await run();
    } catch (error) {
      if (error instanceof RelayAuthError) {
        this.authBlocked = true;
        this.log("error", error.message, { stage });
      } else if (error instanceof RelayNetworkError) {
        this.log("warn", `cloud unreachable: ${error.message}`, { stage });
      } else {
        this.log("error", `unexpected failure: ${errorText(error)}`, { stage });
      }
    }
  }

  private async claimNew() {
    const printerIds = this.printerIds;
    if (printerIds.length === 0) return;
    const held = (await this.options.spool.list()).length;
    const room = this.maxSpool - held;
    if (room <= 0) return;
    // Paused or stopped while the spool was being read: do not ask for work.
    if (!this.accepting) return;

    const requested = Math.min(this.claimLimit, room);
    let answer;
    try {
      answer = await this.options.api.claim(printerIds, requested);
    } catch (error) {
      // Terminal for these printers, not a failure of the cloud: stop asking for them and keep the rest.
      if (error instanceof RelayPrinterHandedOverError) {
        this.markHandedOver(error.printerIds);
        return;
      }
      throw error;
    }
    const { jobs, rejectedPrinterIds } = answer;
    this.pollHintMs = this.options.ignorePollHint ? null : clampPollHint(answer.pollAfterMs);
    const receivedAt = this.monotonicNow();
    if (answer.handedOverPrinterIds?.length) this.markHandedOver(answer.handedOverPrinterIds);
    if (rejectedPrinterIds.length > 0) {
      this.log("warn", "cloud does not assign these printers to this relay", {
        rejectedPrinterIds,
      });
    }
    let added = 0;
    for (const job of jobs) {
      if (await this.options.spool.addClaimed(job, this.now())) {
        added += 1;
        this.claimedAt.set(job.id, receivedAt);
        this.options.signal?.({ kind: "claimed" });
      }
      this.log("info", "claimed job", { jobId: job.id, printerId: job.printerId });
    }
    // Repoll only when this claim filled its batch with jobs the spool took. A batch of jobs already spooled adds nothing, so it waits.
    this.repollNow = added > 0 && added >= requested;
  }

  /** Work every spooled entry. Different printers run in parallel, one printer at a time. */
  private async drain() {
    const byPrinter = new Map<string, SpoolEntry[]>();
    for (const entry of await this.options.spool.list()) {
      byPrinter.set(entry.printerId, [...(byPrinter.get(entry.printerId) ?? []), entry]);
    }
    // Settle every printer's task before returning. If one printer's task
    // rejected early (a 401), the others would still be mid-send while the
    // caller went on to recover `sending` entries and let stop() release the lock.
    const settled = await Promise.allSettled(
      [...byPrinter.values()].map(async (entries) => {
        for (let index = 0; index < entries.length;) {
          const entry = entries[index];
          // A single CUPS queue may accept multiple complete ZPL documents in
          // one lp invocation, but every job keeps its own durable send marker,
          // cloud handshake and outcome. Never mix printers or unclaimed work.
          const batch: ClaimedEntry[] = [];
          if (entry.stage === "claimed" && this.options.transport.sendBatch) {
            for (const candidate of entries.slice(index, index + this.claimLimit)) {
              if (candidate.stage !== "claimed") break;
              if ((await this.options.spool.sendMarker(candidate.id)) !== "none") break;
              batch.push(candidate);
            }
          }
          if (batch.length >= 2) {
            try {
              await this.processBatch(batch);
            } catch (error) {
              if (error instanceof RelayAuthError) throw error;
              this.log("warn", `batch of ${batch.length} jobs will be recovered: ${errorText(error)}`);
            }
            index += batch.length;
            continue;
          }
          try {
            await this.processEntry(entry);
          } catch (error) {
            if (error instanceof RelayAuthError) throw error;
            this.log("warn", `job ${entry.id} will be retried: ${errorText(error)}`);
          }
          index++;
        }
      }),
    );
    const failed = settled.find((result) => result.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }

  private async processEntry(entry: SpoolEntry) {
    // This process is already working the job. Whatever stage the disk shows is
    // its own progress, not a leftover from a dead sender: leave it alone.
    if (this.live.has(entry.id)) return;
    if (entry.stage === "report") return this.deliver(entry);

    if (entry.stage === "sending") {
      // The previous run stopped between opening the connection and recording
      // the result. Bytes may have reached the printer, so never resend.
      return this.recordAndDeliver(
        entry,
        "ambiguous",
        "relay stopped while sending; outcome unknown",
      );
    }
    // A send marker without a `sending` stage means a process took the right
    // to write and died before recording it. Bytes may have gone out.
    const marker = await this.options.spool.sendMarker(entry.id);
    if (marker === "held") return;
    if (marker === "stale") {
      return this.recordAndDeliver(
        entry,
        "ambiguous",
        "relay stopped while starting a send; outcome unknown",
      );
    }
    // Paused or stopping: the entry stays claimed. It prints after resume or a
    // restart, or the cloud refuses its late `sending` and it is dropped.
    // A test label in progress holds the printer for a moment too.
    if (!this.mayStartSendTo(entry.printerId)) return;
    return this.trackSend([entry], () => this.print(entry));
  }

  private async processBatch(entries: readonly ClaimedEntry[]) {
    if (entries.some((entry) => this.live.has(entry.id))) return;
    if (!this.mayStartSendTo(entries[0].printerId)) return;
    return this.trackSend(entries, () => this.printBatch(entries));
  }

  private async trackSend(entries: readonly ClaimedEntry[], run: () => Promise<void>) {
    for (const entry of entries) this.live.add(entry.id);
    const send = run();
    this.activeSends.add(send);
    try {
      await send;
    } finally {
      this.activeSends.delete(send);
      for (const entry of entries) this.live.delete(entry.id);
    }
  }

  /** One CUPS submission, independently durable cloud outcomes for every label. */
  private async printBatch(entries: readonly ClaimedEntry[]) {
    const { spool, api, transport } = this.options;
    if (!transport.sendBatch || entries.length < 2) return;
    const printerId = entries[0].printerId;
    this.markBusy(printerId);
    try {
      const result = await transport.sendBatch(
        entries.map((entry) => ({ target: entry, zpl: entry.zpl })),
        {
          beforeWrite: async () => {
            if (!this.mayStartSendTo(printerId)) return false;
            const staged: ClaimedEntry[] = [];
            let committed = false;
            try {
              // Stage ALL jobs as sending before the first byte reaches CUPS.
              // If the process dies mid-submission, restart reports each staged
              // job ambiguous instead of silently printing it again.
              for (const entry of entries) {
                if (!this.mayStartSendTo(printerId)) return false;
                if (!(await spool.claimSend(entry.id))) return false;
                staged.push(entry);
                await spool.write({ ...stripPayload(entry), stage: "sending" });
                if (!this.mayStartSendTo(printerId)) return false;
                const answer = await api.sending(entry.id, entry.claimToken, this.traceOf(entry, this.elapsedSinceClaim(entry.id)));
                if (answer.kind !== "ok") {
                  // This claim expired before any printer bytes were written.
                  await spool.remove(entry.id);
                  staged.pop();
                  this.claimedAt.delete(entry.id);
                  return false;
                }
              }
              if (!this.mayStartSendTo(printerId)) return false;
              committed = true;
              return true;
            } finally {
              if (!committed) {
                // No bytes were offered to lp: reset the other valid jobs to
                // claimed, so their existing cloud leases can be checked again.
                // A crash during rollback fails closed as an ambiguous send.
                for (const entry of staged.reverse()) {
                  await spool.write(entry);
                  await spool.releaseSend(entry.id);
                }
              }
            }
          },
        },
      );
      if (result.kind === "aborted") return;
      const outcome: ReportOutcome = result.kind === "sent" ? "sent" : result.kind === "unsent" ? "failed" : "ambiguous";
      // One failed cloud report must not prevent the other label results from
      // reaching durable local report stage. Each will retry reporting later.
      const settled = await Promise.allSettled(entries.map((entry) =>
        this.recordAndDeliver(entry, outcome, result.kind === "sent" ? undefined : result.error, this.elapsedSinceClaim(entry.id)),
      ));
      // Rejected credentials outrank a network failure on another label, so
      // the relay still backs off instead of retrying with a dead token.
      const rejected = settled.filter((item): item is PromiseRejectedResult => item.status === "rejected");
      const auth = rejected.find((item) => item.reason instanceof RelayAuthError);
      if (auth) throw auth.reason;
      if (rejected.length > 0) throw rejected[0].reason;
    } finally {
      this.markIdle(printerId);
    }
  }

  private async print(entry: ClaimedEntry) {
    const { spool, api, transport } = this.options;
    this.markBusy(entry.printerId);
    try {
      const result = await transport.send(entry, entry.zpl, {
        beforeWrite: async () => {
          // Paused or stopped while the connection was opening: nothing has
          // been committed, so leave the job claimed and write nothing.
          if (!this.mayStartSendTo(entry.printerId)) return false;
          // Exclusive right to write this job, across processes. The loser
          // writes nothing and leaves the entry to the winner.
          if (!(await spool.claimSend(entry.id))) {
            this.log("warn", "another sender holds this job; skipped", { jobId: entry.id });
            return false;
          }
          // A pause or stop that landed while the marker was being taken wins:
          // give the marker back and leave the entry claimed.
          if (!this.mayStartSend) {
            await spool.releaseSend(entry.id);
            return false;
          }
          // From here the entry no longer needs its payload: `entry.zpl` in
          // memory is what gets written, and a restart reports it ambiguous.
          await spool.write({ ...stripPayload(entry), stage: "sending" });
          // Last check before the cloud is told. If the pause won while the
          // stage was being recorded, put the entry back as it was.
          if (!this.mayStartSend) {
            await spool.write(entry);
            await spool.releaseSend(entry.id);
            return false;
          }
          let answer: Awaited<ReturnType<typeof api.sending>>;
          try {
            answer = await api.sending(entry.id, entry.claimToken, this.traceOf(entry, this.elapsedSinceClaim(entry.id)));
          } catch (error) {
            // Nothing was written, so the entry is safe to retry later.
            await spool.write(entry);
            await spool.releaseSend(entry.id);
            throw error;
          }
          if (answer.kind !== "ok") {
            // The cloud already gave this job to someone else or expired it.
            await spool.remove(entry.id);
            this.claimedAt.delete(entry.id);
            this.log("warn", "claim no longer valid; dropped before sending", {
              jobId: entry.id,
            });
            return false;
          }
          // A pause or stop that landed while the cloud was answering still
          // wins: write nothing. The cloud already holds the job as `sending`
          // (a `failed` report from there would send it to review), so put the
          // entry back as claimed, exactly as when the answer is lost. Its
          // retried `sending` is accepted again, so it prints once after resume
          // or restart, or is dropped if the lease has run out meanwhile.
          if (!this.mayStartSendTo(entry.printerId)) {
            await spool.write(entry);
            await spool.releaseSend(entry.id);
            return false;
          }
          return true;
        },
      });

      const elapsedMs = this.elapsedSinceClaim(entry.id);
      switch (result.kind) {
        case "sent":
          return this.recordAndDeliver(entry, "sent", undefined, elapsedMs);
        case "unsent":
          return this.recordAndDeliver(entry, "failed", result.error, elapsedMs);
        case "ambiguous":
          return this.recordAndDeliver(entry, "ambiguous", result.error, elapsedMs);
        case "aborted":
          return;
      }
    } finally {
      this.markIdle(entry.printerId);
    }
  }

  private async recordAndDeliver(
    entry: SpoolEntry,
    outcome: ReportOutcome,
    error?: string,
    elapsedMs?: number,
  ) {
    const recorded: ReportEntry = {
      ...stripPayload(entry),
      stage: "report",
      outcome,
      error,
      ...(elapsedMs === undefined ? {} : { elapsedMs }),
    };
    this.claimedAt.delete(entry.id);
    await this.options.spool.write(recorded);
    this.options.signal?.({ kind: "outcome", outcome });
    this.log(outcome === "sent" ? "info" : "warn", `job ${outcome}`, {
      jobId: entry.id,
      error,
    });
    await this.deliver(recorded);
  }

  private async deliver(entry: ReportEntry) {
    if (!entry.outcome) return;
    await this.options.api.report(entry.id, entry.claimToken, entry.outcome, entry.error, this.traceOf(entry, entry.elapsedMs));
    await this.options.spool.remove(entry.id);
  }

  private async probeAll() {
    return Promise.all(
      this.knownPrinters.map(async (printer) => {
        // A printer mid-send is connected by definition; do not open a second socket.
        const { transport } = this.options;
        const result: ProbeResult = this.busy.has(printer.id)
          ? { reachable: true, ...(transport.statusUnknown ? { status: "status_unknown" } : {}) }
          : await transport.probe(printer);
        return {
          printerId: printer.id,
          reachable: result.reachable,
          checkedAt: this.now().toISOString(),
          ...(result.error ? { error: result.error } : {}),
          ...(result.status ? { status: result.status } : {}),
        };
      }),
    );
  }

  private async heartbeatIfDue() {
    const nowMs = this.monotonicNow();
    if (this.lastHeartbeatAt !== null && nowMs - this.lastHeartbeatAt < this.heartbeatMs) return;

    const printerIds = this.printerIds;
    if (printerIds.length === 0) return;
    this.lastHeartbeatAt = nowMs;

    const send = async () =>
      this.options.api.heartbeat({
        printerIds,
        relayVersion: this.options.version ?? "dev",
        spoolDepth: (await this.options.spool.list()).length,
        probes: await this.probeAll(),
        ...this.options.heartbeatIdentity?.(),
      });

    let first: Awaited<ReturnType<typeof send>>;
    try {
      first = await send();
    } catch (error) {
      // Nothing is known about the printers yet, so try again next cycle
      // rather than waiting out the heartbeat interval.
      if (!this.heartbeatAnswered) this.lastHeartbeatAt = null;
      throw error;
    }
    const hadAddresses = this.knownPrinters.length > 0;
    this.knownPrinters = first.printers.filter((p) => p.enabled);
    this.heartbeatAnswered = true;
    // The first beat only learns where the printers are; report reachability now.
    if (!hadAddresses && this.knownPrinters.length > 0) {
      await send();
    }
  }
}
