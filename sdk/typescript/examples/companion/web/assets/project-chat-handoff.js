(function (root) {
  "use strict";

  const parameter = "projectTransfer";
  const keyPrefix = "clownfish-project-chat-transfer-v1:";
  const openParameter = "projectOpen";
  const openErrorParameter = "projectOpenError";
  const openKeyPrefix = "clownfish-project-chat-open-v1:";
  const conversationTreesKey = "clownfish-conversation-trees-v20260813b";
  const otherActions = ["goal", "goalId", "title", "session", "discuss", "idea"];
  const timeoutMs = 2 * 60_000;
  const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
  const validSpaceId = (value) => typeof value === "string" && value.length > 0 && value.length <= 120 &&
    value === value.trim() && value.isWellFormed() && !/[\x00-\x1f\x7f]/u.test(value);
  const validConversationId = (value) => typeof value === "string" && /^conversation-[^\s\x00-\x1f\x7f]{1,160}$/u.test(value);

  // Read the persisted tree without invoking the chat page's repair/create path.
  function readBoundConversations(storage, spaceId, { personaId = "clownfish" } = {}) {
    const empty = { ok: false, conversations: [] };
    if (!validSpaceId(spaceId) || typeof personaId !== "string" || !personaId) return empty;
    try {
      const raw = storage.getItem(conversationTreesKey);
      if (raw === null) return { ok: true, conversations: [] };
      const trees = JSON.parse(raw);
      if (!trees || typeof trees !== "object" || Array.isArray(trees)) return empty;
      const tree = trees["persona:" + personaId];
      if (tree === undefined) return { ok: true, conversations: [] };
      if (!tree || !tree.nodes || typeof tree.nodes !== "object" || Array.isArray(tree.nodes)) return empty;
      const conversations = Object.entries(tree.nodes).flatMap(([id, node]) => {
        if (!validConversationId(id) || !node || typeof node !== "object" || Array.isArray(node) ||
            node.id !== id || node.projectSpaceId !== spaceId || !Array.isArray(node.messages)) return [];
        return [{ id, title: typeof node.title === "string" ? node.title : "", updatedAt: node.updatedAt,
          projectSpaceId: spaceId }];
      });
      return { ok: true, conversations };
    } catch { return empty; }
  }

  function startOpen(storage, spaceId, conversationId, { now = Date.now(), token = root.crypto.randomUUID() } = {}) {
    if (!validSpaceId(spaceId) || !validConversationId(conversationId) || typeof token !== "string" ||
        !tokenPattern.test(token) || !Number.isSafeInteger(now)) throw new Error("无法打开项目对话");
    storage.setItem(openKeyPrefix + token, JSON.stringify({ version: 1, spaceId, conversationId, createdAt: now }));
    return "/?" + new URLSearchParams({ [openParameter]: token });
  }

  function start(storage, spaceId, { now = Date.now(), token = root.crypto.randomUUID() } = {}) {
    if (!validSpaceId(spaceId) || typeof token !== "string" || !tokenPattern.test(token) || !Number.isSafeInteger(now)) {
      throw new Error("无法转交项目");
    }
    storage.setItem(keyPrefix + token, JSON.stringify({ version: 1, spaceId, createdAt: now }));
    return "/?" + new URLSearchParams({ [parameter]: token });
  }

  function consume(location, history, storage, { now = Date.now() } = {}) {
    const params = new URLSearchParams(location.search);
    if (params.has(openParameter) || params.has(openErrorParameter)) {
      const tokens = params.getAll(openParameter);
      const mixed = tokens.length !== 1 || params.has(openErrorParameter) || params.has(parameter) ||
        otherActions.some((name) => params.has(name));
      let raw = null;
      try {
        for (const token of new Set(tokens)) {
          if (!tokenPattern.test(token)) continue;
          const key = openKeyPrefix + token;
          if (!mixed) raw = storage.getItem(key);
          storage.removeItem(key);
        }
        for (const token of new Set(params.getAll(parameter))) {
          if (tokenPattern.test(token)) storage.removeItem(keyPrefix + token);
        }
      } catch { raw = null; }
      params.delete(openParameter);
      params.delete(parameter);
      for (const name of otherActions) params.delete(name);
      params.set(openErrorParameter, "1");
      try { history.replaceState(history.state, "", "/?" + params.toString() + location.hash); }
      catch { return { kind: "open", spaceId: "", conversationId: "" }; }
      if (!raw || raw.length > 512) return { kind: "open", spaceId: "", conversationId: "" };
      try {
        const value = JSON.parse(raw);
        if (value?.version === 1 && validSpaceId(value.spaceId) && validConversationId(value.conversationId) &&
            Number.isSafeInteger(value.createdAt) && Number.isSafeInteger(now) &&
            value.createdAt <= now && now - value.createdAt <= timeoutMs) {
          return { kind: "open", spaceId: value.spaceId, conversationId: value.conversationId };
        }
      } catch {}
      return { kind: "open", spaceId: "", conversationId: "" };
    }
    if (!params.has(parameter)) return null;
    const tokens = params.getAll(parameter);
    const mixed = tokens.length !== 1 || otherActions.some((name) => params.has(name));
    let raw = null;
    try {
      for (const token of new Set(tokens)) {
        if (!tokenPattern.test(token)) continue;
        const key = keyPrefix + token;
        if (!mixed) raw = storage.getItem(key);
        storage.removeItem(key);
      }
    } catch { raw = null; }

    params.delete(parameter);
    for (const name of otherActions) params.delete(name);
    const search = params.toString();
    try {
      history.replaceState(history.state, "", "/" + (search ? "?" + search : "") + location.hash);
    } catch { return { spaceId: "" }; }

    if (!raw || raw.length > 512) return { spaceId: "" };
    try {
      const value = JSON.parse(raw);
      if (value?.version === 1 && validSpaceId(value.spaceId) && Number.isSafeInteger(value.createdAt) &&
        Number.isSafeInteger(now) && value.createdAt <= now && now - value.createdAt <= timeoutMs) {
        return { spaceId: value.spaceId };
      }
    } catch {}
    return { spaceId: "" };
  }

  const api = Object.freeze({ start, startOpen, consume, readBoundConversations });
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.ClownfishProjectChatHandoff = api;
})(typeof window !== "undefined" ? window : globalThis);
