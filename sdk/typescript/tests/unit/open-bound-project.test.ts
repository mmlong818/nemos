import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync("examples/companion/web/index.html", "utf8");
const key = "persona:clownfish";
const projectA = { id: "space-a", title: "同名项目", status: "active" };
const projectB = { id: "space-b", title: "同名项目", status: "active" };

function implementation(...names: string[]) {
  return names.map(name => {
    const match = source.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]+?^\\}`, "m"));
    assert.ok(match, name);
    return match[0];
  }).join("\n");
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function harness() {
  const a = { id: "chat-a", projectSpaceId: projectA.id, messages: [{ side: "me", text: "原对话" }], config: { model: "original" } };
  const b = { id: "chat-b", messages: [{ kind: "project-progress", projectProgress: { space: projectB } }], config: { model: "old" } };
  const tree = { activeId: a.id, nodes: { [a.id]: a, [b.id]: b } };
  const input = { id: "txt", value: "草稿  \n" };
  const button = { hidden: true, disabled: false };
  const elements: Record<string, { hidden?: boolean; disabled?: boolean; textContent?: string }> = {
    "#chatProjectScope": { hidden: false }, "#conversationProjectLabel": { textContent: "" },
    "#setConversationProject": { textContent: "" }, "#openConversationProject": button,
    "#clearConversationProject": { hidden: false },
  };
  const storage = new Map<string, string>([
    ["drafts", JSON.stringify({ "chat-b": "历史草稿" })],
    ["trees", JSON.stringify({ [key]: tree })],
  ]);
  const requests: Array<{ path: string; pending: ReturnType<typeof deferred> }> = [];
  const notices: string[] = [];
  const alerts: string[] = [];
  let denyDraftRead = false;
  let denyTreeRead = false;
  let denyWrite = false;
  let ignoreWrite = false;
  const context = {
    conversationTrees: { [key]: tree }, conversationDrafts: {} as Record<string, string>,
    projectBindingGeneration: 0, projectChatNavigation: 0, boundProjectOpenRequest: null,
    boundProjectNavigationDraft: null, boundProjectComposerComposing: false,
    projectBindingLabels: new Map([[projectA.id, projectA]]),
    draftSaveTimer: null, CONVERSATION_DRAFTS_KEY: "drafts", CONVERSATION_TREE_KEY: "trees",
    state: { target: { kind: "persona" }, pendingFile: null, pendingImage: null } as {
      target: { kind: string } | null; pendingFile: unknown; pendingImage: unknown;
    },
    localStorage: {
      getItem(name: string) {
        if ((name === "drafts" && denyDraftRead) || (name === "trees" && denyTreeRead)) throw Error("denied");
        return storage.get(name) ?? null;
      },
      setItem(name: string, value: string) { if (denyWrite) throw Error("quota"); if (!ignoreWrite) storage.set(name, value); },
    },
    window: {
      location: { href: "/" }, alert: (message: string) => alerts.push(message),
      ClownfishChatProjectProgress: {
        normalizeProjectId: (value: unknown) => typeof value === "string" ? value.trim() : "",
        snapshot: (value: unknown) => value,
      },
    },
    URLSearchParams, Object, clearTimeout: () => {},
    $: (selector: string) => elements[selector],
    logKey: () => key, activeConversationId: () => tree.activeId,
    activeConversation: () => tree.nodes[tree.activeId as keyof typeof tree.nodes],
    currentComposerInput: () => input,
    projectProgressAvailable: () => !!context.state.target,
    projectProgressNaturalLanguageAvailable: () => !!context.state.target,
    setProjectProgressStatus: (message: string) => notices.push(message),
    async api(path: string) { const pending = deferred(); requests.push({ path, pending }); return pending.promise; },
  };
  const methods = runInNewContext(
    implementation("boundProjectId", "projectScope", "currentProjectScope", "renderConversationProject",
      "boundProjectOpenIsCurrent", "storedBoundProjectId", "boundProjectStillPersisted",
      "boundProjectPersistenceMessage",
      "invalidateBoundProjectOpenFromStorage", "persistBoundProjectDraft",
      "openBoundConversationProject", "flushConversationDraft") +
      "\n({ render: renderConversationProject, open: openBoundConversationProject, invalidate: invalidateBoundProjectOpenFromStorage, persist: persistBoundProjectDraft, flush: flushConversationDraft })",
    context,
  ) as { render(): void; open(): Promise<void>; invalidate(event: unknown): void; persist(request: unknown): boolean; flush(): void };
  return {
    ...methods, context, tree, a, b, input, button, storage, requests, notices, alerts,
    denyDraftRead: () => { denyDraftRead = true; }, denyTreeRead: () => { denyTreeRead = true; },
    denyWrite: () => { denyWrite = true; },
    ignoreWrite: () => { ignoreWrite = true; },
    resolve(index = 0, project = projectA) { requests[index].pending.resolve({ space: project }); },
    reject(index: number, error: unknown) { requests[index].pending.reject(error); },
    draft() { return JSON.parse(storage.get("drafts") || "{}"); },
  };
}

test("only the live conversation's exact binding offers an open action; historical same-name cards do not", async () => {
  const h = harness();
  h.render();
  assert.equal(h.button.hidden, false);
  const pending = h.open();
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].path, "/api/capabilities/space?id=space-a&view=chat-progress");
  h.resolve(0, projectB);
  await pending;
  assert.equal(h.context.window.location.href, "/");
  assert.equal(h.draft()[h.a.id], undefined);
  h.tree.activeId = h.b.id;
  h.render();
  assert.equal(h.button.hidden, true);
  await h.open();
  assert.equal(h.requests.length, 1);
  assert.deepEqual(h.b.messages, [{ kind: "project-progress", projectProgress: { space: projectB } }]);
});

test("ineligible mode, cleared binding, and rebind invalidate the entry and its pending lookup", async () => {
  const h = harness();
  h.context.state.target = null;
  h.render();
  assert.equal(h.button.hidden, true);
  await h.open();
  assert.equal(h.requests.length, 0);
  h.context.state.target = { kind: "persona" };
  delete (h.a as { projectSpaceId?: string }).projectSpaceId;
  h.render();
  assert.equal(h.button.hidden, true);
  await h.open();
  assert.equal(h.requests.length, 0);
  h.a.projectSpaceId = projectA.id;
  const pending = h.open();
  h.a.projectSpaceId = projectB.id;
  h.context.projectBindingGeneration++;
  h.storage.set("trees", JSON.stringify({ [key]: h.tree }));
  h.resolve();
  await pending;
  assert.equal(h.context.window.location.href, "/");
  assert.equal(h.draft()[h.a.id], undefined);
  h.render();
  assert.equal(h.button.hidden, false);
  const rebound = h.open();
  assert.equal(h.requests[1].path, "/api/capabilities/space?id=space-b&view=chat-progress");
  h.resolve(1, projectB);
  await rebound;
  assert.equal(h.context.window.location.href, "/spaces?space=space-b");
});

test("double click makes one request and exact preview navigates with the full live draft", async () => {
  const h = harness();
  h.input.value = "x".repeat(12001) + "  \n";
  const first = h.open();
  const second = h.open();
  assert.equal(h.requests.length, 1);
  assert.equal(h.button.disabled, true);
  h.resolve();
  await Promise.all([first, second]);
  assert.equal(h.draft()[h.a.id], h.input.value);
  assert.equal(h.draft()[h.b.id], "历史草稿");
  assert.equal(h.context.window.location.href, "/spaces?space=space-a");
  assert.equal(h.a.projectSpaceId, projectA.id);
  assert.deepEqual(h.a.messages, [{ side: "me", text: "原对话" }]);
  assert.deepEqual(h.a.config, { model: "original" });
  assert.equal(h.context.state.pendingFile, null);
  assert.equal(h.context.state.pendingImage, null);
});

test("an edit during validation and a pending autosave retain exact current text without sending", async () => {
  const h = harness();
  h.context.draftSaveTimer = 42 as never;
  const opened = h.open();
  h.input.value = "GET 期间新写的文字 \n";
  h.resolve();
  await opened;
  assert.equal(h.draft()[h.a.id], "GET 期间新写的文字 \n");
  assert.equal(h.context.draftSaveTimer, null);
  assert.equal(h.requests.length, 1);
  h.flush();
  assert.equal(h.draft()[h.a.id], h.input.value);
  h.input.value = "离开时再编辑";
  h.flush();
  assert.equal(h.draft()[h.a.id], "离开时再编辑");
});

test("switch away and back, rebind ABA, and late success or failure cannot navigate", async () => {
  for (const finish of ["success", "failure"]) {
    const h = harness();
    const opened = h.open();
    h.tree.activeId = h.b.id;
    h.context.projectChatNavigation++;
    h.tree.activeId = h.a.id;
    if (finish === "success") h.resolve();
    else h.reject(0, { status: 404, data: { code: "project_not_found" } });
    await opened;
    assert.equal(h.context.window.location.href, "/");
    assert.equal(h.draft()[h.a.id], undefined);
    assert.deepEqual(h.notices, []);
  }
  const h = harness();
  const opened = h.open();
  h.a.projectSpaceId = projectB.id;
  h.context.projectBindingGeneration++;
  h.a.projectSpaceId = projectA.id;
  h.context.projectBindingGeneration++;
  h.resolve();
  await opened;
  assert.equal(h.context.window.location.href, "/");
  assert.equal(h.draft()[h.a.id], undefined);
});

test("another tab's durable clear or rebind blocks a stale local binding", async () => {
  for (const replacement of [undefined, projectB.id]) {
    const h = harness();
    const opened = h.open();
    const persisted = { [key]: { activeId: h.a.id, nodes: {
      [h.a.id]: { id: h.a.id, ...(replacement ? { projectSpaceId: replacement } : {}) },
    } } };
    h.storage.set("trees", JSON.stringify(persisted));
    h.resolve();
    await opened;
    assert.equal(h.context.window.location.href, "/");
    assert.equal(h.draft()[h.a.id], undefined);
    assert.match(h.notices.at(-1) || "", /项目绑定已变化/);
    assert.equal(h.a.projectSpaceId, projectA.id);
  }
});

test("unreadable, absent, or malformed persisted trees fail closed before fetching project details", async () => {
  for (const mode of ["denied", "missing", "malformed", "missing-node"]) {
    const h = harness();
    if (mode === "denied") h.denyTreeRead();
    if (mode === "missing") h.storage.delete("trees");
    if (mode === "malformed") h.storage.set("trees", "{");
    if (mode === "missing-node") h.storage.set("trees", JSON.stringify({ [key]: { activeId: h.a.id, nodes: {} } }));
    await h.open();
    assert.equal(h.requests.length, 0, mode);
    assert.equal(h.context.window.location.href, "/", mode);
    assert.equal(h.a.projectSpaceId, projectA.id, mode);
    assert.equal(h.draft()[h.a.id], undefined, mode);
    assert.equal(h.input.value, "草稿  \n", mode);
    assert.match(h.notices.at(-1) || "", mode === "missing-node" || mode === "missing"
      ? /项目绑定已变化/ : /无法核对本机保存的会话项目/, mode);
  }
});

test("tree storage becoming unreadable or malformed during validation blocks navigation", async () => {
  for (const mode of ["denied", "missing", "malformed"]) {
    const h = harness();
    const opened = h.open();
    if (mode === "denied") h.denyTreeRead();
    if (mode === "missing") h.storage.delete("trees");
    if (mode === "malformed") h.storage.set("trees", "{");
    h.resolve();
    await opened;
    assert.equal(h.requests.length, 1, mode);
    assert.equal(h.context.window.location.href, "/", mode);
    assert.equal(h.a.projectSpaceId, projectA.id, mode);
    assert.equal(h.draft()[h.a.id], undefined, mode);
    assert.match(h.notices.at(-1) || "", mode === "missing"
      ? /项目绑定已变化/ : /无法核对本机保存的会话项目/, mode);
  }
});

test("storage event invalidates an in-flight request even if another tab rebinds the same ID", async () => {
  const h = harness();
  const opened = h.open();
  const changed = { [key]: { activeId: h.a.id, nodes: { [h.a.id]: { id: h.a.id, projectSpaceId: projectB.id } } } };
  h.invalidate({ key: "trees", newValue: JSON.stringify(changed) });
  h.storage.set("trees", JSON.stringify({ [key]: h.tree }));
  h.resolve();
  await opened;
  assert.equal(h.context.window.location.href, "/");
  assert.equal(h.draft()[h.a.id], undefined);
  assert.match(h.notices.at(-1) || "", /项目绑定已变化/);
});

test("404 and transient errors retain binding, messages, history, and draft", async () => {
  for (const [error, expected] of [
    [{ status: 404, data: { code: "project_not_found" } }, /项目已不存在/],
    [new Error("network"), /暂时无法打开/],
  ] as const) {
    const h = harness();
    const opened = h.open();
    h.reject(0, error);
    await opened;
    assert.match(h.notices.at(-1) || "", expected);
    assert.equal(h.context.window.location.href, "/");
    assert.equal(h.a.projectSpaceId, projectA.id);
    assert.equal(h.input.value, "草稿  \n");
    assert.equal(h.draft()[h.b.id], "历史草稿");
    assert.deepEqual(h.a.messages, [{ side: "me", text: "原对话" }]);
  }
});

test("storage denial, quota, and failed readback block navigation without truncating text", async () => {
  for (const mode of ["read", "write", "readback"]) {
    const h = harness();
    h.input.value = "长".repeat(12001) + "  ";
    if (mode === "read") h.denyDraftRead();
    if (mode === "write") h.denyWrite();
    if (mode === "readback") h.ignoreWrite();
    const opened = h.open();
    h.resolve();
    await opened;
    assert.equal(h.context.window.location.href, "/");
    assert.match(h.notices.at(-1) || "", /草稿未能保存/);
    assert.equal(h.input.value.length, 12003);
    assert.equal(h.a.projectSpaceId, projectA.id);
  }
});

test("pending file or image before and during validation, plus IME, leave the current chat intact", async () => {
  for (const kind of ["pendingFile", "pendingImage"] as const) {
    for (const during of [false, true]) {
      const h = harness();
      if (!during) h.context.state[kind] = { name: kind };
      const opened = h.open();
      if (during) { h.context.state[kind] = { name: kind }; h.resolve(); }
      await opened;
      assert.equal(h.context.window.location.href, "/");
      assert.equal(h.requests.length, during ? 1 : 0);
      assert.equal(h.draft()[h.a.id], undefined);
      assert.deepEqual(h.context.state[kind], { name: kind });
      assert.equal(h.alerts.length, 1);
    }
  }
  const h = harness();
  h.context.boundProjectComposerComposing = true;
  await h.open();
  assert.equal(h.requests.length, 0);
  assert.equal(h.context.window.location.href, "/");
  assert.equal(h.input.value, "草稿  \n");
});
