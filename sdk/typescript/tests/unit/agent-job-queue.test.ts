import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { AgentJobWorker, AgentTurnDispositionError, FileAgentJobQueue, type AgentJobQueueEvent } from "../../src/agent/index.js";

function temporaryQueue(options: ConstructorParameters<typeof FileAgentJobQueue>[1] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nemos-agent-jobs-"));
  return {
    dir,
    file: join(dir, "jobs.json"),
    queue: new FileAgentJobQueue(join(dir, "jobs.json"), options),
  };
}

test("task history uses a stable creation cursor and excludes explicitly foreign jobs before pagination", () => {
  const fixture = temporaryQueue();
  try {
    const sameTime = "2026-11-18T10:01:00.000Z";
    const job = (id: string, taskId: string, userId?: string) => ({
      id, type: "capability-task", status: "succeeded", payload: { taskId },
      metadata: userId ? { userId } : undefined, createdAt: sameTime, updatedAt: sameTime,
      availableAt: sameTime, attempts: 1, checkpoints: [],
    });
    writeFileSync(fixture.file, JSON.stringify({ version: 1, jobs: [
      job("beta", "task", "me"), job("gamma", "task", "me"), job("delta", "task", "other"),
      job("omega", "another-task", "me"),
      { ...job("alpha", "task"), status: "queued", createdAt: "2026-11-18T10:00:00.000Z", updatedAt: "2026-11-18T10:05:00.000Z" },
    ] }));
    const queue = new FileAgentJobQueue(fixture.file);
    const first = queue.listTaskRuns("task", { limit: 1, userId: "me" });
    assert.deepEqual(first.map((item) => item.id), ["gamma"]);
    const before = { id: first[0]!.id, createdAt: first[0]!.createdAt };
    assert.deepEqual(queue.listTaskRuns("task", { before, limit: 2, userId: "me" }).map((item) => item.id), ["beta", "alpha"]);
    assert.deepEqual(queue.latestTaskRuns({ taskId: "task", userId: "me" }).map((item) => item.id), ["gamma", "alpha"]);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("persists queued jobs and executes them through a registered worker handler", async () => {
  const events: AgentJobQueueEvent[] = [];
  const fixture = temporaryQueue({ onChange: (event) => events.push(event) });
  try {
    const queued = fixture.queue.enqueue({
      type: "research",
      payload: { topic: "agent" },
      idempotencyKey: "research-agent",
    });
    const duplicate = fixture.queue.enqueue({
      type: "research",
      payload: { topic: "agent" },
      idempotencyKey: "research-agent",
    });
    assert.equal(duplicate.id, queued.id);

    const worker = new AgentJobWorker(fixture.queue, {
      research: async (job, context) => {
        context.checkpoint("researching", 50);
        return { summary: `done:${String(job.payload.topic)}`, artifactRefs: ["artifact://result"] };
      },
    }, { workerId: "worker-a" });
    const completed = await worker.runOnce();

    assert.equal(completed?.status, "succeeded");
    assert.equal(completed?.result?.summary, "done:agent");
    assert.equal(completed?.checkpoints[0]?.progress, 50);
    assert.equal(new FileAgentJobQueue(fixture.file).get(queued.id)?.status, "succeeded");
    assert.deepEqual(events.map((event) => event.action), ["enqueued", "claimed", "checkpoint", "completed"]);
    assert.equal("payload" in events[0]!.job, false);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("same frozen collaboration request resolves to one durable job and keeps service audit linkage", () => {
  const fixture = temporaryQueue();
  try {
    const key = "collaboration:task-synthetic:plan-synthetic:request-synthetic";
    const queued = fixture.queue.enqueue({
      type: "orchestration",
      payload: { taskId: "task-synthetic", planHash: "plan-synthetic" },
      metadata: { rootRequestId: "request-synthetic", actionRunId: "collaboration-action:server-issued" },
      idempotencyKey: key,
      sideEffectRisk: true,
    });
    const repeated = fixture.queue.enqueue({
      type: "orchestration",
      payload: { taskId: "task-synthetic", planHash: "plan-synthetic" },
      metadata: { rootRequestId: "request-synthetic", actionRunId: "must-not-replace-existing-audit-id" },
      idempotencyKey: key,
      sideEffectRisk: true,
    });
    assert.equal(repeated.id, queued.id);
    assert.equal(repeated.metadata?.rootRequestId, "request-synthetic");
    assert.equal(repeated.metadata?.actionRunId, "collaboration-action:server-issued");
    const reopened = new FileAgentJobQueue(fixture.file);
    assert.equal(reopened.get(queued.id)?.metadata?.rootRequestId, "request-synthetic");
    assert.equal(reopened.get(queued.id)?.metadata?.actionRunId, "collaboration-action:server-issued");

    const distinctRequest = fixture.queue.enqueue({
      type: "orchestration",
      payload: { taskId: "task-synthetic", planHash: "plan-synthetic" },
      metadata: { rootRequestId: "request-synthetic-02", actionRunId: "collaboration-action:server-issued-02" },
      idempotencyKey: "collaboration:task-synthetic:plan-synthetic:request-synthetic-02",
      sideEffectRisk: true,
    });
    const changedPlan = fixture.queue.enqueue({
      type: "orchestration",
      payload: { taskId: "task-synthetic", planHash: "plan-changed" },
      metadata: { rootRequestId: "request-synthetic", actionRunId: "collaboration-action:server-issued-03" },
      idempotencyKey: "collaboration:task-synthetic:plan-changed:request-synthetic",
      sideEffectRisk: true,
    });
    assert.notEqual(distinctRequest.id, queued.id);
    assert.notEqual(changedPlan.id, queued.id);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("retries read-only failures but does not automatically replay side-effecting jobs", async () => {
  const fixture = temporaryQueue({ retryBaseDelayMs: 1 });
  try {
    const readJob = fixture.queue.enqueue({ type: "read", payload: {}, maxAttempts: 2 });
    const writeJob = fixture.queue.enqueue({ type: "write", payload: {}, maxAttempts: 2, sideEffectRisk: true });
    const base = Date.now();
    const read = fixture.queue.claimNext("worker-a", new Date(base + 1_000));
    assert.equal(read?.id, readJob.id);
    const readFailure = fixture.queue.fail(read!.id, "worker-a", new Error("temporary"));
    assert.equal(readFailure.status, "queued");

    const retriedRead = fixture.queue.claimNext("worker-a", new Date(base + 2_000));
    assert.equal(retriedRead?.id, readJob.id);
    fixture.queue.complete(retriedRead!.id, "worker-a", { summary: "read recovered" });
    const write = fixture.queue.claimNext("worker-a", new Date(base + 3_000));
    assert.equal(write?.id, writeJob.id);
    const writeFailure = fixture.queue.fail(write!.id, "worker-a", new Error("unknown commit state"));
    assert.equal(writeFailure.status, "uncertain");
    assert.throws(() => fixture.queue.retry(write!.id), /reconciled/);
    assert.equal(fixture.queue.reconcile(write!.id, "not_applied", "target record is absent").status, "failed");
    assert.equal(fixture.queue.retry(write!.id, { confirmSideEffect: true }).status, "queued");
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("cancelling an in-flight side-effecting job remains uncertain", () => {
  const fixture = temporaryQueue();
  try {
    const queued = fixture.queue.enqueue({ type: "write", payload: {}, sideEffectRisk: true });
    fixture.queue.claimNext("worker-a");
    fixture.queue.cancel(queued.id);
    const outcome = fixture.queue.fail(queued.id, "worker-a", new Error("cancelled during unknown write"));
    assert.equal(outcome.status, "uncertain");
    assert.equal(outcome.disposition?.state, "cancelled");
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("keeps semantic waiting and blocked outcomes separate from operational job status", async () => {
  const fixture = temporaryQueue();
  try {
    fixture.queue.enqueue({ type: "waiting", payload: {}, maxAttempts: 3 });
    const worker = new AgentJobWorker(fixture.queue, {
      waiting: async () => { throw new AgentTurnDispositionError({ state: "waiting_input", question: "Which account?" }); },
    }, { workerId: "worker-a" });
    const waiting = await worker.runOnce();
    assert.equal(waiting?.status, "failed");
    assert.deepEqual(waiting?.disposition, { state: "waiting_input", question: "Which account?" });
    assert.throws(() => fixture.queue.retry(waiting!.id), /cannot resume in place/);

    fixture.queue.enqueue({ type: "blocked-write", payload: {}, sideEffectRisk: true });
    const risky = fixture.queue.claimNext("worker-b")!;
    const blocked = fixture.queue.settleDisposition(risky.id, "worker-b", {
      state: "blocked",
      blocker: "Remote state is not verifiable",
      evidence: [{ kind: "tool_receipt", ref: "tool:write-1", tool: "write_remote", effect: "write" }],
    });
    assert.equal(blocked.status, "uncertain");
    assert.equal(blocked.disposition?.state, "blocked");

    fixture.queue.enqueue({ type: "not-started", payload: {}, sideEffectRisk: true });
    const notStarted = fixture.queue.claimNext("worker-c")!;
    const safeBlocked = fixture.queue.settleDisposition(notStarted.id, "worker-c", { state: "blocked", blocker: "Missing input before execution" });
    assert.equal(safeBlocked.status, "failed");

    fixture.queue.enqueue({ type: "attempted", payload: {}, sideEffectRisk: true });
    const attempted = fixture.queue.claimNext("worker-d")!;
    const unknown = fixture.queue.settleDisposition(attempted.id, "worker-d", {
      state: "blocked",
      blocker: "Write connection ended before a receipt",
      evidence: [{ kind: "tool_attempt", ref: "tool:write-2", tool: "write_remote", effect: "write" }],
    });
    assert.equal(unknown.status, "uncertain");
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("job completion accepts structured data but rejects an evidence-free success", () => {
  const fixture = temporaryQueue();
  try {
    const dataOnly = fixture.queue.enqueue({ type: "internal", payload: {} });
    fixture.queue.claimNext("worker-a");
    assert.equal(fixture.queue.complete(dataOnly.id, "worker-a", { summary: "", data: { ok: true } }).status, "succeeded");
    const empty = fixture.queue.enqueue({ type: "empty", payload: {} });
    fixture.queue.claimNext("worker-a");
    assert.throws(() => fixture.queue.complete(empty.id, "worker-a", { summary: "" }), /requires non-empty text/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("recovers expired leases and keeps side-effecting jobs stopped for manual review", () => {
  const fixture = temporaryQueue({ leaseMs: 10 });
  try {
    const read = fixture.queue.enqueue({ type: "read", payload: {} });
    const base = Date.now();
    fixture.queue.claimNext("worker-a", new Date(base + 1_000));
    const write = fixture.queue.enqueue({ type: "write", payload: {}, sideEffectRisk: true });
    fixture.queue.claimNext("worker-b", new Date(base + 1_000));

    fixture.queue.recoverStale(new Date(base + 2_000));
    assert.equal(fixture.queue.get(read.id)?.status, "queued");
    assert.equal(fixture.queue.get(write.id)?.status, "uncertain");
    assert.match(fixture.queue.get(write.id)?.error ?? "", /reconcile/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("a new process preserves unexpired leases and recovers them after expiry", () => {
  const fixture = temporaryQueue({ leaseMs: 60_000 });
  try {
    const read = fixture.queue.enqueue({ type: "read", payload: {} });
    const claimedAt = new Date(Date.now() + 1_000);
    fixture.queue.claimNext("old-worker", claimedAt);
    const write = fixture.queue.enqueue({ type: "write", payload: {}, sideEffectRisk: true });
    fixture.queue.claimNext("old-worker", claimedAt);

    const restarted = new FileAgentJobQueue(fixture.file, { leaseMs: 60_000 });
    assert.equal(restarted.get(read.id)?.status, "running");
    assert.equal(restarted.get(write.id)?.status, "running");
    restarted.recoverStale(new Date(claimedAt.getTime() + 60_001));
    assert.equal(restarted.get(read.id)?.status, "queued");
    assert.equal(restarted.get(write.id)?.status, "uncertain");
    assert.match(restarted.get(write.id)?.error ?? "", /reconcile/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("two isolated processes cannot claim the same persisted job", async () => {
  const fixture = temporaryQueue();
  try {
    fixture.queue.enqueue({ type: "read", payload: {} });
    const moduleUrl = pathToFileURL(join(process.cwd(), "src/agent/job-queue.ts")).href;
    const script = `import { FileAgentJobQueue } from ${JSON.stringify(moduleUrl)}; const queue = new FileAgentJobQueue(process.argv[1]); process.stdout.write(JSON.stringify(queue.claimNext(process.argv[2])));`;
    const claim = (worker: string) => new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, fixture.file, worker], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(stderr || `claim process exited ${code}`)));
    });
    const results = await Promise.all([claim("worker-one"), claim("worker-two")]);
    assert.equal(results.filter((result) => result !== "null").length, 1);
    assert.equal(new FileAgentJobQueue(fixture.file).list({ status: "running" }).length, 1);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("reconciles a side-effecting job as already completed without replaying it", () => {
  const fixture = temporaryQueue();
  try {
    const queued = fixture.queue.enqueue({ type: "write", payload: {}, sideEffectRisk: true });
    fixture.queue.claimNext("worker-a");
    fixture.queue.fail(queued.id, "worker-a", new Error("connection lost after commit"));

    const reconciled = fixture.queue.reconcile(
      queued.id,
      "succeeded",
      "verified the target record exists",
      { summary: "already applied", artifactRefs: ["record://123"] },
    );
    assert.equal(reconciled.status, "succeeded");
    assert.equal(reconciled.result?.summary, "already applied");
    assert.equal(reconciled.reconciliation?.outcome, "succeeded");
    assert.throws(() => fixture.queue.retry(queued.id), /failed or cancelled/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
test("cancels a cooperative handler when its execution timeout is reached", async () => {
  const fixture = temporaryQueue();
  try {
    fixture.queue.enqueue({ type: "slow", payload: {}, timeoutMs: 1_000, maxAttempts: 1 });
    const worker = new AgentJobWorker(fixture.queue, {
      slow: async (_job, context) => new Promise((_resolve, reject) => {
        context.signal.addEventListener("abort", () => reject(context.signal.reason), { once: true });
      }),
    });
    const completed = await worker.runOnce();
    assert.equal(completed?.status, "failed");
    assert.match(completed?.error ?? "", /timed out/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("redacts credentials from persisted payloads, checkpoints, results, and errors", () => {
  const fixture = temporaryQueue();
  try {
    const queued = fixture.queue.enqueue({
      type: "safe-log",
      payload: { apiKey: "test-api-key-private-value", authorization: "Bearer token-value" },
    });
    assert.equal(queued.payload.apiKey, "[REDACTED]");
    assert.equal(queued.payload.authorization, "Bearer [REDACTED]");

    const running = fixture.queue.claimNext("worker-a")!;
    fixture.queue.heartbeat(running.id, "worker-a", { status: "working", data: { password: "private-value" } });
    const completed = fixture.queue.complete(running.id, "worker-a", {
      summary: "used Bearer private-token",
      data: { access_token: "private-value" },
    });
    assert.match(completed.result?.summary ?? "", /Bearer \[REDACTED\]/);
    assert.equal((completed.result?.data as { access_token: string }).access_token, "[REDACTED]");
    assert.equal((completed.checkpoints[0]?.data as { password: string }).password, "[REDACTED]");

    const failed = fixture.queue.enqueue({ type: "safe-error", payload: {} });
    fixture.queue.claimNext("worker-b");
    assert.equal(fixture.queue.fail(failed.id, "worker-b", "secret='private-value'").error, "secret='[REDACTED]'");
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("persists pending chat deliveries and removes them only after client acknowledgement", () => {
  const events: AgentJobQueueEvent[] = [];
  const fixture = temporaryQueue({ onChange: (event) => events.push(event) });
  try {
    const deliverable = fixture.queue.enqueue({
      type: "deliverable",
      payload: {},
      deliveryRequired: true,
    });
    const ordinary = fixture.queue.enqueue({
      type: "ordinary",
      payload: {},
    });

    const first = fixture.queue.claimNext("worker-a")!;
    fixture.queue.complete(first.id, "worker-a", {
      summary: "ready",
      data: { personaId: "clownfish", reply: "结果已完成" },
    });
    const second = fixture.queue.claimNext("worker-a")!;
    fixture.queue.complete(second.id, "worker-a", {
      summary: "internal",
      data: { personaId: "clownfish", reply: "不应投递" },
    });

    const restarted = new FileAgentJobQueue(fixture.file);
    assert.deepEqual(restarted.listPendingDeliveries().map((job) => job.id), [deliverable.id]);
    assert.equal(restarted.listPendingDeliveries().some((job) => job.id === ordinary.id), false);

    const acknowledged = restarted.acknowledgeDelivery(deliverable.id);
    assert.ok(acknowledged.deliveredAt);
    assert.deepEqual(restarted.listPendingDeliveries(), []);
    assert.ok(new FileAgentJobQueue(fixture.file).get(deliverable.id)?.deliveredAt);
    assert.throws(() => restarted.acknowledgeDelivery(ordinary.id), /deliverable result/);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("deletes terminal jobs in one persisted operation but protects active jobs", () => {
  const events: AgentJobQueueEvent[] = [];
  const fixture = temporaryQueue({ onChange: (event) => events.push(event) });
  try {
    const first = fixture.queue.enqueue({ type: "project", payload: {} });
    const second = fixture.queue.enqueue({ type: "project", payload: {} });
    const running = fixture.queue.claimNext("worker-a")!;
    fixture.queue.complete(running.id, "worker-a", { summary: "done" });
    assert.throws(() => fixture.queue.deleteMany([first.id, second.id]), /Active Agent job/);
    assert.equal(fixture.queue.deleteMany([first.id]), 1);
    assert.equal(new FileAgentJobQueue(fixture.file).get(first.id), null);
    assert.ok(new FileAgentJobQueue(fixture.file).get(second.id));
    assert.equal(events.at(-1)?.action, "deleted");
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("a started worker wakes on queue events and does not lose an enqueue while another job is active", async () => {
  const fixture = temporaryQueue();
  let releaseFirst!: () => void;
  const firstMayFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const handled: string[] = [];
  const worker = new AgentJobWorker(fixture.queue, {
    work: async (job) => {
      handled.push(String(job.payload.name));
      if (job.payload.name === "first") await firstMayFinish;
      return { summary: String(job.payload.name) };
    },
  }, { pollIntervalMs: 60_000 });
  try {
    worker.start();
    fixture.queue.enqueue({ type: "work", payload: { name: "first" } });
    await waitUntil(() => handled.includes("first"));
    fixture.queue.enqueue({ type: "work", payload: { name: "second" } });
    releaseFirst();
    await waitUntil(() => handled.includes("second"));
    assert.deepEqual(handled, ["first", "second"]);
    assert.deepEqual(fixture.queue.list().map((job) => job.status), ["succeeded", "succeeded"]);
  } finally {
    releaseFirst();
    worker.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("a stopped worker unsubscribes from queue wake events", async () => {
  const fixture = temporaryQueue();
  let calls = 0;
  const worker = new AgentJobWorker(fixture.queue, {
    work: async () => { calls++; return { summary: "done" }; },
  }, { pollIntervalMs: 60_000 });
  try {
    worker.start();
    worker.stop();
    fixture.queue.enqueue({ type: "work", payload: {} });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 0);
    assert.equal(fixture.queue.list()[0]?.status, "queued");
  } finally {
    worker.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("event-driven worker honors retry backoff without waiting for its fallback poll", async () => {
  const fixture = temporaryQueue({ retryBaseDelayMs: 10 });
  let calls = 0;
  const worker = new AgentJobWorker(fixture.queue, {
    read: async () => {
      calls++;
      if (calls === 1) throw new Error("temporary");
      return { summary: "recovered" };
    },
  }, { pollIntervalMs: 60_000 });
  try {
    worker.start();
    const job = fixture.queue.enqueue({ type: "read", payload: {}, maxAttempts: 2 });
    await waitUntil(() => fixture.queue.get(job.id)?.status === "succeeded");
    assert.equal(calls, 2);
  } finally {
    worker.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

// 预算放到 5 秒：这几条测试要证明的是"不靠 60 秒的兜底轮询被唤醒"，5 秒仍有 12 倍余量
// 足以说明问题，而 1 秒扛不住 CI runner 抖动——2026-09-10 的 main 就因此挂过一次
// （ubuntu 失败、windows 同 commit 通过，失败耗时恰好 1001ms，是没等到而不是断言不符）。
async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error("condition was not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("worker wakes again when a retry becomes available just after an empty claim", async (t) => {
  const fixture = temporaryQueue({ retryBaseDelayMs: 10 });
  const queued = fixture.queue.enqueue({ type: "read", payload: {}, maxAttempts: 2 });
  fixture.queue.claimNext("seeder");
  const failed = fixture.queue.fail(queued.id, "seeder", new Error("temporary"));
  const availableAt = Date.parse(failed.availableAt);
  let now = availableAt - 1;
  let missedAvailability = false;
  const claim = fixture.queue.claimNext.bind(fixture.queue);
  t.mock.method(Date, "now", () => now);
  t.mock.method(fixture.queue, "claimNext", (workerId: string) => {
    const job = claim(workerId, new Date(now));
    if (now < availableAt) {
      missedAvailability = job === null;
      now = availableAt;
    }
    return job;
  });
  const worker = new AgentJobWorker(fixture.queue, {
    read: async () => ({ summary: "recovered" }),
  }, { pollIntervalMs: 60_000 });
  try {
    worker.start();
    await waitUntil(() => fixture.queue.get(queued.id)?.status === "succeeded");
    assert.equal(missedAvailability, true);
    assert.equal(fixture.queue.get(queued.id)?.attempts, 2);
  } finally {
    worker.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("空转那一跳按最早可领时刻重排，而不是落到兜底轮询", async () => {
  // 真实竞态：重试唤醒按 availableAt - now 排，定时器偶尔早触发一丝，这一跳 claimNext
  // 判定 availableAt <= now 不成立、领不到东西，旧实现随即把下一跳排到整个轮询周期之后——
  // 10 毫秒的退避实际要等几十秒。它在 Linux 上比 Windows 更容易踩中，所以只在 ubuntu 挂。
  //
  // 那条竞态本身不好稳定复现，这里换个角度确定性地打中同一个分支：先用另一个队列实例把
  // 任务置成"排队中但要等 400ms 才可领"，再让 worker 从零开始跑——它的第一跳必然空转。
  const fixture = temporaryQueue({ retryBaseDelayMs: 400 });
  const seeded = fixture.queue.enqueue({ type: "read", payload: {}, maxAttempts: 2 });
  fixture.queue.claimNext("seeder");
  fixture.queue.fail(seeded.id, "seeder", new Error("temporary"));
  assert.equal(fixture.queue.get(seeded.id)?.status, "queued");
  assert.ok(Date.parse(fixture.queue.get(seeded.id)!.availableAt) - Date.now() > 200, "应当还要等一会儿才可领");

  const queue = new FileAgentJobQueue(fixture.file, { retryBaseDelayMs: 400 });
  let calls = 0;
  const worker = new AgentJobWorker(queue, {
    read: async () => { calls++; return { summary: "recovered" }; },
  }, { pollIntervalMs: 60_000 });
  try {
    worker.start();
    const started = Date.now();
    await waitUntil(() => queue.get(seeded.id)?.status === "succeeded", 3_000);
    assert.equal(calls, 1);
    // 可领时刻在 400ms 后，兜底轮询是 60 秒。三秒内完成就说明它是按可领时刻醒的。
    assert.ok(Date.now() - started < 3_000, "应当按最早可领时刻唤醒，而不是等兜底轮询");
  } finally {
    worker.stop();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test("nextAvailableAt 只看排队中的任务，取最早可领时刻", () => {
  const fixture = temporaryQueue({});
  try {
    assert.equal(fixture.queue.nextAvailableAt(), null, "没有排队任务时返回 null");
    const soon = fixture.queue.enqueue({ type: "read", payload: {} });
    const first = fixture.queue.nextAvailableAt();
    assert.equal(first, Date.parse(fixture.queue.get(soon.id)!.availableAt));
    // 领取之后它不再是"排队中"，也就不该再被算进去
    fixture.queue.claimNext("worker-x");
    assert.equal(fixture.queue.nextAvailableAt(), null);
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
