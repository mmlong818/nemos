import { randomUUID } from "node:crypto";
import { MediaBudgetStore } from "./media-budget-store.js";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type {
  AgentExtensionManifest,
  AgentExtensionProvider,
  AgentExtensionToolDescriptor,
  AgentTool,
} from "../../src/index.js";

/** 用设置里验证过的生图型号出图；没有可用型号时抛错说明原因。 */
export type VerifiedImageGenerator = (prompt: string, options: { size?: string; quality?: string }) => Promise<{ data: Buffer; mime: string }>;
let mediaBudgetStore: MediaBudgetStore | undefined;
export function configureBundledMediaBudgetStore(store: MediaBudgetStore): void { mediaBudgetStore = store; }
async function withMediaBudget<T>(modality: "image" | "video", amount: number, run: () => Promise<T>): Promise<T> {
  if (!mediaBudgetStore) throw new Error("媒体预算服务未就绪，已阻止有偿媒体请求。");
  const key = { provider: "media-api", modality, taskId: "service-lifetime-v1", owner: "companion-media" };
  const id = randomUUID(); mediaBudgetStore.reserve(key, id, amount); mediaBudgetStore.start(key, id);
  try { const result = await run(); mediaBudgetStore.finish(key, id); return result; }
  catch (error) { try { mediaBudgetStore.markAmbiguous(key, id); } catch { /* preserve request error */ } throw error; }
}

export type BundledCapabilityPluginId = "browser.playwright" | "analysis.safe-table" | "productivity.communication-files" | "media.generate";

export interface BundledCapabilityPluginStatus {
  id: BundledCapabilityPluginId;
  name: string;
  description: string;
  installed: boolean;
  installable: boolean;
  runtimeState: "dependencies-ready" | "configured-unverified" | "needs-configuration" | "missing-dependency";
  runtimeSummary: string;
  dependencySummary: string;
  reason?: string;
  manifest: AgentExtensionManifest;
}

/**
 * 这个插件会不会在**没有扩展沙箱**的情况下启动本机进程。
 *
 * 不复用 SDK 的 requiresUnsandboxedExecutionApproval：那个判定带一条
 * `source.type !== "builtin"` 的总闸，而本文件里四个插件全是 builtin，
 * 于是它对它们一律返回 false。用它来把安装确认门，门就永远不会关——
 * 内置身份决定的是"随应用发布、不用下载"，不该顺带免掉"它不在沙箱里跑"这件事。
 *
 * 判定看三件事：是否 mcp 运行时（module 运行时在进程内跑，entry 是 `builtin:` 伪入口，
 * 不启动任何东西）、有没有入口、有没有声明沙箱。只认 mcp 也与 SDK 自己的规则一致：
 * 清单校验里写着"runtime.sandbox is only supported for MCP runtimes"。
 */
export function spawnsUnsandboxedProcess(manifest: AgentExtensionManifest): boolean {
  return manifest.runtime?.type === "mcp" && Boolean(manifest.runtime.entry) && !manifest.runtime.sandbox;
}

export function bundledCapabilityPluginCatalog(input: {
  packageRoot: string;
  installedIds?: readonly string[];
  installedManifests?: readonly AgentExtensionManifest[];
  browserExecutablePath?: string | null;
  mediaConfigured?: boolean;
}): BundledCapabilityPluginStatus[] {
  const installed = new Set(input.installedIds ?? []);
  const installedManifests = new Map((input.installedManifests ?? []).map((manifest) => [manifest.id, manifest]));
  const playwrightCli = resolve(input.packageRoot, "node_modules", "@playwright", "mcp", "cli.js");
  const browserExecutable = input.browserExecutablePath === undefined
    ? findBrowserExecutable()
    : input.browserExecutablePath && isBrowserExecutable(input.browserExecutablePath)
      ? input.browserExecutablePath
      : undefined;
  const mediaConfigured = input.mediaConfigured ?? Boolean(
    String(process.env.NEMOS_MEDIA_API_BASE || "").trim() &&
    String(process.env.NEMOS_MEDIA_API_KEY || process.env.OPENAI_API_KEY || "").trim(),
  );
  const manifests = [
    browserManifest(playwrightCli, browserExecutable),
    safeAnalysisManifest(),
    productivityManifest(),
    mediaManifest(),
  ];
  return manifests.map((manifest) => {
    const installedManifest = installedManifests.get(manifest.id);
    const browserCliReady = existsSync(playwrightCli);
    const installedBrowserExecutable = installedManifest?.id === "browser.playwright"
      ? browserExecutableForManifest(installedManifest)
      : undefined;
    const effectiveBrowserExecutable = installedManifest?.id === "browser.playwright"
      ? installedBrowserExecutable
      : browserExecutable;
    const dependencyReady = manifest.id !== "browser.playwright" || (browserCliReady && Boolean(effectiveBrowserExecutable));
    const dependencySummary = manifest.id === "browser.playwright"
      ? "需要随应用安装的 Playwright MCP，以及本机已有的 Chrome、Edge 或 Chromium；不会自动下载浏览器。"
      : manifest.id === "media.generate"
        ? "需要用户自己的 OpenAI 兼容媒体 API 地址和密钥；实际使用可能产生服务费用。"
        : manifest.id === "productivity.communication-files"
          ? "完全在本机解析用户明确提供的 EML／ICS 文件，不连接在线邮箱或日历账号。"
        : "完全在本机运行，不需要外部服务或账号。";
    const runtimeState = manifest.id === "browser.playwright"
      ? dependencyReady ? "dependencies-ready" : "missing-dependency"
      : manifest.id === "media.generate"
        ? mediaConfigured ? "configured-unverified" : "needs-configuration"
        : "dependencies-ready";
    const runtimeSummary = manifest.id === "browser.playwright"
      ? dependencyReady
        ? `依赖已就绪：已找到本机 ${browserDisplayName(effectiveBrowserExecutable!)}；尚未自动执行浏览器验证。`
        : !browserCliReady
          ? "缺少随应用安装的 Playwright MCP。"
          : installedManifest
            ? "已安装配置绑定的浏览器当前不存在；不会自动改写已有配置，需要重新安装或更新后再验证。"
            : "缺少可运行的 Chrome、Edge 或 Chromium；请先自行安装浏览器。"
      : manifest.id === "media.generate"
        ? mediaConfigured
          ? "媒体服务地址和密钥已配置，但尚未验证兼容性、权限或余额。"
          : "需要先配置媒体服务地址和密钥；安装本身不会完成服务配置。"
        : "本地依赖已就绪；安装后仍以实际任务结果为准。";
    return {
      id: manifest.id as BundledCapabilityPluginId,
      name: manifest.name,
      description: manifest.description,
      installed: installed.has(manifest.id),
      installable: dependencyReady,
      runtimeState,
      runtimeSummary,
      dependencySummary,
      reason: dependencyReady
        ? undefined
        : browserCliReady
          ? "缺少本机浏览器可执行文件"
          : "缺少官方 @playwright/mcp 依赖",
      manifest,
    };
  });
}

function findBrowserExecutable(): string | undefined {
  const candidates = process.platform === "win32"
    ? [
        process.env.LOCALAPPDATA && resolve(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
        process.env.PROGRAMFILES && resolve(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
        process.env["PROGRAMFILES(X86)"] && resolve(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
        process.env.PROGRAMFILES && resolve(process.env.PROGRAMFILES, "Microsoft", "Edge", "Application", "msedge.exe"),
        process.env["PROGRAMFILES(X86)"] && resolve(process.env["PROGRAMFILES(X86)"], "Microsoft", "Edge", "Application", "msedge.exe"),
      ]
    : process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/microsoft-edge", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
}

function findDefaultChromeExecutable(): string | undefined {
  const candidates = process.platform === "win32"
    ? [
        process.env.LOCALAPPDATA && resolve(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
        process.env.PROGRAMFILES && resolve(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
        process.env["PROGRAMFILES(X86)"] && resolve(process.env["PROGRAMFILES(X86)"], "Google", "Chrome", "Application", "chrome.exe"),
      ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
      : ["/usr/bin/google-chrome"];
  return candidates.find((candidate): candidate is string => Boolean(candidate && existsSync(candidate)));
}

function browserExecutableForManifest(manifest: AgentExtensionManifest): string | undefined {
  const args = manifest.runtime?.args ?? [];
  const explicitIndex = args.indexOf("--executable-path");
  if (explicitIndex >= 0) {
    const explicit = args[explicitIndex + 1];
    return explicit && isBrowserExecutable(explicit) ? explicit : undefined;
  }
  return findDefaultChromeExecutable();
}

function isBrowserExecutable(path: string): boolean {
  return /^(?:chrome|msedge|chromium)(?:\.exe)?$/i.test(basename(path)) && existsSync(path);
}

function browserDisplayName(path: string): string {
  const file = basename(path).toLowerCase();
  return file.includes("edge") ? "Edge" : file.includes("chromium") ? "Chromium" : "Chrome";
}

export function createBundledCapabilityProvider(
  manifest: AgentExtensionManifest,
  dataDir: string,
  options: { generateImage?: VerifiedImageGenerator } = {},
): AgentExtensionProvider | undefined {
  if (manifest.id === "analysis.safe-table") return staticProvider(manifest, safeAnalysisTools());
  if (manifest.id === "productivity.communication-files") return staticProvider(manifest, productivityTools());
  if (manifest.id === "media.generate") return staticProvider(manifest, mediaTools(dataDir, options.generateImage));
  return undefined;
}

function browserManifest(playwrightCli: string, browserExecutable?: string): AgentExtensionManifest {
  return {
    schemaVersion: 1,
    id: "browser.playwright",
    name: "浏览器操作",
    version: "1.0.0",
    description: "使用微软 Playwright MCP 在隔离浏览器中打开网页、点击、填写、截图和下载；不会接管现有登录会话。",
    kind: "mcp",
    source: { type: "builtin", location: "https://github.com/microsoft/playwright-mcp" },
    runtime: {
      type: "mcp",
      entry: process.execPath,
      args: [
        playwrightCli,
        "--browser", "chrome",
        ...(browserExecutable ? ["--executable-path", browserExecutable] : []),
        "--isolated", "--headless", "--caps", "pdf",
      ],
      requestTimeoutMs: 120_000,
      sessionIdleMs: 300_000,
      maxSessions: 2,
      maxBufferSize: 8_000_000,
    },
    permissions: ["network", "process", "filesystem-read", "filesystem-write"],
    activation: ["打开网页", "点击网页", "填写表单", "浏览器操作", "网页截图", "下载网页"],
    tools: [
      { name: "browser_navigate", description: "在隔离浏览器中打开指定网页。", effect: "read", tags: ["browser", "playwright"] },
      { name: "browser_snapshot", description: "读取当前网页的结构化内容。", effect: "read", tags: ["browser", "playwright"] },
      { name: "browser_click", description: "点击当前网页中的控件。", effect: "write", tags: ["browser", "playwright"] },
      { name: "browser_type", description: "向当前网页输入内容。", effect: "write", tags: ["browser", "playwright"] },
      { name: "browser_take_screenshot", description: "保存当前网页截图。", effect: "write", tags: ["browser", "playwright"] },
    ],
  };
}

function safeAnalysisManifest(): AgentExtensionManifest {
  return {
    schemaVersion: 1,
    id: "analysis.safe-table",
    name: "安全数据分析",
    version: "1.0.0",
    description: "在应用进程内只读分析 CSV 或 JSON 表格，输出字段、缺失值、数值统计和分类分布；不执行用户代码。",
    kind: "agent-app",
    source: { type: "builtin", location: "builtin:analysis.safe-table" },
    runtime: { type: "module", entry: "builtin:analysis.safe-table", requestTimeoutMs: 15_000 },
    permissions: [],
    activation: ["分析CSV", "分析表格", "数据分布", "缺失值", "统计数据", "JSON数据"],
    tools: [{ name: "analyze_table", description: "安全分析 CSV 或 JSON 表格文本。", effect: "read", tags: ["data", "csv", "json"] }],
  };
}

function productivityManifest(): AgentExtensionManifest {
  return {
    schemaVersion: 1,
    id: "productivity.communication-files",
    name: "邮件／日历文件解析",
    version: "1.0.0",
    description: "只解析用户明确提供的 EML 邮件文件与 ICS 日历文件，提取发件人、主题、时间、参与者和日程冲突；不连接或修改在线账号。",
    kind: "connector",
    source: { type: "builtin", location: "builtin:productivity.communication-files" },
    runtime: { type: "module", entry: "builtin:productivity.communication-files", requestTimeoutMs: 15_000 },
    permissions: [],
    activation: ["EML", "ICS", "整理邮件", "日历文件", "日程冲突", "会议邀请"],
    tools: [
      { name: "parse_eml_file", description: "解析 EML 邮件文件文本。", effect: "read", tags: ["eml", "message-file"] },
      { name: "parse_ics_file", description: "解析 ICS 日历文件并检查重叠日程。", effect: "read", tags: ["ics", "schedule-file"] },
    ],
  };
}

function mediaManifest(): AgentExtensionManifest {
  return {
    schemaVersion: 1,
    id: "media.generate",
    name: "图像与视频生成",
    version: "1.0.0",
    description: "生成图像时优先使用设置里验证过的生图型号；视频任务以及没有可用生图型号时，使用本机环境变量配置的 OpenAI 兼容媒体端点。",
    kind: "connector",
    source: { type: "builtin", location: "builtin:media.generate" },
    runtime: { type: "module", entry: "builtin:media.generate", requestTimeoutMs: 300_000 },
    permissions: ["network", "filesystem-write"],
    models: ["gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini", "sora-2", "sora-2-pro"],
    activation: ["生成图片", "生成图像", "生成视频", "视频任务", "下载视频"],
    tools: [
      { name: "generate_image", description: "生成图像并保存到本机产物目录。", effect: "write", tags: ["image", "generate"] },
      { name: "create_video", description: "创建视频生成任务并返回任务编号。", effect: "write", tags: ["video", "generate"] },
      { name: "check_video", description: "查询视频生成任务状态。", effect: "read", tags: ["video", "status"] },
      { name: "download_video", description: "下载已完成的视频到本机产物目录。", effect: "write", tags: ["video", "download"] },
    ],
  };
}

function staticProvider(manifest: AgentExtensionManifest, tools: Record<string, AgentTool>): AgentExtensionProvider {
  const descriptors = manifest.tools.map((tool): AgentExtensionToolDescriptor => ({ ...tool, extensionId: manifest.id }));
  return {
    discover: async (query) => {
      const normalized = query.toLowerCase();
      return descriptors.filter((tool) => !normalized || manifest.activation.some((cue) => normalized.includes(cue.toLowerCase())) || tool.tags?.some((tag) => normalized.includes(tag.toLowerCase())));
    },
    loadTool: async (name) => {
      const tool = tools[name];
      if (!tool) throw new Error(`扩展 ${manifest.name} 没有工具 ${name}`);
      return tool;
    },
  };
}

function safeAnalysisTools(): Record<string, AgentTool> {
  return {
    analyze_table: tool("analyze_table", "安全分析 CSV 或 JSON 表格文本。", "read", {
      type: "object",
      properties: { content: { type: "string" }, format: { type: "string", enum: ["auto", "csv", "json"] } },
      required: ["content"],
      additionalProperties: false,
    }, async (input) => ({ content: analyzeTable(String(input.content || ""), String(input.format || "auto")) })),
  };
}

function analyzeTable(content: string, format: string): string {
  if (!content.trim()) throw new Error("没有可分析的数据。");
  if (content.length > 2_000_000) throw new Error("单次分析最多接收 200 万个字符，请先缩小数据范围。");
  const rows = (format === "json" || (format === "auto" && /^[\s\r\n]*[\[{]/.test(content)))
    ? jsonRows(content)
    : csvRows(content);
  if (!rows.length) throw new Error("没有识别到数据行。");
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].slice(0, 200);
  const lines = [`共 ${rows.length} 行，${columns.length} 列。`];
  for (const column of columns) {
    const values = rows.map((row) => row[column]).filter((value) => value !== undefined && value !== null && String(value).trim() !== "");
    const missing = rows.length - values.length;
    const numbers = values.map(Number).filter(Number.isFinite);
    if (numbers.length === values.length && values.length) {
      const sum = numbers.reduce((total, value) => total + value, 0);
      lines.push(`- ${column}：数值；缺失 ${missing}；最小 ${Math.min(...numbers)}；最大 ${Math.max(...numbers)}；平均 ${(sum / numbers.length).toFixed(2)}`);
    } else {
      const counts = new Map<string, number>();
      for (const value of values) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
      const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([value, count]) => `${value}(${count})`).join("、");
      lines.push(`- ${column}：文本/分类；缺失 ${missing}；不同值 ${counts.size}${top ? `；常见值 ${top}` : ""}`);
    }
  }
  return lines.join("\n");
}

function jsonRows(content: string): Array<Record<string, unknown>> {
  const value = JSON.parse(content) as unknown;
  const items = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  return items.filter((item): item is Record<string, unknown> => !!item && typeof item === "object" && !Array.isArray(item));
}

function csvRows(content: string): Array<Record<string, unknown>> {
  const records = parseCsv(content);
  const headers = records.shift()?.map((item, index) => item.trim() || `列${index + 1}`) ?? [];
  return records.filter((row) => row.some((item) => item.trim())).map((row) => Object.fromEntries(headers.map((header, index) => [header, row[index] ?? ""])));
}

function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < content.length; index++) {
    const char = content[index];
    if (char === '"' && quoted && content[index + 1] === '"') { cell += '"'; index++; continue; }
    if (char === '"') { quoted = !quoted; continue; }
    if (char === "," && !quoted) { row.push(cell); cell = ""; continue; }
    if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && content[index + 1] === "\n") index++;
      row.push(cell); rows.push(row); row = []; cell = ""; continue;
    }
    cell += char;
  }
  row.push(cell);
  if (row.length > 1 || row[0]) rows.push(row);
  return rows;
}

function productivityTools(): Record<string, AgentTool> {
  return {
    parse_eml_file: tool("parse_eml_file", "解析 EML 邮件文件文本。", "read", textSchema(), async (input) => ({ content: parseEmail(String(input.content || "")) })),
    parse_ics_file: tool("parse_ics_file", "解析 ICS 日历文件并检查重叠日程。", "read", textSchema(), async (input) => ({ content: parseCalendar(String(input.content || "")) })),
  };
}

function textSchema() {
  return { type: "object", properties: { content: { type: "string" } }, required: ["content"], additionalProperties: false };
}

function parseEmail(content: string): string {
  if (content.length > 2_000_000) throw new Error("邮件内容过大。");
  const split = content.split(/\r?\n\r?\n/);
  const headers = unfoldLines(split.shift() ?? "").reduce<Record<string, string>>((result, line) => {
    const match = /^([^:]+):\s*(.*)$/.exec(line);
    if (match) result[match[1].toLowerCase()] = match[2];
    return result;
  }, {});
  const body = split.join("\n\n").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return [
    `主题：${headers.subject || "（无主题）"}`,
    `发件人：${headers.from || "未知"}`,
    `收件人：${headers.to || "未知"}`,
    `时间：${headers.date || "未知"}`,
    headers.cc ? `抄送：${headers.cc}` : "",
    `正文摘要：${body.slice(0, 4_000) || "（无可读正文）"}`,
  ].filter(Boolean).join("\n");
}

function parseCalendar(content: string): string {
  if (content.length > 2_000_000) throw new Error("日历内容过大。");
  const text = unfoldLines(content).join("\n");
  const events = [...text.matchAll(/BEGIN:VEVENT\n([\s\S]*?)\nEND:VEVENT/g)].map((match) => {
    const fields = Object.fromEntries(match[1].split("\n").map((line) => {
      const divider = line.indexOf(":");
      return divider > 0 ? [line.slice(0, divider).split(";")[0], line.slice(divider + 1)] : [line, ""];
    }));
    return { title: fields.SUMMARY || "未命名日程", start: fields.DTSTART || "", end: fields.DTEND || "", location: fields.LOCATION || "", attendees: match[1].split("\n").filter((line) => line.startsWith("ATTENDEE")).length };
  });
  const conflicts: string[] = [];
  const sorted = [...events].sort((a, b) => a.start.localeCompare(b.start));
  for (let index = 1; index < sorted.length; index++) if (sorted[index - 1].end && sorted[index].start < sorted[index - 1].end) conflicts.push(`${sorted[index - 1].title} ↔ ${sorted[index].title}`);
  return [
    `共 ${events.length} 个日程。`,
    ...events.slice(0, 100).map((event) => `- ${event.title}｜${event.start || "时间未知"}—${event.end || "结束未知"}${event.location ? `｜${event.location}` : ""}${event.attendees ? `｜${event.attendees} 位参与者` : ""}`),
    conflicts.length ? `\n发现可能冲突：${conflicts.join("；")}` : "\n未发现明确的时间重叠。",
  ].join("\n");
}

function unfoldLines(content: string): string[] {
  return content.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
}

function mediaTools(dataDir: string, verified?: VerifiedImageGenerator): Record<string, AgentTool> {
  return {
    generate_image: tool("generate_image", "生成图像并保存到本机。", "write", {
      type: "object",
      properties: { prompt: { type: "string" }, size: { type: "string" }, quality: { type: "string" }, model: { type: "string" } },
      required: ["prompt"], additionalProperties: false,
    }, async (input, signal) => generateImage(input, dataDir, signal, verified)),
    create_video: tool("create_video", "创建视频生成任务。", "write", {
      type: "object",
      properties: { prompt: { type: "string" }, size: { type: "string" }, seconds: { type: "string" }, model: { type: "string" } },
      required: ["prompt"], additionalProperties: false,
    }, async (input, signal) => createVideo(input, signal)),
    check_video: tool("check_video", "查询视频任务，完成后下载到本机。", "read", {
      type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
    }, async (input, signal) => checkVideo(input, signal)),
    download_video: tool("download_video", "下载已完成的视频到本机。", "write", {
      type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false,
    }, async (input, signal) => downloadVideo(input, dataDir, signal)),
  };
}

function mediaConfig() {
  const baseUrl = String(process.env.NEMOS_MEDIA_API_BASE || "https://api.openai.com/v1").replace(/\/$/, "");
  const apiKey = String(process.env.NEMOS_MEDIA_API_KEY || process.env.OPENAI_API_KEY || "").trim();
  if (!apiKey) throw new Error("尚未配置媒体生成密钥。请设置 NEMOS_MEDIA_API_KEY，或使用 OPENAI_API_KEY。");
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?/i.test(baseUrl)) throw new Error("媒体服务地址必须使用 HTTPS，或指向本机服务。");
  return { baseUrl, apiKey };
}

async function generateImage(input: Record<string, unknown>, dataDir: string, signal: AbortSignal, verified?: VerifiedImageGenerator) {
  // 先用设置里验证过的生图型号；只有它不可用、而用户另配了环境变量时，才走环境变量那条路。
  let verifiedError: unknown;
  if (verified) {
    try {
      const image = await verified(String(input.prompt || ""), { size: typeof input.size === "string" ? input.size : undefined, quality: typeof input.quality === "string" ? input.quality : undefined });
      return saveGeneratedImage(dataDir, image.data);
    } catch (error) {
      if (!String(process.env.NEMOS_MEDIA_API_KEY || process.env.OPENAI_API_KEY || "").trim()) throw error;
      verifiedError = error;
    }
  }
  const config = mediaConfig();
  const model = String(input.model || process.env.NEMOS_IMAGE_MODEL || "gpt-image-2");
  const response = await withMediaBudget("image", 1, () => fetch(`${config.baseUrl}/images/generations`, {
    method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.apiKey}` },
    // GPT 图片型号总是返回 base64，不接受 response_format（传了会 HTTP 400）。
    body: JSON.stringify({ model, prompt: String(input.prompt || ""), size: String(input.size || "1024x1024"), quality: String(input.quality || "auto"), ...(/^gpt-image/i.test(model) ? {} : { response_format: "b64_json" }) }),
  }));
  const body = await response.json() as { data?: Array<{ b64_json?: string; url?: string }>; error?: { message?: string } };
  if (!response.ok) {
    const reason = body.error?.message || `图像服务返回 ${response.status}`;
    throw new Error(verifiedError ? `设置里的生图型号不可用（${verifiedError instanceof Error ? verifiedError.message : String(verifiedError)}）；环境变量配置的服务也失败：${reason}` : reason);
  }
  const item = body.data?.[0];
  if (!item?.b64_json && !item?.url) throw new Error("图像服务没有返回可保存的结果。");
  if (item.b64_json) return saveGeneratedImage(dataDir, Buffer.from(item.b64_json, "base64"));
  const download = await fetch(item.url!, { signal });
  if (!download.ok) throw new Error(`图像下载失败：${download.status}`);
  return saveGeneratedImage(dataDir, Buffer.from(await download.arrayBuffer()));
}

function saveGeneratedImage(dataDir: string, data: Buffer) {
  const directory = resolve(dataDir, "generated-media");
  mkdirSync(directory, { recursive: true });
  const file = resolve(directory, `image-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
  writeFileSync(file, data);
  return { content: `图像已生成并保存：${file}`, data: { file } };
}

async function createVideo(input: Record<string, unknown>, signal: AbortSignal) {
  const config = mediaConfig();
  const form = new FormData();
  form.set("model", String(input.model || process.env.NEMOS_VIDEO_MODEL || "sora-2"));
  form.set("prompt", String(input.prompt || ""));
  form.set("seconds", String(input.seconds || "4"));
  form.set("size", String(input.size || "1280x720"));
  const seconds = Number(form.get("seconds")) || 4;
  const response = await withMediaBudget("video", seconds, () => fetch(`${config.baseUrl}/videos`, { method: "POST", signal, headers: { Authorization: `Bearer ${config.apiKey}` }, body: form }));
  const body = await response.json() as { id?: string; status?: string; error?: { message?: string } };
  if (!response.ok || !body.id) throw new Error(body.error?.message || `视频服务返回 ${response.status}`);
  return { content: `视频任务已创建：${body.id}（${body.status || "queued"}）。稍后用“查询视频任务”继续。`, data: body };
}

async function checkVideo(input: Record<string, unknown>, signal: AbortSignal) {
  const config = mediaConfig();
  const id = String(input.id || "").trim();
  if (!/^[A-Za-z0-9_-]{3,200}$/.test(id)) throw new Error("视频任务编号无效。");
  const response = await fetch(`${config.baseUrl}/videos/${encodeURIComponent(id)}`, { signal, headers: { Authorization: `Bearer ${config.apiKey}` } });
  const body = await response.json() as { id?: string; status?: string; progress?: number; error?: { message?: string } };
  if (!response.ok) throw new Error(body.error?.message || `视频服务返回 ${response.status}`);
  return { content: `视频任务 ${id}：${body.status || "unknown"}${Number.isFinite(body.progress) ? `，进度 ${body.progress}%` : ""}`, data: body };
}

async function downloadVideo(input: Record<string, unknown>, dataDir: string, signal: AbortSignal) {
  const config = mediaConfig();
  const id = String(input.id || "").trim();
  if (!/^[A-Za-z0-9_-]{3,200}$/.test(id)) throw new Error("视频任务编号无效。");
  const download = await fetch(`${config.baseUrl}/videos/${encodeURIComponent(id)}/content`, { signal, headers: { Authorization: `Bearer ${config.apiKey}` } });
  if (!download.ok) throw new Error(`视频下载失败：${download.status}`);
  const directory = resolve(dataDir, "generated-media");
  mkdirSync(directory, { recursive: true });
  const file = resolve(directory, `video-${id}.mp4`);
  writeFileSync(file, Buffer.from(await download.arrayBuffer()));
  return { content: `视频已完成并保存：${file}`, data: { id, file } };
}

function tool(
  name: string,
  description: string,
  effect: "read" | "write",
  inputSchema: Record<string, unknown>,
  execute: (input: Record<string, unknown>, signal: AbortSignal) => Promise<{ content: string; data?: unknown }>,
): AgentTool {
  return {
    definition: { name, description, inputSchema, effect, timeoutMs: effect === "write" ? 300_000 : 30_000 },
    execute: async (input, context) => execute(input, context.signal),
  };
}
