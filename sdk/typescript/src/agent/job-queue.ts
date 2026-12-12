import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { AgentTurnDispositionError } from "./completion.js";
import type { AgentCompletionEvidence, AgentTurnDisposition } from "./types.js";

export type AgentJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled" | "uncertain";

export type AgentJobReconciliationOutcome = "succeeded" | "not_applied";

export interface AgentJobReconciliation {
  outcome: AgentJobReconciliationOutcome;
  note: string;
  reconciledAt: string;
}

export interface AgentJobInput {
  type: string;
  payload: Record<string, unknown>;
  metadata?: Record<string, string>;
  priority?: number;
  maxAttempts?: number;
  timeoutMs?: number;
  sideEffectRisk?: boolean;
  idempotencyKey?: string;
  /** 成功结果需要由客户端投递到角色会话，并由服务端持久确认。 */
  deliveryRequired?: boolean;
}

export interface AgentJobResult {
  summary: string;
  artifactRefs?: string[];
  data?: unknown;
}

export interface AgentJobCheckpoint {
  at: string;
  progress?: number;
  status: string;
  data?: unknown;
}

export interface AgentJobRecord extends AgentJobInput {
  id: string;
  status: AgentJobStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  availableAt: string;
  workerId?: string;
  leaseUntil?: string;
  startedAt?: string;
  completedAt?: string;
  cancellationRequested?: boolean;
  error?: string;
  result?: AgentJobResult;
  checkpoints: AgentJobCheckpoint[];
  deliveredAt?: string;
  uncertainAt?: string;
  reconciliation?: AgentJobReconciliation;
  /** Semantic task outcome; kept separate from lease/retry status. */
  disposition?: AgentTurnDisposition;
}

export interface FileAgentJobQueueOptions {
  leaseMs?: number;
  maxJobs?: number;
  retryBaseDelayMs?: number;
  onChange?: (event: AgentJobQueueEvent) => void;
}

export interface AgentJobQueueEvent {
  action: "enqueued" | "claimed" | "checkpoint" | "completed" | "failed" | "cancelled" | "retried" | "recovered" | "uncertain" | "reconciled" | "delivered" | "deleted";
  job: Pick<AgentJobRecord, "id" | "status" | "updatedAt">;
}

interface JobFile {
  version: 1;
  jobs: AgentJobRecord[];
}

type TaskRunCursor = Pick<AgentJobRecord, "createdAt" | "id">;

function compareTaskRuns(a: TaskRunCursor, b: TaskRunCursor): number {
  return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
}

export function agentJobTaskId(job: AgentJobRecord): string | undefined {
  const artifact = job.result?.data as { artifact?: { taskId?: unknown } } | undefined;
  const id = job.payload.taskId || job.metadata?.workTaskId || artifact?.artifact?.taskId;
  return typeof id === "string" && id ? id : undefined;
}

const DEFAULTS: Required<Omit<FileAgentJobQueueOptions, "onChange">> = {
  leaseMs: 5 * 60_000,
  maxJobs: 1_000,
  retryBaseDelayMs: 2_000,
};
const DEFAULT_JOB_TIMEOUT_MS = 30 * 60_000;

/** 持久任务队列。高副作用任务崩溃后转人工复核，不会无条件自动重放。 */
export class FileAgentJobQueue {
  private readonly options: Required<Omit<FileAgentJobQueueOptions, "onChange">>;
  private readonly onChange?: FileAgentJobQueueOptions["onChange"];
  private readonly jobs = new Map<string, AgentJobRecord>();
  private readonly listeners = new Set<(event: AgentJobQueueEvent) => void>();

  constructor(private readonly file: string, options: FileAgentJobQueueOptions = {}) {
    this.options = {
      leaseMs: options.leaseMs ?? DEFAULTS.leaseMs,
      maxJobs: options.maxJobs ?? DEFAULTS.maxJobs,
      retryBaseDelayMs: options.retryBaseDelayMs ?? DEFAULTS.retryBaseDelayMs,
    };
    this.onChange = options.onChange;
    mkdirSync(dirname(file), { recursive: true });
    this.load();
    // A different process may still own an unexpired lease; only recover it
    // after expiry so opening a second queue cannot steal active work.
    this.recoverStale();
  }

  enqueue(input: AgentJobInput): AgentJobRecord {
    if (!input.type.trim()) throw new Error("Agent job type is required");
    if (input.idempotencyKey) {
      const existing = [...this.jobs.values()].find((job) =>
        job.idempotencyKey === input.idempotencyKey &&
        (job.status === "queued" || job.status === "running" || job.status === "succeeded" || job.status === "uncertain"));
      if (existing) return structuredClone(existing);
    }
    const now = new Date().toISOString();
    const job: AgentJobRecord = {
      ...input,
      payload: sanitizeValue(input.payload),
      metadata: input.metadata ? sanitizeValue(input.metadata) : undefined,
      id: randomUUID(),
      status: "queued",
      attempts: 0,
      priority: finiteNumber(input.priority, 0),
      maxAttempts: Math.min(10, Math.max(1, finiteNumber(input.maxAttempts, 3))),
      timeoutMs: Math.min(24 * 60 * 60_000, Math.max(1_000, finiteNumber(input.timeoutMs, DEFAULT_JOB_TIMEOUT_MS))),
      sideEffectRisk: input.sideEffectRisk ?? false,
      createdAt: now,
      updatedAt: now,
      availableAt: now,
      checkpoints: [],
    };
    const previous = new Map(this.jobs);
    this.jobs.set(job.id, job);
    try {
      this.prune();
      this.save();
    } catch (error) {
      // A failed disk write must not leave an in-memory idempotency hit that
      // could later be mistaken for a durable scheduled occurrence.
      this.jobs.clear();
      for (const [id, existing] of previous) this.jobs.set(id, existing);
      throw error;
    }
    this.emitChange("enqueued", job);
    return structuredClone(job);
  }

  claimNext(workerId: string, now = new Date()): AgentJobRecord | null {
    return this.withClaimLock(() => {
      // Each process has its own in-memory snapshot. Refresh it while holding
      // the cross-process lock so a second worker observes the first claim.
      this.load(true);
      const next = [...this.jobs.values()]
      .filter((job) => job.status === "queued" && Date.parse(job.availableAt) <= now.getTime())
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0) || a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) return null;
    const nowIso = now.toISOString();
    next.status = "running";
    next.workerId = workerId;
    next.attempts++;
    next.startedAt = nowIso;
    next.updatedAt = nowIso;
    next.leaseUntil = new Date(now.getTime() + this.options.leaseMs).toISOString();
    next.cancellationRequested = false;
    delete next.error;
    this.save();
      this.emitChange("claimed", next);
      return structuredClone(next);
    });
  }

  /**
   * 最早一个排队任务可被领取的时刻；没有排队任务返回 null。
   * 过滤条件与 claimNext 一致，好让 worker 按退避醒来而不是等兜底轮询。
   */
  nextAvailableAt(): number | null {
    let earliest: number | null = null;
    for (const job of this.jobs.values()) {
      if (job.status !== "queued") continue;
      const at = Date.parse(job.availableAt);
      if (Number.isNaN(at)) continue;
      if (earliest === null || at < earliest) earliest = at;
    }
    return earliest;
  }

  heartbeat(id: string, workerId: string, checkpoint?: Omit<AgentJobCheckpoint, "at">): void {
    const job = this.requireRunning(id, workerId);
    const now = new Date();
    job.updatedAt = now.toISOString();
    job.leaseUntil = new Date(now.getTime() + this.options.leaseMs).toISOString();
    if (checkpoint) {
      job.checkpoints.push({ ...checkpoint, data: sanitizeValue(checkpoint.data), at: now.toISOString() });
      if (job.checkpoints.length > 100) job.checkpoints.splice(0, job.checkpoints.length - 100);
    }
    this.save();
    this.emitChange("checkpoint", job);
  }

  complete(id: string, workerId: string, result: AgentJobResult): AgentJobRecord {
    const job = this.requireRunning(id, workerId);
    const evidence = jobResultEvidence(result);
    if (!evidence.length) throw new Error("A successful Agent job requires non-empty text, an artifact, or structured result data");
    const now = new Date().toISOString();
    job.status = "succeeded";
    job.result = sanitizeValue(result);
    job.disposition = { state: "completed", evidence };
    job.updatedAt = now;
    job.completedAt = now;
    delete job.leaseUntil;
    this.save();
    this.emitChange("completed", job);
    return structuredClone(job);
  }

  fail(id: string, workerId: string, error: unknown): AgentJobRecord {
    const job = this.requireRunning(id, workerId);
    const now = new Date();
    job.error = redactText(error instanceof Error ? error.message : String(error));
    job.updatedAt = now.toISOString();
    delete job.leaseUntil;
    if (job.sideEffectRisk) {
      job.status = "uncertain";
      job.uncertainAt = now.toISOString();
      delete job.completedAt;
    } else if (!job.cancellationRequested && job.attempts < (job.maxAttempts ?? 1)) {
      job.status = "queued";
      const delay = this.options.retryBaseDelayMs * Math.pow(2, Math.max(0, job.attempts - 1));
      job.availableAt = new Date(now.getTime() + delay).toISOString();
    } else {
      job.status = job.cancellationRequested ? "cancelled" : "failed";
      if (job.cancellationRequested) job.disposition = { state: "cancelled", reason: job.error };
      job.completedAt = now.toISOString();
    }
    this.save();
    this.emitChange(job.status === "uncertain" ? "uncertain" : "failed", job);
    return structuredClone(job);
  }

  cancel(id: string): AgentJobRecord {
    const job = this.require(id);
    const now = new Date().toISOString();
    job.cancellationRequested = true;
    job.disposition = { state: "cancelled", reason: "Agent job cancelled" };
    job.updatedAt = now;
    if (job.status === "queued") {
      job.status = "cancelled";
      job.completedAt = now;
    }
    this.save();
    this.emitChange("cancelled", job);
    return structuredClone(job);
  }

  retry(id: string, options: { confirmSideEffect?: boolean } = {}): AgentJobRecord {
    const job = this.require(id);
    if (job.disposition?.state === "waiting_input" || job.disposition?.state === "blocked") {
      throw new Error("This semantic outcome cannot resume in place; create a new Agent job with the required input or changed conditions");
    }
    if (job.status !== "failed" && job.status !== "cancelled") {
      if (job.status === "uncertain") throw new Error("Uncertain jobs must be reconciled before retry");
      throw new Error("Only failed or cancelled jobs can be retried");
    }
    if (job.sideEffectRisk && !options.confirmSideEffect) {
      throw new Error("Retrying this side-effecting job requires explicit confirmation");
    }
    const now = new Date().toISOString();
    job.status = "queued";
    job.attempts = 0;
    job.updatedAt = now;
    job.availableAt = now;
    job.cancellationRequested = false;
    delete job.completedAt;
    delete job.workerId;
    delete job.leaseUntil;
    delete job.result;
    delete job.deliveredAt;
    delete job.error;
    delete job.uncertainAt;
    delete job.reconciliation;
    delete job.disposition;
    this.save();
    this.emitChange("retried", job);
    return structuredClone(job);
  }

  reconcile(
    id: string,
    outcome: AgentJobReconciliationOutcome,
    note: string,
    result?: AgentJobResult,
  ): AgentJobRecord {
    const job = this.require(id);
    if (job.status !== "uncertain") throw new Error("Only uncertain jobs can be reconciled");
    const cleanNote = redactText(note.trim());
    if (!cleanNote) throw new Error("A reconciliation note is required");
    const successfulEvidence = outcome === "succeeded" ? jobResultEvidence(result ?? job.result ?? { summary: "" }) : [];
    if (outcome === "succeeded" && !successfulEvidence.length) {
      throw new Error("A reconciled successful Agent job requires a deliverable result");
    }
    const now = new Date().toISOString();
    job.reconciliation = { outcome, note: cleanNote, reconciledAt: now };
    job.updatedAt = now;
    job.completedAt = now;
    delete job.leaseUntil;
    if (outcome === "succeeded") {
      job.status = "succeeded";
      if (result) {
        job.result = sanitizeValue(result);
      }
      job.disposition = { state: "completed", evidence: successfulEvidence };
      delete job.error;
    } else {
      job.status = "failed";
      job.error = "Reconciliation confirmed that the side effect was not applied";
    }
    this.save();
    this.emitChange("reconciled", job);
    return structuredClone(job);
  }

  settleDisposition(
    id: string,
    workerId: string,
    disposition: Exclude<AgentTurnDisposition, { state: "completed" }>,
  ): AgentJobRecord {
    const job = this.requireRunning(id, workerId);
    const now = new Date().toISOString();
    job.disposition = sanitizeValue(disposition);
    job.error = disposition.state === "waiting_input"
      ? disposition.question
      : disposition.state === "blocked"
        ? disposition.blocker
        : disposition.reason || "Agent job cancelled";
    job.updatedAt = now;
    delete job.leaseUntil;
    const observedWrite = disposition.evidence?.some((item) =>
      (item.kind === "tool_receipt" || item.kind === "tool_attempt") && item.effect === "write") === true;
    if (observedWrite) {
      job.status = "uncertain";
      job.uncertainAt = now;
      delete job.completedAt;
    } else {
      job.status = disposition.state === "cancelled" ? "cancelled" : "failed";
      job.completedAt = now;
    }
    this.save();
    this.emitChange(job.status === "uncertain" ? "uncertain" : "failed", job);
    return structuredClone(job);
  }
  recoverStale(now = new Date(), includeUnexpired = false): number {
    let count = 0;
    const recovered: AgentJobRecord[] = [];
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      if (!includeUnexpired && (!job.leaseUntil || Date.parse(job.leaseUntil) > now.getTime())) continue;
      count++;
      recovered.push(job);
      job.updatedAt = now.toISOString();
      delete job.leaseUntil;
      if (job.sideEffectRisk) {
        job.status = "uncertain";
        job.uncertainAt = now.toISOString();
        delete job.completedAt;
        job.error = includeUnexpired
          ? "Worker stopped before a side-effecting job finished; reconcile the outcome before retry"
          : "Worker lease expired after a side-effecting step; reconcile the outcome before retry";
      } else {
        job.status = "queued";
        job.availableAt = now.toISOString();
        job.error = includeUnexpired ? "Recovered after worker restart" : "Recovered after worker lease expired";
      }
    }
    if (count) {
      this.save();
      for (const job of recovered) this.emitChange("recovered", job);
    }
    return count;
  }

  get(id: string): AgentJobRecord | null {
    const job = this.jobs.get(id);
    return job ? structuredClone(job) : null;
  }

  list(options: { status?: AgentJobStatus; limit?: number } = {}): AgentJobRecord[] {
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    return [...this.jobs.values()]
      .filter((job) => !options.status || job.status === options.status)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((job) => structuredClone(job));
  }

  /** Select by persisted task before limiting the result; updatedAt would reorder old runs. */
  listTaskRuns(taskId: string, options: { before?: TaskRunCursor; limit: number; userId?: string }): AgentJobRecord[] {
    const { before, limit, userId } = options;
    return [...this.jobs.values()]
      .filter((job) => (!userId || !job.metadata?.userId || job.metadata.userId === userId)
        && agentJobTaskId(job) === taskId && (!before || compareTaskRuns(job, before) > 0))
      .sort(compareTaskRuns)
      .slice(0, limit)
      .map((job) => structuredClone(job));
  }

  latestTaskRuns({ taskId: selectedTask, userId }: { taskId?: string; userId?: string } = {}): AgentJobRecord[] {
    const latest = new Map<string, AgentJobRecord>();
    const active = new Map<string, AgentJobRecord>();
    for (const job of this.jobs.values()) {
      const taskId = agentJobTaskId(job);
      if (!taskId || (selectedTask && taskId !== selectedTask)
        || (userId && job.metadata?.userId && job.metadata.userId !== userId)) continue;
      const current = latest.get(taskId);
      if (!current || compareTaskRuns(job, current) < 0) latest.set(taskId, job);
      if (job.status !== "queued" && job.status !== "running") continue;
      const currentActive = active.get(taskId);
      if (!currentActive || compareTaskRuns(job, currentActive) < 0) active.set(taskId, job);
    }
    const olderActive = [...active].flatMap(([taskId, job]) => job.id !== latest.get(taskId)?.id ? [job] : []);
    return [...latest.values(), ...olderActive].map((job) => structuredClone(job));
  }

  /** Subscribe to in-process durable queue changes. The returned function is idempotent. */
  subscribe(listener: (event: AgentJobQueueEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  listPendingDeliveries(options: { limit?: number } = {}): AgentJobRecord[] {
    const limit = Math.min(500, Math.max(1, options.limit ?? 100));
    return [...this.jobs.values()]
      .filter((job) =>
        job.deliveryRequired === true &&
        job.status === "succeeded" &&
        Boolean(job.result?.data) &&
        !job.deliveredAt)
      .sort((a, b) => (a.completedAt ?? a.updatedAt).localeCompare(b.completedAt ?? b.updatedAt))
      .slice(0, limit)
      .map((job) => structuredClone(job));
  }

  acknowledgeDelivery(id: string): AgentJobRecord {
    const job = this.require(id);
    if (job.deliveryRequired !== true || job.status !== "succeeded" || !job.result?.data) {
      throw new Error("Only successful jobs with a deliverable result can be acknowledged");
    }
    if (job.deliveredAt) return structuredClone(job);
    const now = new Date().toISOString();
    job.deliveredAt = now;
    job.updatedAt = now;
    this.save();
    this.emitChange("delivered", job);
    return structuredClone(job);
  }

  deleteMany(ids: string[]): number {
    const unique = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
    const found = unique.flatMap((id) => {
      const job = this.jobs.get(id);
      return job ? [job] : [];
    });
    const active = found.find((job) => job.status === "queued" || job.status === "running");
    if (active) throw new Error(`Active Agent job cannot be deleted: ${active.id}`);
    if (!found.length) return 0;
    for (const job of found) this.jobs.delete(job.id);
    this.save();
    for (const job of found) this.emitChange("deleted", job);
    return found.length;
  }

  private require(id: string): AgentJobRecord {
    const job = this.jobs.get(id);
    if (!job) throw new Error(`Unknown Agent job: ${id}`);
    return job;
  }

  private requireRunning(id: string, workerId: string): AgentJobRecord {
    const job = this.require(id);
    if (job.status !== "running" || job.workerId !== workerId) {
      throw new Error(`Agent job ${id} is not owned by worker ${workerId}`);
    }
    return job;
  }

  private load(replace = false): void {
    if (replace) this.jobs.clear();
    if (!existsSync(this.file)) return;
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8")) as JobFile;
      if (data.version !== 1 || !Array.isArray(data.jobs)) return;
      for (const job of data.jobs) if (job?.id) this.jobs.set(job.id, job);
    } catch {
      // 损坏队列不阻塞主应用；下一次写入会生成有效文件。
    }
  }

  private prune(): void {
    const terminal = [...this.jobs.values()]
      .filter((job) => job.status === "succeeded" || job.status === "failed" || job.status === "cancelled")
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const overflow = Math.max(0, this.jobs.size - this.options.maxJobs);
    if (overflow === 0) return;
    for (const job of terminal.slice(-overflow)) this.jobs.delete(job.id);
  }

  private save(): void {
    const temp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ version: 1, jobs: [...this.jobs.values()] }, null, 2));
    renameSync(temp, this.file);
  }

  private withClaimLock<T>(run: () => T): T {
    const lockFile = `${this.file}.claim-lock`;
    const deadline = Date.now() + 10_000;
    let descriptor: number | undefined;
    while (descriptor === undefined) {
      try {
        descriptor = openSync(lockFile, "wx");
        writeFileSync(descriptor, JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const owner = JSON.parse(readFileSync(lockFile, "utf8")) as { pid?: number };
          if (typeof owner.pid === "number" && owner.pid > 0) {
            try { process.kill(owner.pid, 0); }
            catch (probeError) {
              if ((probeError as NodeJS.ErrnoException).code === "ESRCH") unlinkSync(lockFile);
            }
          }
        } catch (probeError) {
          if ((probeError as NodeJS.ErrnoException).code === "ENOENT") continue;
        }
        if (Date.now() >= deadline) throw new Error("Timed out waiting for the Agent job claim lock");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try { return run(); }
    finally {
      closeSync(descriptor);
      try { unlinkSync(lockFile); } catch { /* Another process may already have recovered the lock. */ }
    }
  }

  private emitChange(action: AgentJobQueueEvent["action"], job: AgentJobRecord): void {
    const event = { action, job: { id: job.id, status: job.status, updatedAt: job.updatedAt } } satisfies AgentJobQueueEvent;
    try {
      this.onChange?.(event);
    } catch {
      // 进度订阅失败不能影响持久队列。
    }
    for (const listener of this.listeners) {
      try { listener(event); }
      catch { /* One observer cannot suppress other queue observers. */ }
    }
  }
}

export interface AgentJobHandlerContext {
  signal: AbortSignal;
  checkpoint: (status: string, progress?: number, data?: unknown) => void;
}

export type AgentJobHandler = (
  job: AgentJobRecord,
  context: AgentJobHandlerContext,
) => Promise<AgentJobResult>;

export interface AgentJobWorkerOptions {
  workerId?: string;
  pollIntervalMs?: number;
}

export class AgentJobWorker {
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly active = new Map<string, AbortController>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = true;
  private executing = false;
  private wakeRequested = false;
  private unsubscribe?: () => void;

  constructor(
    private readonly queue: FileAgentJobQueue,
    private readonly handlers: Readonly<Record<string, AgentJobHandler>>,
    options: AgentJobWorkerOptions = {},
  ) {
    this.workerId = options.workerId ?? `worker-${randomUUID()}`;
    // Queue events provide normal wakeups. This is only a bounded safety net for
    // changes written by code that does not share this queue instance.
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 30_000);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = this.queue.subscribe((event) => {
      if (event.action !== "enqueued" && event.action !== "retried" && event.action !== "recovered") return;
      if (this.executing) this.wakeRequested = true;
      else this.schedule(0);
    });
    this.schedule(0);
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.wakeRequested = false;
  }

  async runOnce(): Promise<AgentJobRecord | null> {
    const job = this.queue.claimNext(this.workerId);
    if (!job) return null;
    const handler = this.handlers[job.type];
    if (!handler) return this.queue.fail(job.id, this.workerId, `No handler registered for Agent job type: ${job.type}`);
    const controller = new AbortController();
    this.active.set(job.id, controller);
    const timeout = setTimeout(() => {
      controller.abort(new Error(`Agent job timed out after ${job.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS}ms`));
    }, job.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS);
    try {
      const result = await handler(job, {
        signal: controller.signal,
        checkpoint: (status, progress, data) => this.queue.heartbeat(job.id, this.workerId, { status, progress, data }),
      });
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error("cancelled");
      return this.queue.complete(job.id, this.workerId, result);
    } catch (error) {
      if (error instanceof AgentTurnDispositionError) {
        return this.queue.settleDisposition(job.id, this.workerId, error.disposition);
      }
      return this.queue.fail(job.id, this.workerId, error);
    } finally {
      clearTimeout(timeout);
      this.active.delete(job.id);
    }
  }

  cancel(id: string): AgentJobRecord {
    const job = this.queue.cancel(id);
    this.active.get(id)?.abort(new Error("Agent job cancelled"));
    return job;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(async () => {
      this.timer = undefined;
      this.executing = true;
      const claimStartedAt = Date.now();
      try {
        const job = await this.runOnce();
        const retryDelay = job?.status === "queued"
          ? Math.max(0, Date.parse(job.availableAt) - Date.now())
          : 0;
        const nextDelay = this.wakeRequested ? 0 : job ? retryDelay : this.idleDelay(claimStartedAt);
        this.wakeRequested = false;
        this.executing = false;
        this.schedule(nextDelay);
      } catch {
        this.executing = false;
        const nextDelay = this.wakeRequested ? 0 : this.idleDelay();
        this.wakeRequested = false;
        this.schedule(nextDelay);
      }
    }, delay);
    this.timer.unref?.();
  }

  /**
   * 领取没有结果时，按排队任务的退避时刻唤醒。
   * 如果退避恰好在领取检查与重新排程之间结束，应该立即再试。
   * 只有本轮开始时已经到期但仍未领到，才用兜底轮询避免空转。
   */
  private idleDelay(claimStartedAt = Date.now()): number {
    const next = this.queue.nextAvailableAt();
    if (next === null || next <= claimStartedAt) return this.pollIntervalMs;
    return Math.min(this.pollIntervalMs, Math.max(0, next - Date.now()));
  }
}

function jobResultEvidence(result: AgentJobResult): AgentCompletionEvidence[] {
  const evidence: AgentCompletionEvidence[] = [];
  if (String(result.summary ?? "").trim()) evidence.push({ kind: "text", ref: "job:summary" });
  for (const ref of result.artifactRefs ?? []) {
    const clean = String(ref).trim();
    if (clean) evidence.push({ kind: "artifact", ref: clean });
  }
  if (result.data !== undefined && result.data !== null) evidence.push({ kind: "data", ref: "job:data" });
  return evidence;
}

function sanitizeValue<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(redactText(JSON.stringify(value))) as T;
}

function redactText(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[REDACTED]")
    .replace(/(["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret)["']?\s*[:=]\s*["'])[^"']+(["'])/gi, "$1[REDACTED]$2");
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
