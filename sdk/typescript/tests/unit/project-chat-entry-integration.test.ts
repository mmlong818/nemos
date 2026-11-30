import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("examples/companion/web/index.html", "utf8");
const key = "persona:clownfish";
const space = { id: "space-precise", title: "当前项目", status: "active" };
const oldMessage = { text: "原对话消息", side: "me" };

function implementation(...names: string[]) {
  return names.map((name) => {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]+?^\\}`, "m"));
    assert.ok(match, name);
    return match[0];
  }).join("\n");
}

function boot(handoff: null | { spaceId: string }) {
  const calls: Array<{ path: string; body?: unknown }> = [];
  const statuses: string[] = [];
  const installs: typeof space[] = [];
  let active = true;
  let legacy = 0;
  let response: () => Promise<unknown> = async () => ({ space });
  const context = {
    projectChatHandoff: handoff,
    projectChatView: { key, conversationId: "old" },
    projectChatDeliveryScope: new Map([[key, "old"]]),
    conversationTreesReadable: true,
    URLSearchParams,
    window: {
      ClownfishChatProjectProgress: {
        normalizeProjectId: (id: string) => id,
        snapshot: (input: unknown) => input,
      },
    },
    maybeStartGoalConversation: () => { legacy++; },
    projectChatViewIsCurrent: () => active,
    setProjectProgressStatus: (text: string) => statuses.push(text),
    installProjectChat: (_view: unknown, project: typeof space) => { installs.push(project); return true; },
    async api(path: string, body?: unknown) { calls.push({ path, body }); return response(); },
  };
  const run = runInNewContext(
    implementation("maybeOpenProjectChat") + "\nmaybeOpenProjectChat", context,
  ) as () => Promise<void>;
  return {
    run, calls, statuses, installs, context, legacy: () => legacy,
    cancel: () => { active = false; },
    respond: (next: () => Promise<unknown>) => { response = next; },
  };
}

test("project startup only reads the exact ID and consumes invalid handoffs independently of older deep links", async () => {
  const ordinary = boot(null);
  await ordinary.run();
  assert.equal(ordinary.legacy(), 1);
  assert.deepEqual(ordinary.calls, []);

  const invalid = boot({ spaceId: "" });
  await invalid.run();
  assert.equal(invalid.legacy(), 0);
  assert.deepEqual(invalid.calls, []);
  assert.deepEqual(invalid.installs, []);

  const valid = boot({ spaceId: space.id });
  await valid.run();
  assert.deepEqual(valid.calls, [{ path: "/api/capabilities/space?id=space-precise&view=chat-progress", body: undefined }]);
  assert.deepEqual(valid.installs, [space]);
  assert.equal(valid.legacy(), 0);
  assert.match(source, /projectChatHandoff = consumeProjectChatHandoff\(\);[\s\S]*\nstartAgentEventStream\(\);/);
});

test("late, malformed and unavailable project previews never start a different chat or fall through to old start-up actions", async () => {
  const delayed = boot({ spaceId: space.id });
  let complete!: (value: unknown) => void;
  delayed.respond(() => new Promise((resolve) => { complete = resolve; }));
  const waiting = delayed.run();
  delayed.cancel();
  complete({ space });
  await waiting;
  assert.deepEqual(delayed.installs, []);
  assert.equal(delayed.legacy(), 0);

  for (const result of [null, { space: { ...space, id: "other" } }]) {
    const mismatched = boot({ spaceId: space.id });
    mismatched.respond(async () => result);
    await mismatched.run();
    assert.deepEqual(mismatched.installs, []);
    assert.match(mismatched.statuses.at(-1)!, /无法打开/);
  }
  const missing = boot({ spaceId: space.id });
  missing.respond(async () => { throw { status: 404, data: { code: "project_not_found" } }; });
  await missing.run();
  assert.deepEqual(missing.installs, []);
  assert.match(missing.statuses.at(-1)!, /项目已不存在/);
});

test("installation always stages a new empty chat and restores the original node on storage or render failure", () => {
  for (const failure of ["", "storage", "render"]) {
    const original = { id: "old", config: { workMode: "task" }, projectSpaceId: "old-space", messages: [oldMessage] };
    const nodes: Record<string, typeof original> = { old: original };
    const tree = { activeId: "old", nodes };
    const chatLogs = { [key]: original.messages };
    const bindingLabels = new Map();
    const events: string[] = [];
    const install = runInNewContext(implementation("installProjectChat") + "\ninstallProjectChat", {
      projectChatViewIsCurrent: () => true,
      projectBindingLabels: bindingLabels,
      projectChatNavigation: 0,
      openedProjectChatId: "",
      conversationTrees: { [key]: tree },
      chatLogs,
      makeConversationNode(mode: string) {
        assert.equal(mode, "chat");
        return { id: "new", config: { workMode: mode }, messages: [] };
      },
      flushConversationDraft() { events.push("draft:" + tree.activeId); },
      renderLog() {
        events.push("render:" + tree.activeId);
        if (failure === "render" && tree.activeId === "new") throw new Error("render failed");
      },
      renderContacts() {},
      renderConversationHeader() {},
      restoreConversationDraft() {},
      saveConversationTrees() { events.push("persist:" + tree.activeId); return failure !== "storage"; },
      saveLogs() {},
      currentComposerInput() { return { focus() { events.push("focus"); } }; },
    }) as (view: { key: string; conversationId: string }, project: typeof space) => boolean;

    assert.equal(install({ key, conversationId: "old" }, space), !failure);
    assert.equal(events[0], "draft:old");
    assert.deepEqual(original, { id: "old", config: { workMode: "task" }, projectSpaceId: "old-space", messages: [oldMessage] });
    if (failure) {
      assert.deepEqual(Object.keys(nodes), ["old"]);
      assert.equal(tree.activeId, "old");
      assert.equal(chatLogs[key], original.messages);
      assert.equal(bindingLabels.size, 0);
      if (failure === "render") assert.ok(!events.includes("persist:new"));
    } else {
      assert.equal(tree.activeId, "new");
      assert.deepEqual(nodes.new.messages, []);
      assert.equal(nodes.new.projectSpaceId, space.id);
      assert.deepEqual(events, ["draft:old", "render:new", "persist:new", "focus"]);
    }
  }
});

test("reopen selects exactly the original project chat, restores its draft, and never starts a transfer or legacy route", async () => {
  const original = { id: "conversation-original", projectSpaceId: space.id, messages: [oldMessage], config: { workMode: "task", model: "original-model" } };
  const previous = { id: "conversation-previous", messages: [] };
  const tree = { activeId: previous.id, nodes: { [previous.id]: previous, [original.id]: original } };
  const events: string[] = [];
  let bound = true;
  const context = {
    projectChatHandoff: { kind: "open", spaceId: space.id, conversationId: original.id },
    projectChatOpenAllowed: true,
    projectChatReopenPending: true,
    projectChatStorage: { getItem: () => "{}", setItem() {} },
    CONVERSATION_DRAFTS_KEY: "drafts",
    conversationDrafts: {},
    draftSaveTimer: null,
    projectChatDeliveryScope: null,
    openedProjectChatId: "",
    conversationTrees: { [key]: tree },
    APP_PERSONA_ID: "clownfish",
    URLSearchParams,
    window: { ClownfishChatProjectProgress: { snapshot: (value: unknown) => value } },
    projectChatOpenStillBound: () => bound,
    latestProjectChatOpenTree: () => bound ? { [key]: tree } : null,
    isOnboardingComplete: () => true,
    logKey: () => key,
    switchConversation(id: string) { events.push("switch:" + id); tree.activeId = id; return true; },
    chatLogs: { [key]: previous.messages },
    renderLog() { events.push("render:" + tree.activeId); },
    renderConversationHeader() {},
    restoreConversationDraft() { events.push("draft:" + tree.activeId); },
    currentComposerInput: () => ({ focus() { events.push("focus"); } }),
    startAgentEventStream() { events.push("stream"); },
    refreshAgentOps: async () => { events.push("jobs"); },
    pollCapabilityTasks() { events.push("tasks"); },
    history: { state: null, replaceState(_state: unknown, _title: string, url: string) { events.push("url:" + url); } },
    location: { hash: "" },
    showProjectChatOpenError() { events.push("error"); },
    maybeStartGoalConversation() { events.push("legacy"); },
    installProjectChat() { events.push("new"); return true; },
    async api(path: string) { events.push("api:" + path); return { space }; },
  };
  const run = runInNewContext(implementation("maybeOpenProjectChat") + "\nmaybeOpenProjectChat", context) as () => Promise<void>;
  await run();
  assert.equal(tree.activeId, original.id);
  assert.equal(context.openedProjectChatId, original.id);
  assert.equal(context.projectChatReopenPending, false);
  assert.equal((context.projectChatDeliveryScope as unknown as Map<string, string>).get(key), previous.id);
  assert.deepEqual(events, ["api:/api/capabilities/space?id=space-precise&view=chat-progress", "switch:conversation-original", "render:conversation-original", "draft:conversation-original", "url:/", "focus", "stream", "jobs", "tasks"]);
  assert.deepEqual(original.config, { workMode: "task", model: "original-model" });
  assert.deepEqual(original.messages, [oldMessage]);

  tree.activeId = previous.id;
  bound = false;
  await run();
  assert.equal(tree.activeId, previous.id);
  assert.equal(events.at(-1), "error");
});

test("reopen preflight precedes tree repair and startup guards notification draining", () => {
  assert.ok(source.indexOf("const projectChatHandoff = consumeProjectChatHandoff();") < source.indexOf("const CONVERSATION_TREE_KEY"));
  assert.match(source, /const projectChatOpenAllowed =[^;]+;/);
  assert.match(source, /if \(!projectChatOpenAllowed\) showProjectChatOpenError\(\);\s*else \{[\s\S]*loadState\(\)/);
  assert.match(source, /const s = await api\("\/api\/state"\);\s*if \(projectChatReopenPending && !projectChatOpenStillBound\(\)\)/);
  for (const name of ["refreshAgentOps", "startAgentEventStream", "pollCapabilityTasks", "pollGoalCheckIns", "pollWatchAlerts"]) {
    assert.match(implementation(name), /projectChatReopenPending/);
  }
});

test("reopen preflight fails closed when the browser denies localStorage access", () => {
  const snippet = source.match(/const projectChatHandoff = consumeProjectChatHandoff\(\);[\s\S]+?\(conversation\) => conversation.id === projectChatHandoff.conversationId\);/);
  assert.ok(snippet);
  const result = runInNewContext(snippet[0] + "\n({ projectChatOpenAllowed, projectChatStorage })", {
    consumeProjectChatHandoff: () => ({ kind: "open", spaceId: space.id, conversationId: "conversation-original" }),
    window: {
      get localStorage() { throw new Error("denied"); },
      ClownfishProjectChatHandoff: { readBoundConversations: () => ({ ok: false, conversations: [] }) },
    },
  }) as { projectChatOpenAllowed: boolean; projectChatStorage: unknown };
  assert.equal(result.projectChatOpenAllowed, false);
  assert.equal(result.projectChatStorage, null);
  const migrations = source.match(/if \(projectChatOpenAllowed\) \{\s*migrateStorageKey\([\s\S]+?\n\}/);
  assert.ok(migrations);
  let migrated = 0;
  runInNewContext(migrations[0], {
    projectChatOpenAllowed: result.projectChatOpenAllowed,
    get localStorage() { throw new Error("denied"); },
    migrateStorageKey() { migrated++; },
  });
  assert.equal(migrated, 0);
  assert.match(source, /if \(!projectChatOpenAllowed\) showProjectChatOpenError\(\);/);
});

test("reopen error keeps the original DOM for later scripts while making it inert", () => {
  const navigation = { tagName: "NAV", hidden: false, inert: false };
  const script = { tagName: "SCRIPT", hidden: false, inert: false };
  const children: Array<Record<string, unknown>> = [navigation, script];
  let panel: Record<string, unknown> | null = null;
  const document = {
    body: { children, appendChild(node: Record<string, unknown>) { panel = node; children.push(node); } },
    querySelector: (selector: string) => selector === "#projectChatOpenError" ? panel : null,
    createElement: () => ({ id: "", style: {}, setAttribute(_name: string, _value: string) {} }),
  };
  const show = runInNewContext(implementation("showProjectChatOpenError") + "\nshowProjectChatOpenError", { document }) as () => void;
  show();
  show();
  assert.equal(children.length, 3);
  assert.equal(children[0], navigation);
  assert.equal(navigation.hidden, true);
  assert.equal(navigation.inert, true);
  assert.equal(script.hidden, false);
  assert.equal(children[2].id, "projectChatOpenError");
});

test("latest persisted tree replaces the startup snapshot just before reopen", () => {
  const target = { id: "conversation-original", projectSpaceId: space.id, messages: [oldMessage] };
  const latestOther = { id: "conversation-other", messages: [{ side: "me", text: "另一窗口的新消息" }] };
  const persisted: Record<string, { activeId: string; nodes: Record<string, { id: string; projectSpaceId?: string; messages: unknown[] }> }> =
    { [key]: { activeId: latestOther.id, nodes: { [target.id]: target, [latestOther.id]: latestOther } } };
  const latest = runInNewContext(implementation("latestProjectChatOpenTree") + "\nlatestProjectChatOpenTree", {
    projectChatOpenStillBound: () => true,
    projectChatStorage: { getItem: () => JSON.stringify(persisted) },
    CONVERSATION_TREE_KEY: "trees",
    APP_PERSONA_ID: "clownfish",
    projectChatHandoff: { spaceId: space.id, conversationId: target.id },
  }) as () => typeof persisted | null;
  assert.equal(JSON.stringify(latest()), JSON.stringify(persisted));
  persisted[key].nodes[target.id].projectSpaceId = "rebound";
  assert.equal(latest(), null);
});

test("deferred project lookup preserves another tab's active chat, message and draft before selecting the requested chat", async () => {
  const target = { id: "conversation-target", projectSpaceId: space.id, messages: [oldMessage] };
  const other = { id: "conversation-other", messages: [{ side: "me", text: "另一窗口刚写入" }] };
  const stale = { [key]: { activeId: "conversation-stale", nodes: {
    "conversation-stale": { id: "conversation-stale", messages: [] }, [target.id]: target,
  } } };
  const latest = { [key]: { activeId: other.id, nodes: { [other.id]: other, [target.id]: target } } };
  const records = new Map<string, string>([["trees", JSON.stringify(stale)], ["drafts", JSON.stringify({ [other.id]: "另一窗口的新草稿", [target.id]: "目标草稿" })]]);
  let complete!: (value: unknown) => void;
  let flushes = 0;
  let restored = "";
  const context = {
    APP_PERSONA_ID: "clownfish", CONVERSATION_TREE_KEY: "trees", CONVERSATION_DRAFTS_KEY: "drafts",
    projectChatHandoff: { kind: "open", spaceId: space.id, conversationId: target.id },
    projectChatOpenAllowed: true, projectChatReopenPending: true, projectChatDeliveryScope: null,
    openedProjectChatId: "", projectChatNavigation: 0, draftSaveTimer: null,
    projectChatStorage: { getItem: (name: string) => records.get(name) ?? null, setItem: (name: string, value: string) => records.set(name, value) },
    conversationTrees: stale, conversationDrafts: {} as Record<string, string>, chatLogs: { [key]: [] },
    URLSearchParams,
    window: { ClownfishChatProjectProgress: { snapshot: (value: unknown) => value } },
    projectChatOpenStillBound: () => true,
    isOnboardingComplete: () => true, logKey: () => key,
    ensureConversationTree: () => context.conversationTrees[key],
    flushConversationDraft() { flushes++; },
    saveConversationTrees() { records.set("trees", JSON.stringify(context.conversationTrees)); return true; },
    saveLogs() {}, renderLog() {}, renderContacts() {}, renderConversationHeader() {},
    restoreConversationDraft() { restored = context.conversationDrafts[context.conversationTrees[key].activeId] || ""; },
    currentComposerInput: () => ({ value: "旧页面输入", focus() {} }),
    startAgentEventStream() {}, refreshAgentOps: async () => {}, pollCapabilityTasks() {},
    history: { state: null, replaceState() {} }, location: { hash: "" },
    showProjectChatOpenError() { throw new Error("unexpected error UI"); },
    async api() { return new Promise((resolve) => { complete = resolve; }); },
  };
  const run = runInNewContext(implementation("switchConversation", "latestProjectChatOpenTree", "maybeOpenProjectChat") + "\nmaybeOpenProjectChat", context) as () => Promise<void>;
  const waiting = run();
  records.set("trees", JSON.stringify(latest));
  complete({ space });
  await waiting;
  const persisted = JSON.parse(records.get("trees")!);
  assert.equal(persisted[key].activeId, target.id);
  assert.deepEqual(persisted[key].nodes[other.id].messages, other.messages);
  assert.equal(JSON.parse(records.get("drafts")!)[other.id], "另一窗口的新草稿");
  assert.equal(restored, "目标草稿");
  assert.equal(flushes, 0);
  assert.equal((context.projectChatDeliveryScope as unknown as Map<string, string>).get(key), other.id);
});

test("the real goal/watch polling handlers preserve the pre-request node and only acknowledge durable delivery", async () => {
  type Entry = { text: string; deliveryId?: string };
  const nodes: Record<string, { id: string; title: string; updatedAt: number; messages: Entry[] }> = {
    old: { id: "old", title: "旧", updatedAt: 0, messages: [] },
    explicit: { id: "explicit", title: "显式", updatedAt: 0, messages: [] },
    fresh: { id: "fresh", title: "新", updatedAt: 0, messages: [] },
  };
  const tree = { activeId: "old", nodes };
  const acknowledgements: Array<{ path: string; body: unknown }> = [];
  const presented: string[] = [];
  const scope = new Map([[key, "old"]]);
  const pending = new Map<string, (data: unknown) => void>();
  let writable = true;
  let uuid = 0;
  const functions = runInNewContext(
    implementation("recordProjectChatDelivery", "pollGoalCheckIns", "pollWatchAlerts") +
      "\n({ pollGoalCheckIns, pollWatchAlerts })",
    {
      APP_PERSONA_ID: "clownfish", goalCheckInBusy: false, watchAlertBusy: false, MAX_LOG_MESSAGES: 500,
      projectChatReopenPending: false,
      conversationTrees: { [key]: tree }, chatLogs: { [key]: nodes.old.messages },
      crypto: { randomUUID: () => String(++uuid) },
      logKey: () => key,
      captureProjectChatDelivery: () => scope,
      isOnboardingComplete: () => true,
      conversationTitle: (_messages: Entry[], title: string) => title,
      saveConversationTrees: () => writable,
      saveLogs() {}, updateRailStats() {}, renderContacts() {}, renderConversationHeader() {},
      currentComposerInput: () => null,
      addRow: (_side: string, _who: string, text: string) => presented.push(text),
      async api(path: string, body?: unknown) {
        if (body) { acknowledgements.push({ path, body }); return {}; }
        return new Promise((resolve) => pending.set(path, resolve));
      },
    },
  ) as { pollGoalCheckIns(): Promise<void>; pollWatchAlerts(): Promise<void> };

  const goal = functions.pollGoalCheckIns();
  const watch = functions.pollWatchAlerts();
  tree.activeId = "fresh";
  pending.get("/api/personal-work/goals/checkins")?.({
    checkIns: [{ id: "goal", title: "有明确会话", sessionId: "explicit", pendingSince: "now" }],
  });
  pending.get("/api/watch/alerts")?.({ alerts: [{ id: "watch", itemText: "旧对话", message: "更新" }] });
  await Promise.all([goal, watch]);
  assert.equal(nodes.fresh.messages.length, 0);
  assert.match(nodes.explicit.messages[0].text, /有明确会话/);
  assert.match(nodes.old.messages[0].text, /旧对话/);
  assert.deepEqual(presented, []);
  assert.equal(acknowledgements.length, 2);

  const retained = functions.pollWatchAlerts();
  delete nodes.old;
  pending.get("/api/watch/alerts")?.({ alerts: [{ id: "deferred", itemText: "旧节点已删", message: "更新" }] });
  await retained;
  assert.equal(acknowledgements.length, 2);

  const failedWrite = functions.pollGoalCheckIns();
  writable = false;
  pending.get("/api/personal-work/goals/checkins")?.({
    checkIns: [{ id: "failed", title: "写入失败", sessionId: "explicit", pendingSince: "now" }],
  });
  await failedWrite;
  assert.equal(nodes.explicit.messages.length, 1);
  assert.equal(nodes.fresh.messages.length, 0);
  assert.equal(acknowledgements.length, 2);
});
