import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { requestsMentioning, startModelHarness } from "../fixtures/companion-model-harness.js";
import { onboardModel } from "../helpers/onboard-model.js";
import { listBotMarket } from "../../examples/companion/bot-market.js";

// 启动时把无配方的规则模板补进技能库（assistantBots.seedMarketTemplates），所以新库不是只有两个默认 Bot。
const AUTO_SEEDED = listBotMarket().filter((t) => !t.recipe || (((t.recipe.skills?.length ?? 0) + (t.recipe.routines?.length ?? 0)) === 0)).length;

const modelConfig = (modelBase: string) => ({
  provider: "custom",
  protocol: "openai-compatible",
  baseUrl: modelBase + "/v1",
  model: "manual",
  selectionMode: "manual",
});

test("助理团队 HTTP：配置、实际队列执行、自动收尾、回执恢复、取消与重启", { timeout: 90000 }, async () => {
  const h = await startModelHarness();
  const request = async (path: string, body?: unknown, expected = 200) => {
    const r = await fetch(h.base + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await r.json() as any; assert.equal(r.status, expected, JSON.stringify(data)); return data;
  };
  const team = (path = "", body?: unknown, expected = 200) => request("/api/assistant-team" + path, body, expected);
  const payload = { requestId: "http-team", objective: "QA-TEAM 合成资料整理", materials: "[S1] 日期10月6日", requiredFields: ["日期"], workerIds: ["bot-organizer"], reviewerId: "bot-reviewer" };
  const waitJob = async (id: string, states: string[]) => {
    const end = Date.now() + 20000;
    while (Date.now() < end) { const { job } = await team("/job?id=" + id); if (states.includes(job.status)) return job; await new Promise((r) => setTimeout(r, 50)); }
    throw new Error("job did not reach " + states.join(","));
  };
  try {
    assert.equal((await fetch(h.base + "/bots")).status, 200);
    assert.equal((await team()).bots.length, 2 + AUTO_SEEDED);
    await team("/start", payload, 409); // never claim offline echo is execution
    await onboardModel(h.base, modelConfig(h.modelBase));
    let badFinal = false;
    h.state.replyFor = (body) => body.messages?.[0]?.content.includes("最终交付协议")
      ? JSON.stringify({ summary: "合成简报", fields: badFinal ? [] : [{ label: "日期", value: "10月6日", sources: ["S1"] }] }) : "[S1] 合成资料已核对";
    const custom = await team("/bot", { name: "QA 自定义 Bot", role: "worker", instructions: "只整理当前材料", enabled: true, userId: "forged" });
    await team("/bot", { ...custom.record, revision: 0 }, 409);
    const id = (await team("/start", payload, 202)).record.id;
    assert.equal((await team("/start", payload, 202)).record.id, id);
    await team("/start", { ...payload, materials: "changed" }, 409);
    const success = await waitJob(id, ["succeeded", "failed"]);
    assert.equal(success.status, "succeeded", success.error); assert.equal(success.result.data.receipts.length, 3);
    assert.deepEqual(success.stepReceipts.map((receipt: any) => [receipt.stepId, receipt.attempt, receipt.state]), [
      ["work:bot-organizer", 1, "succeeded"], ["review:bot-reviewer", 1, "succeeded"], ["final", 1, "succeeded"],
    ]);
    assert.deepEqual(success.result.data.structuredMerge.orderedResults.map((result: any) => result.stepId), ["work:bot-organizer", "review:bot-reviewer", "final"]);
    assert.equal(success.result.data.delivery.fields[0].value, "10月6日");
    assert.equal(success.payload.connectionFingerprint, undefined);
    const summary = (await team()).jobs.find((job: any) => job.id === id);
    assert.equal(summary.status, "succeeded");
    assert.equal(summary.modelAdmission, undefined, "终态不得保留等待模型标签");
    const exported = await fetch(h.base + "/api/assistant-team/export?id=" + id);
    assert.equal(exported.status, 200); assert.match(exported.headers.get("Content-Type")!, /^text\/plain/);
    assert.match(exported.headers.get("Content-Disposition")!, /^attachment;/);
    assert.equal(exported.headers.get("Cache-Control"), "no-store"); assert.equal(exported.headers.get("X-Content-Type-Options"), "nosniff");
    const exportedText = await exported.text(); assert.match(exportedText, /10月6日\n来源：S1/);
    assert.match(exportedText, /不代表事实正确/); assert.doesNotMatch(exportedText, /connectionFingerprint|instructions|requestId/);
    const calls = h.requests.filter((r) => r.body?.messages?.some((m: any) => String(m.content).includes("QA-TEAM")));
    assert.equal(calls.length, 3); assert.ok(calls.every((r) => !r.body.tools && r.body.model === "manual"));
    await team("/retry", { id }, 409);
    badFinal = true;
    const failedId = (await team("/start", { ...payload, requestId: "bad-final" }, 202)).record.id;
    const failedJob = await waitJob(failedId, ["failed"]);
    assert.equal(failedJob.result, undefined);
    assert.deepEqual(failedJob.stepReceipts.filter((receipt: any) => receipt.stepId === "final").map((receipt: any) => [receipt.attempt, receipt.state]), [[1, "failed"]]);
    assert.match(failedJob.stepReceipts.find((receipt: any) => receipt.stepId === "final").result.rawOutput, /"fields":\[\]/);
    badFinal = false; const before = h.requests.length;
    await team("/retry", { id: failedId });
    const retried = await waitJob(failedId, ["succeeded", "failed"]);
    assert.equal(retried.status, "succeeded");
    assert.deepEqual(retried.stepReceipts.filter((receipt: any) => receipt.stepId === "final").map((receipt: any) => [receipt.attempt, receipt.state]), [[1, "failed"], [2, "succeeded"]]);
    assert.equal(requestsMentioning(h.requests, "QA-TEAM", before).length, 1); // only final, not the specialists
    await h.restart();
    assert.equal((await team()).bots.find((b: any) => b.id === custom.record.id).instructions, "只整理当前材料");
    assert.equal((await team("/job?id=" + id)).job.result.data.receipts.length, 3);
    assert.deepEqual((await team("/job?id=" + failedId)).job.stepReceipts.filter((receipt: any) => receipt.stepId === "final").map((receipt: any) => [receipt.attempt, receipt.state]), [[1, "failed"], [2, "succeeded"]]);
    h.state.delayMs = 800;
    const cancelId = (await team("/start", { ...payload, requestId: "cancel" }, 202)).record.id;
    await waitJob(cancelId, ["running"]); await team("/cancel", { id: cancelId });
    const cancelled = await waitJob(cancelId, ["cancelled"]); assert.equal(cancelled.result, undefined);
    await team("/export?id=" + cancelId, undefined, 409);
    await team("/export?id=missing&userId=forged", undefined, 404);
    await team("/job?id=missing", undefined, 404);
    await team("/unknown", {}, 404);
  } finally { await h.stop(); }
});

test("进程中断后自动接续：复用已保存整理回执，不重做已完成角色", { timeout: 60000 }, async () => {
  const h = await startModelHarness();
  const post = async (path: string, body: unknown) => {
    const r = await fetch(h.base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await r.json() as any; assert.ok(r.ok, JSON.stringify(data)); return data;
  };
  const read = async (id: string) => (await (await fetch(h.base + "/api/assistant-team/job?id=" + id)).json() as any).job;
  try {
    await onboardModel(h.base, modelConfig(h.modelBase));
    h.state.replyFor = (body) => {
      const system = body.messages[0].content;
      if (system.includes("梳理带来源的事实")) { h.state.delayMs = 3000; return "已保存的整理回执 S1"; }
      return system.includes("最终交付协议") ? '{"summary":"重启后自动交付","fields":[]}' : "核验回执 S1";
    };
    const { record } = await post("/api/assistant-team/start", { requestId: "restart-in-flight", objective: "QA-RESTART", materials: "[S1] 合成材料", workerIds: ["bot-organizer"], reviewerId: "bot-reviewer" });
    let interrupted = false;
    for (let i = 0; i < 200; i++) {
      const job = await read(record.id);
      if (job.checkpoints.some((c: any) => c.data?.teamReceipt?.stageId === "work:bot-organizer" && c.data.teamReceipt.state === "returned")
        && job.checkpoints.some((c: any) => c.data?.teamReceipt?.stageId === "review:bot-reviewer" && c.data.teamReceipt.state === "received")) { interrupted = true; break; }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(interrupted); h.state.delayMs = 0;
    // Mark the lease expired before the abrupt interruption, so restart tests
    // crash recovery without relying on the production five-minute lease.
    const queueFile = h.dir + "/agent-jobs.json";
    const queue = JSON.parse(readFileSync(queueFile, "utf8"));
    const persistedJob = queue.jobs.find((job: any) => job.id === record.id);
    assert.ok(persistedJob);
    persistedJob.leaseUntil = new Date(Date.now() - 1).toISOString();
    writeFileSync(queueFile, JSON.stringify(queue, null, 2));
    // Simulate an abrupt interruption.
    await h.crashAndRestart();
    let result: any;
    for (let i = 0; i < 200; i++) {
      result = await read(record.id); if (["succeeded", "failed"].includes(result.status)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(result.status, "succeeded", result.error);
    assert.equal(result.result.summary, "重启后自动交付");
    const organizerCalls = h.requests.filter((r) => String(r.body?.messages?.[0]?.content).includes("梳理带来源的事实"));
    assert.equal(organizerCalls.length, 1);
    assert.equal(result.result.data.receipts.length, 3);
  } finally { await h.stop(); }
});

test("运行中转向经 HTTP 原子记录并明确中止旧阶段，最终核验开始后不落盘", { timeout: 60000 }, async () => {
  const h = await startModelHarness();
  const request = async (path: string, body?: unknown, expected = 200) => {
    const response = await fetch(h.base + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json() as any; assert.equal(response.status, expected, JSON.stringify(data)); return data;
  };
  const read = async (id: string) => (await request("/api/assistant-team/job?id=" + id)).job;
  const waitFor = async (id: string, predicate: (job: any) => boolean) => {
    for (let i = 0; i < 300; i++) { const job = await read(id); if (predicate(job)) return job; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error("assistant-team state did not arrive");
  };
  try {
    await onboardModel(h.base, modelConfig(h.modelBase));
    h.state.replyFor = (body) => body.messages?.[0]?.content.includes("最终交付协议")
      ? '{"summary":"done","fields":[]}' : "old stage output";
    h.state.delayMs = 500;
    const payload = { requestId: "steering-running", objective: "QA-STEERING", materials: "S1", requiredFields: [], workerIds: ["bot-organizer"], reviewerId: "" };
    const id = (await request("/api/assistant-team/start", payload, 202)).record.id;
    await waitFor(id, (job) => job.checkpoints.some((checkpoint: any) => checkpoint.data?.teamReceipt?.stageId === "work:bot-organizer" && ["received", "executing"].includes(checkpoint.data.teamReceipt.state)));
    const accepted = await request("/api/assistant-team/message", { id, messageId: "redirect-live", mode: "redirect", text: "QA-NEW-GOAL" });
    assert.match(accepted.record.effective, /尝试纳入/);
    const failed = await waitFor(id, (job) => job.status === "failed");
    assert.match(failed.error, /本次未生效/);
    assert.equal(failed.steering[0].text, "QA-NEW-GOAL");

    h.state.delayMs = 350;
    const finalId = (await request("/api/assistant-team/start", { ...payload, requestId: "steering-final" }, 202)).record.id;
    await waitFor(finalId, (job) => job.checkpoints.some((checkpoint: any) => checkpoint.data?.teamReceipt?.stageId === "final" && ["received", "executing"].includes(checkpoint.data.teamReceipt.state)));
    const rejected = await request("/api/assistant-team/message", { id: finalId, messageId: "too-late", mode: "merge", text: "must not persist" }, 409);
    assert.match(JSON.stringify(rejected), /未记录/);
    assert.deepEqual((await read(finalId)).steering, []);
  } finally { await h.stop(); }
});

test("语义损坏的权威步骤历史阻断 checkpoint 恢复且不调用模型或覆盖原文件", { timeout: 60000 }, async () => {
  const h = await startModelHarness();
  const request = async (path: string, body?: unknown, expected = 200) => {
    const response = await fetch(h.base + path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json() as any; assert.equal(response.status, expected, JSON.stringify(data)); return data;
  };
  const read = async (id: string) => (await request("/api/assistant-team/job?id=" + id)).job;
  const waitFor = async (id: string, predicate: (job: any) => boolean) => {
    for (let i = 0; i < 300; i++) { const job = await read(id); if (predicate(job)) return job; await new Promise((resolve) => setTimeout(resolve, 25)); }
    throw new Error("assistant-team state did not arrive");
  };
  try {
    await onboardModel(h.base, modelConfig(h.modelBase));
    h.state.replyFor = (body) => body.messages?.[0]?.content.includes("最终交付协议")
      ? '{"summary":"bad","fields":[]}' : "[S1] saved prerequisite";
    const objective = "QA-DAMAGED-STEP-STORE";
    const id = (await request("/api/assistant-team/start", { requestId: "damaged-step-store", objective, materials: "[S1] synthetic", requiredFields: ["日期"], workerIds: ["bot-organizer"], reviewerId: "bot-reviewer" }, 202)).record.id;
    const initial = await waitFor(id, (job) => job.status === "failed");
    assert.ok(initial.checkpoints.some((checkpoint: any) => checkpoint.data?.structuredStepReceipt), "checkpoint projection exists before corruption");
    const storeFile = join(h.dir, "assistant-team-step-receipts.json");
    let malformed = "";
    await h.restart(() => {
      const parsed = JSON.parse(readFileSync(storeFile, "utf8"));
      parsed.receipts[0].result.producer.tools = "on";
      malformed = JSON.stringify(parsed);
      writeFileSync(storeFile, malformed, "utf8");
    });
    const before = h.requests.filter((item) => item.body?.messages?.some((message: any) => String(message.content).includes(objective))).length;
    await request("/api/assistant-team/retry", { id });
    const blocked = await waitFor(id, (job) => job.status === "failed" && /Step receipt store is read-only/.test(job.error || ""));
    assert.match(blocked.error, /persisted history could not be validated/);
    const after = h.requests.filter((item) => item.body?.messages?.some((message: any) => String(message.content).includes(objective))).length;
    assert.equal(after, before, "health gate runs before every planning or model call");
    assert.equal(blocked.result, undefined);
    assert.equal(readFileSync(storeFile, "utf8"), malformed, "checkpoint bootstrap never overwrites the damaged authority");
  } finally { await h.stop(); }
});
