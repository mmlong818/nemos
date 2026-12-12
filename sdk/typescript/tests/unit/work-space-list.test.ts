import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync("examples/companion/web/assets/work-center.js", "utf8");
const listCode = source.slice(source.indexOf("let spaceSearchQuery ="), source.indexOf("let openingProjectConversation ="));

function fixture(spaces: Array<{ id: string; title: string; description?: string; status: string }>) {
  const listeners: Record<string, (event: any) => void> = {};
  const nodes: Record<string, any> = {};
  const menus: any[] = [];
  const triggers: any[] = [];
  const document: any = {
    activeElement: null,
    body: { append(menu: any) { menu.parentElement = this; } },
    addEventListener(name: string, callback: (event: any) => void) { listeners[name] = callback; },
    querySelectorAll(selector: string) { return selector === "[data-space-menu]" ? menus : triggers; },
  };
  const node = (id: string) => {
    if (nodes[id]) return nodes[id];
    const result: any = nodes[id] = { id, innerHTML: "", textContent: "", hidden: false, open: false };
    if (id === "spaceList") Object.defineProperty(result, "innerHTML", { get() { return this.html || ""; }, set(html: string) {
      this.html = html;
      menus.length = triggers.length = 0;
      for (const [, menuId] of html.matchAll(/data-space-menu-toggle="([^"]+)"/g)) {
        triggers.push({ dataset: { spaceMenuToggle: menuId }, attributes: {} as Record<string, string>,
          setAttribute(key: string, value: string) { this.attributes[key] = value; },
          focus() { document.activeElement = this; },
          getBoundingClientRect: () => ({ top: 100, bottom: 130, right: 300 }), });
        const host = { append(menu: any) { menu.parentElement = this; } };
        menus.push({ dataset: { spaceMenu: menuId }, hidden: true, style: {}, parentElement: host,
          getBoundingClientRect: () => ({ height: 70, width: 130 }),
          querySelector: () => ({ focus() {} }), });
      }
    } });
    return result;
  };
  const content = node("content");
  Object.defineProperty(content, "innerHTML", { get() { return this.html || ""; }, set(html: string) {
    this.html = html;
    for (const id of ["spaceSearch", "spaceListSummary", "spaceList", "spaceNoMatches", "archivedSpaces", "archivedSpacesSummary", "archivedSpaceList"]) delete nodes[id];
    const search = node("spaceSearch");
    search.value = /id="spaceSearch"[^>]*value="([^"]*)"/.exec(html)?.[1] || "";
    search.selectionStart = search.selectionEnd = search.value.length;
    search.focus = () => { document.activeElement = search; };
    search.setSelectionRange = (start: number, end: number) => { search.selectionStart = start; search.selectionEnd = end; };
  } });
  const snapshot = { spaces, tasks: [], artifacts: [] };
  const edits: string[] = [];
  const statuses: Array<[string, string]> = [];
  let confirms = true;
  const ctx: any = { state: { snapshot }, document, window: { innerWidth: 390, innerHeight: 844, addEventListener() {} },
    $: (selector: string) => node(selector.slice(1)), escapeHtml: (value: unknown) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"),
    projectHref: (id: string) => `/spaces?space=${encodeURIComponent(id)}`, encodeURIComponent,
    storylineOf: () => ({ status: "active", nextAction: "next" }),
    spaceById: (id: string) => snapshot.spaces.find(space => space.id === id),
    openSpaceDialog: (space: { id: string }) => edits.push(space.id),
    setSpaceStatus: (id: string, status: string) => { statuses.push([id, status]); },
    confirm: () => confirms,
  };
  const api: any = runInNewContext(`${listCode}\n({ renderSpaces, renderSpaceResults, stateOf: () => ({ spaceSearchQuery, spaceArchivedOpen, spaceOpenMenuId }) });`, ctx);
  const click = async (attribute: string, id: string) => content.onclick({ target: { closest: (selector: string) => selector === `[${attribute}]` ? (attribute === "data-space-menu-toggle" ? triggers.find(trigger => trigger.dataset.spaceMenuToggle === id) : { dataset: { [attribute.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]: id } }) : null } });
  return { api, node, document, listeners, menus, triggers, edits, statuses, click, setConfirms(value: boolean) { confirms = value; } };
}

test("项目搜索在首屏输入，按名称及说明筛选全部活动和归档项目，保留输入焦点", () => {
  const spaces = Array.from({ length: 85 }, (_, i) => ({ id: `space-${i}`, title: `项目 ${i}`, description: "普通说明", status: "active" }));
  spaces.push({ id: "late", title: "末尾目标", description: "特别说明", status: "active" }, { id: "old", title: "旧项目", description: "特别归档", status: "archived" });
  const f = fixture(spaces);
  f.api.renderSpaces();
  const search = f.node("spaceSearch");
  assert.ok(f.node("content").innerHTML.indexOf('id="spaceSearch"') < f.node("content").innerHTML.indexOf('id="spaceList"'));
  assert.match(f.node("spaceList").innerHTML, /space-84/);
  search.focus(); search.value = "特别"; search.oninput();
  assert.equal(f.node("spaceSearch"), search);
  assert.equal(f.document.activeElement, search);
  assert.match(f.node("spaceList").innerHTML, /末尾目标/);
  assert.doesNotMatch(f.node("spaceList").innerHTML, /项目 0/);
  assert.match(f.node("archivedSpaceList").innerHTML, /旧项目/);
  assert.equal(f.node("archivedSpaces").open, true);
  assert.equal(f.node("spaceListSummary").textContent, "2 个搜索结果");
  search.value = "末尾目标"; search.oninput();
  assert.match(f.node("spaceList").innerHTML, /末尾目标/);
  assert.equal(f.node("archivedSpaces").hidden, true);
  search.value = "不匹配"; search.oninput();
  assert.equal(f.node("spaceNoMatches").hidden, false);
  assert.equal(f.node("spaceList").innerHTML, "");
  assert.equal(f.node("spaceListSummary").textContent, "0 个搜索结果");
});

test("没有项目时显示创建提示，输入任意查询后显示无结果", () => {
  const f = fixture([]);
  f.api.renderSpaces();
  assert.match(f.node("spaceList").innerHTML, /还没有项目/);
  assert.equal(f.node("archivedSpaces").hidden, true);
  const search = f.node("spaceSearch");
  search.value = "任意查询"; search.oninput();
  assert.equal(f.node("spaceList").innerHTML, "");
  assert.equal(f.node("spaceNoMatches").hidden, false);
});

test("搜索不保存或丢失光标，手动归档展开状态跨搜索及重绘保持，页面实例之间不串状态", () => {
  const spaces = [{ id: "a", title: "活动", status: "active" }, { id: "b", title: "归档", status: "archived" }];
  const f = fixture(spaces);
  f.api.renderSpaces();
  const details = f.node("archivedSpaces");
  details.open = false;
  f.node("archivedSpacesSummary").onclick();
  details.open = true;
  const search = f.node("spaceSearch");
  search.focus(); search.value = "归"; search.selectionStart = 1; search.selectionEnd = 1; search.oninput();
  assert.deepEqual(f.statuses, []);
  search.value = ""; search.oninput();
  assert.equal(details.open, true);
  f.api.renderSpaces();
  assert.equal(f.node("spaceSearch").value, "");
  assert.equal(f.node("archivedSpaces").open, true);
  assert.equal(f.document.activeElement, f.node("spaceSearch"));
  assert.equal(f.node("spaceSearch").selectionStart, 1);
  const other = fixture(spaces);
  other.api.renderSpaces();
  assert.equal(other.node("archivedSpaces").open, false);
  assert.equal(other.node("spaceSearch").value, "");
});

test("同名同说明及短尾号碰撞项目显示可区分身份，打开和操作使用完整 ID", async () => {
  const ids = ["alpha-123456", "bravo-123456", "charlie-987654"];
  const spaces = ids.map(id => ({ id, title: "同名", description: "", status: "active" }));
  spaces.push({ id: "archived-123456", title: "同名", description: "", status: "archived" });
  const f = fixture(spaces);
  f.api.renderSpaces();
  const html = f.node("spaceList").innerHTML;
  assert.match(html, /alpha-123456/);
  assert.match(html, /bravo-123456/);
  for (const id of ids) assert.match(html, new RegExp(`/spaces\\?space=${id}`));
  assert.match(f.node("archivedSpaceList").innerHTML, /archived-123456/);
  await f.click("data-edit-space", ids[0]);
  assert.deepEqual(f.edits, [ids[0]]);
  f.setConfirms(false);
  await f.click("data-archive-space", ids[1]);
  assert.deepEqual(f.statuses, []);
  f.setConfirms(true);
  await f.click("data-archive-space", ids[1]);
  await f.click("data-restore-space", "archived-123456");
  assert.deepEqual(f.statuses, [[ids[1], "archived"], ["archived-123456", "active"]]);
});

test("相同非空说明仍显示唯一身份，搜索在保存后的重绘继续生效", () => {
  const spaces = [{ id: "north-654321", title: "重复标题", description: "相同目标", status: "active" },
    { id: "south-654321", title: "重复标题", description: "相同目标", status: "active" }];
  const f = fixture(spaces);
  f.api.renderSpaces();
  assert.match(f.node("spaceList").innerHTML, /north-654321/);
  assert.match(f.node("spaceList").innerHTML, /south-654321/);
  const search = f.node("spaceSearch");
  search.value = "相同目标"; search.oninput();
  spaces.push({ id: "third", title: "新增", description: "相同目标", status: "active" });
  f.api.renderSpaces();
  assert.equal(f.node("spaceSearch").value, "相同目标");
  assert.match(f.node("spaceList").innerHTML, /新增/);
  assert.equal(f.node("spaceListSummary").textContent, "3 个搜索结果");
});

test("同名且长说明仅末尾不同的项目仍显示各自的短 ID", () => {
  const prefix = "相同的长期目标说明".repeat(8);
  const f = fixture([
    { id: "north-abcdef", title: "同名项目", description: `${prefix}甲`, status: "active" },
    { id: "south-zyxwvu", title: "同名项目", description: `${prefix}乙`, status: "active" },
  ]);
  f.api.renderSpaces();
  const html = f.node("spaceList").innerHTML;
  assert.match(html, /<small class="space-identity"> · abcdef<\/small>/);
  assert.match(html, /<small class="space-identity"> · zyxwvu<\/small>/);
});

test("更多操作只展开一个，重复点击关闭，Escape 把焦点还给触发按钮", async () => {
  const f = fixture([{ id: "one", title: "一", status: "active" }, { id: "two", title: "二", status: "active" }]);
  f.api.renderSpaces();
  await f.click("data-space-menu-toggle", "one");
  assert.equal(f.menus[0].hidden, false);
  assert.equal(f.menus[0].parentElement, f.document.body);
  assert.equal(f.triggers[0].attributes["aria-expanded"], "true");
  await f.click("data-space-menu-toggle", "two");
  assert.equal(f.menus[0].hidden, true);
  assert.equal(f.menus[1].hidden, false);
  assert.equal(f.menus[1].parentElement, f.document.body);
  await f.click("data-space-menu-toggle", "two");
  assert.equal(f.menus[1].hidden, true);
  await f.click("data-space-menu-toggle", "one");
  let prevented = false;
  f.listeners.keydown({ key: "Escape", preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(f.menus[0].hidden, true);
  assert.equal(f.document.activeElement, f.triggers[0]);
  await f.click("data-space-menu-toggle", "two");
  f.listeners.pointerdown({ target: { closest: () => null } });
  assert.equal(f.menus[1].hidden, true);
});
