// examples/companion/llm.ts — 真实 / 离线 LLM 解析（按环境变量自动选择）
//
// 有 ZHIPU_API_KEY → 用智谱主模型做抽取/复杂任务，embedding-3 做向量检索；日常对话模型由服务端路由。
// 无 key → 离线兜底：本地启发式抽取 + 回声脑（零依赖，仍能演示拓扑）。
//
// 注意：API key 只从环境变量读，绝不硬编码 / 落盘 / 提交。
//   PowerShell:  $env:ZHIPU_API_KEY="..."; npx tsx examples/companion/chat-cli.ts
//   bash:        ZHIPU_API_KEY=... npx tsx examples/companion/chat-cli.ts

import { randomUUID } from "node:crypto";
import { MediaBudgetStore } from "./media-budget-store.js";
import { fetch as undiciFetch } from "undici";
import { modelResourceKey, modelScheduler } from "./model-scheduler.js";
import { AGENT_BUDGET, resolveAgentBudget, type AgentBudget } from "./runtime-limits.js";
import { parseUnifiedTaskContext } from "./unified-task-context.js";
import { LLM_CALL_PURPOSES, type FileLlmCallLedger, type LlmCallPurpose } from "./llm-call-ledger.js";

import {
  AgentRuntime,
  AgentTurnDispositionError,
  type AgentMessage,
  type AgentModel,
  type AgentRunCheckpoint,
  type AgentRunObserver,
  type AgentRunResult,
  type AgentStoredRun,
  type AgentTool,
  type AgentToolAuthorizationInput,
  type AgentToolAuthorizationResult,
  type EmbeddingConfig,
  type LLMConfig,
} from "../../src/index.js";
import type { ChatAgentContext, ChatFn, ChatStreamFn } from "./engine.js";
import type { CapabilityStreamCb } from "./capabilities.js";
import { makeOpenAIResponsesAgentModel } from "./openai-responses.js";
import { makeAnthropicMessagesAgentModel } from "./anthropic-messages.js";
import { effectiveReasoningEffort, resolveReasoningEffort, type ReasoningEffort } from "./model-reasoning.js";
import { MODEL_CALL_POLICY, reserveModelOutputTokens, reservePersistentModelOutputTokens } from "./model-call-policy.js";
import type { ModelBudgetStore } from "./model-budget-store.js";

let persistentBudgetStore: ModelBudgetStore | undefined;
export function configurePersistentModelBudgetStore(store: ModelBudgetStore): void { persistentBudgetStore = store; }
let mediaBudgetStore: MediaBudgetStore | undefined;
export function configureLlmMediaBudgetStore(store: MediaBudgetStore): void { mediaBudgetStore = store; }
async function withLlmMediaBudget<T>(modality: "asr" | "tts", amount: number, run: () => Promise<T>): Promise<T> {
  if (!mediaBudgetStore) throw new Error("媒体预算服务未就绪，已阻止有偿媒体请求。");
  const key = { provider: "zhipu", modality, taskId: "service-lifetime-v1", owner: "companion-media" };
  const attemptId = randomUUID();
  mediaBudgetStore.reserve(key, attemptId, amount, modality === "asr" ? { unit: "requests", amount: 100, policyVersion: "media-v1" } : undefined);
  mediaBudgetStore.start(key, attemptId);
  try { const result = await run(); mediaBudgetStore.finish(key, attemptId); return result; }
  catch (error) { try { mediaBudgetStore.markAmbiguous(key, attemptId); } catch { /* preserve request error */ } throw error; }
}
import {
  CompanionModelHttpError,
  companionModelCapabilities,
  safeProviderRequestId,
  safeZhipuProviderErrorCode,
  companionModelProviderPreset,
  defaultCompanionModelConnection,
  isModelCheckEligible,
  modelConnectionEndpoint,
  normalizeCompanionModelConnection,
  modelTransport,
  type CompanionModelConnection,
} from "./model-connection.js";

const ZHIPU_CHAT_ENDPOINT = "https://open.bigmodel.cn/api/paas/v4/chat/completions";
const ZHIPU_SEARCH_ENDPOINT = "https://open.bigmodel.cn/api/paas/v4/web_search";
const ZHIPU_TTS_ENDPOINT = "https://open.bigmodel.cn/api/paas/v4/audio/speech";
const ZHIPU_ASR_ENDPOINT = "https://open.bigmodel.cn/api/paas/v4/audio/transcriptions";
const DEFAULT_ZHIPU_MODEL = "glm-5.2";
const VISION_MODEL = "glm-4.6v-flash"; // 免费图像理解模型（识图）

/** 文字转语音（角色专属音色）。 */
export type TtsFn = (text: string, voice: string) => Promise<Buffer>;
/** 语音转文字。 */
export type AsrFn = (audio: Buffer, filename: string, mime: string) => Promise<string>;
export type AgentToolProvider = (
  instruction: string,
  context?: ChatAgentContext,
) => readonly AgentTool[] | Promise<readonly AgentTool[]>;
export type AgentToolAuthorizer = (
  input: AgentToolAuthorizationInput,
) => Promise<AgentToolAuthorizationResult>;

/** 识图：给一段 base64/URL 图片 + 提问，返回文字理解。 */
export type VisionFn = (imageUrl: string, prompt: string) => Promise<string>;

export interface ResolvedLLM {
  /** SDK 抽取/反思用（需 JSON）。 */
  extraction: LLMConfig;
  /** 向量检索用（中文 FTS 弱，强烈建议开）。 */
  embedding: EmbeddingConfig;
  /** 人格"开口"用（free-form 自然语言；内部可自动联网搜索）。 */
  chat: ChatFn;
  /** 流式回复（助理用；无 key 时为 null）。 */
  chatStream: ChatStreamFn | null;
  /** 识图（无 key 时为 null）。 */
  vision: VisionFn | null;
  /** 文字转语音 / 语音转文字（无 key 时为 null）。 */
  tts: TtsFn | null;
  asr: AsrFn | null;
  /** 由产品层追加按当前请求动态选择的工具。 */
  configureAgentTools: (provider: AgentToolProvider) => void;
  /** 记录运行事件、检查点与终态，供服务重启后的恢复和审计使用。 */
  configureAgentObserver: (observer?: AgentRunObserver) => void;
  /** 高权限工具统一进入产品层的持久化审批。 */
  configureAgentAuthorizer: (authorizer?: AgentToolAuthorizer) => void;
  /** App-owned, metadata-only ledger for actual outbound text-model HTTP calls. */
  configureCallLedger: (ledger?: FileLlmCallLedger) => void;
  /** 从持久化检查点继续一次中断的 Agent 运行。 */
  resumeAgentRun: ((
    run: AgentStoredRun,
    checkpoint: AgentRunCheckpoint,
    cb?: CapabilityStreamCb,
  ) => Promise<string>) | null;
  label: string;
  live: boolean;
  /** 适配器每次调用实际读取检查结果的那个连接对象；服务端就地同步新检查时要改它，而不是改传入的副本。 */
  connection?: CompanionModelConnection;
}

export function resolveLLM(config?: CompanionModelConnection): ResolvedLLM {
  let agentToolProvider: AgentToolProvider = () => [];
  let agentObserver: AgentRunObserver | undefined;
  let agentAuthorizer: AgentToolAuthorizer | undefined;
  let callLedger: FileLlmCallLedger | undefined;
  const additionalTools: AgentToolProvider = (instruction, context) => agentToolProvider(instruction, context);
  const configureAgentTools = (provider: AgentToolProvider): void => {
    agentToolProvider = provider;
  };
  const configureAgentObserver = (observer?: AgentRunObserver): void => {
    agentObserver = observer;
  };
  const configureAgentAuthorizer = (authorizer?: AgentToolAuthorizer): void => {
    agentAuthorizer = authorizer;
  };
  const configureCallLedger = (ledger?: FileLlmCallLedger): void => {
    callLedger = ledger;
  };
  const connection = config ? normalizeCompanionModelConnection(config) : connectionFromEnvironment();
  if (connection) {
    const chatModel = connection.model;
    const extractModel = process.env.EXTRACT_MODEL || chatModel;
    const provider = companionModelProviderPreset(connection.provider);
    const isZhipu = connection.provider === "zhipu";
    const isOfficialOpenAI = connection.provider === "openai"
      && connection.baseUrl === "https://api.openai.com/v1";
    const tools = isZhipu ? [makeWebSearchTool(connection.apiKey)] : [];
    return {
      extraction: makeConnectionExtract(connection, extractModel, () => callLedger),
      embedding: isZhipu
        ? { provider: "zhipu", apiKey: connection.apiKey }
        : isOfficialOpenAI
          ? { provider: "openai", apiKey: connection.apiKey }
          : { provider: "none" },
      chat: makeConnectionChat(connection, chatModel, tools, additionalTools, () => agentObserver, () => agentAuthorizer, () => callLedger),
      chatStream: makeConnectionChatStream(connection, chatModel, tools, additionalTools, () => agentObserver, () => agentAuthorizer, () => callLedger),
      vision: isZhipu ? makeVision(connection.apiKey) : null,
      tts: isZhipu ? makeTts(connection.apiKey) : null,
      asr: isZhipu ? makeAsr(connection.apiKey) : null,
      configureAgentTools,
      configureAgentObserver,
      configureAgentAuthorizer,
      configureCallLedger,
      resumeAgentRun: makeConnectionAgentResume(
        connection,
        chatModel,
        tools,
        additionalTools,
        () => agentObserver,
        () => agentAuthorizer,
        () => callLedger,
      ),
      label: `${provider.name} · ${chatModel}`,
      live: true,
      connection,
    };
  }
  return {
    extraction: localExtractionLLM(),
    embedding: { provider: "none" },
    chat: echoChat,
    chatStream: null,
    vision: null,
    tts: null,
    asr: null,
    configureAgentTools,
    configureAgentObserver,
    configureAgentAuthorizer,
    configureCallLedger,
    resumeAgentRun: null,
    label: "离线模式（本地启发式抽取 + 基础回复）",
    live: false,
  };
}

function connectionFromEnvironment(): CompanionModelConnection | undefined {
  const apiKey = process.env.ZHIPU_API_KEY?.trim();
  if (!apiKey) return undefined;
  const connection = defaultCompanionModelConnection("zhipu", apiKey);
  connection.model = process.env.ZHIPU_MODEL || DEFAULT_ZHIPU_MODEL;
  return connection;
}

// —— 联网搜索工具（function calling；handler 调独立 Web Search API）——
export interface CompanionWebSearchItem {
  title: string;
  content: string;
  url: string;
  /** 搜索服务给的发布日期；没给就没有。 */
  publishedAt?: string;
}

export async function searchWeb(apiKey: string, rawQuery: string, signal?: AbortSignal): Promise<CompanionWebSearchItem[]> {
  const query = freshSearchQuery(rawQuery.trim());
  if (!query) return [];
  const resp = await fetch(ZHIPU_SEARCH_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ search_engine: "search_pro", search_query: query, count: 8 }),
    signal,
  });
  if (!resp.ok) throw new Error(`搜索失败 HTTP ${resp.status}`);
  const data = await resp.json() as { search_result?: Array<{ title?: string; content?: string; link?: string; publish_date?: string }> };
  return (data.search_result ?? []).slice(0, 8).map((item) => ({
    title: String(item.title || "").trim(),
    content: String(item.content || "").trim(),
    url: String(item.link || "").trim(),
    ...(item.publish_date ? { publishedAt: String(item.publish_date).trim() } : {}),
  }));
}

function makeWebSearchTool(apiKey: string): AgentTool {
  return {
    definition: {
      name: "web_search",
      description:
        "Search the web for time-sensitive or source-sensitive facts. Use it for transport, hotels, restaurants, bookings, prices, schedules, availability, news, markets, weather, locations, ratings, and official-source checks.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", description: "搜索关键词" } },
        required: ["query"],
      },
      effect: "read",
      timeoutMs: 30_000,
    },
    execute: async (args, context) => {
      const query = freshSearchQuery(String(args.query ?? "").trim());
      if (!query) return { content: "（空查询）", isError: true };
      let items: CompanionWebSearchItem[];
      try {
        items = await searchWeb(apiKey, query, context.signal);
      } catch (error) {
        return { content: `（${error instanceof Error ? error.message : String(error)}）`, isError: true };
      }
      if (items.length === 0) return { content: "（没搜到相关结果）" };
      return {
        content: [
          `Search checked at: ${new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}`,
          ...items.slice(0, 5).map((r, i) => `[${i + 1}] ${r.title}\n${r.content.slice(0, 300)}\n${r.url}`),
        ].join("\n\n"),
      };
    },
  };
}

function freshSearchQuery(query: string): string {
  if (!query) return "";
  const now = new Date();
  const yyyyMmDd = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now).replace(/\//g, "-");
  const year = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric" }).format(now);
  if (/\b20\d{2}\b/.test(query) || query.includes(yyyyMmDd)) return query;
  if (/(今天|今日|最新|当前|现在|24\s*小时|过去\s*24|本周|news|latest|today|current|now)/i.test(query)) {
    return `${query} ${yyyyMmDd} ${year}`;
  }
  return query;
}

// —— 抽取 LLM（包一层强制中文，避免 flash 偶尔输出英文事实）——
function makeConnectionExtract(connection: CompanionModelConnection, model: string, ledger: () => FileLlmCallLedger | undefined): LLMConfig {
  const ZH = "\n\n【语言要求】抽取出的所有文本字段（content / basis 等）必须用中文（与用户输入语言一致），绝不要译成英文。JSON 结构保持不变。";
  return {
    provider: "custom",
    name: `${connection.provider}-extract-zh(${model})`,
    chat: async (system: string, user: string): Promise<string> => {
      const agentModel = makeConnectionAgentModel({
        connection,
        model,
        maxTokens: 2200,
        temperature: 0,
        stream: false,
        ledger: ledger(),
        purpose: "memory_extract",
      });
      const response = await agentModel.complete({
        messages: [
          { role: "system", content: system + ZH + "\n只返回 JSON，不要附加解释或 Markdown 代码块。" },
          { role: "user", content: user },
        ],
        tools: [],
        signal: new AbortController().signal,
      });
      return response.text || "{}";
    },
  };
}

// —— 识图（glm-4v-flash 视觉模型）——
function makeVision(apiKey: string): VisionFn {
  return async (imageUrl: string, prompt: string): Promise<string> => {
    const resp = await fetch(ZHIPU_CHAT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: VISION_MODEL,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt || "请详细描述这张图片的内容。" },
              { type: "image_url", image_url: { url: imageUrl } },
            ],
          },
        ],
      }),
    });
    if (!resp.ok) {
      throw new Error(`[companion] zhipu vision HTTP ${resp.status}: ${(await resp.text()).slice(0, 240)}`);
    }
    const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content?.trim() || "（看不太清这张图）";
  };
}

// —— TTS（GLM-TTS，角色专属音色）——
function makeTts(apiKey: string): TtsFn {
  return async (text, voice) => {
    const resp = await withLlmMediaBudget("tts", text.slice(0, 1200).length, () => fetch(ZHIPU_TTS_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: "glm-tts",
        input: text.slice(0, 1200),
        voice: voice || "tongtong",
        response_format: "wav",
        speed: 1.0,
      }),
    }));
    if (!resp.ok) {
      throw new Error(`[companion] zhipu tts HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
    }
    return trimWavLead(Buffer.from(await resp.arrayBuffer()), 1800);
  };
}

// glm-tts 每段音频开头固定有一段 ~1850ms 的引导音（多个纯音脉冲 + 静音交替，逐字节恒定，与文本/音色无关），
// 真正说话在 ~1850ms 后才开始。裁掉开头 leadMs 去除这段"嘟嘟"前导（留余量不切到人声）。
function trimWavLead(wav: Buffer, leadMs: number): Buffer {
  try {
    if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF") return wav;
    const rate = wav.readUInt32LE(24), ch = wav.readUInt16LE(22), bits = wav.readUInt16LE(34);
    // 定位 data chunk
    let off = 12, dataOff = -1, dataSz = 0;
    while (off + 8 <= wav.length) {
      const id = wav.toString("ascii", off, off + 4), sz = wav.readUInt32LE(off + 4);
      if (id === "data") { dataOff = off + 8; dataSz = sz; break; }
      off += 8 + sz + (sz & 1);
    }
    if (dataOff < 0) return wav;
    const bytesPerSample = (bits / 8) * ch;
    let cut = Math.floor((rate * leadMs) / 1000) * bytesPerSample;
    if (cut <= 0 || cut >= dataSz) return wav;
    const pcm = wav.subarray(dataOff + cut, dataOff + dataSz);
    // 重建标准 44 字节头
    const out = Buffer.alloc(44 + pcm.length);
    out.write("RIFF", 0, "ascii"); out.writeUInt32LE(36 + pcm.length, 4); out.write("WAVE", 8, "ascii");
    out.write("fmt ", 12, "ascii"); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(ch, 22);
    out.writeUInt32LE(rate, 24); out.writeUInt32LE(rate * bytesPerSample, 28); out.writeUInt16LE(bytesPerSample, 32); out.writeUInt16LE(bits, 34);
    out.write("data", 36, "ascii"); out.writeUInt32LE(pcm.length, 40);
    pcm.copy(out, 44);
    return out;
  } catch { return wav; }
}

// —— ASR（GLM-ASR，语音转文字）——
function makeAsr(apiKey: string): AsrFn {
  return async (audio, filename, mime) => {
    const fd = new FormData();
    fd.append("model", "glm-asr-2512");
    fd.append("stream", "false");
    const fileBytes = new Uint8Array(audio.buffer.slice(audio.byteOffset, audio.byteOffset + audio.byteLength) as ArrayBuffer);
    fd.append("file", new Blob([fileBytes], { type: mime || "audio/webm" }), filename || "audio.webm");
    const resp = await withLlmMediaBudget("asr", 1, () => fetch(ZHIPU_ASR_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: fd,
    }));
    if (!resp.ok) {
      throw new Error(`[companion] zhipu asr HTTP ${resp.status}: ${(await resp.text()).slice(0, 160)}`);
    }
    const data = (await resp.json()) as { text?: string; result?: string; data?: { text?: string } };
    return (data.text ?? data.result ?? data.data?.text ?? "").trim();
  };
}

// —— 智谱 free-form 对话（人格回复；带 function-calling 工具循环；不设 response_format）——
// 联网=模型自动判断：只在确实需要实时/最新信息时才搜，日常闲聊直接答（首 token 才快）。
const TOOL_POLICY =
  "\n\n[Web search ability] You can call web_search, but only when the user needs current, exact, or source-sensitive information. " +
  "Use it for markets, prices, exchange rates, weather, news, sports, company/product status, flights, trains, hotels, restaurants, bookings, opening hours, routes, addresses, phones, ratings, menus, tickets, inventory, and official-source verification. " +
  "Do not invent exact prices, schedules, availability, or booking facts. If search results are weak, say what was checked and what still needs confirmation. " +
  "When the user explicitly asks to install, save, schedule, or change local state and a matching tool is available, call that tool now. Never claim the action succeeded before receiving a successful tool result. " +
  "Use multi-agent delegation only for 2-4 genuinely distinct expert perspectives or parallel verification tasks; keep simple work in the current agent, and let Clownfish synthesize the expert artifacts.";

// 工具按需挂载：弱模型不听"别搜"的话，所以日常/情绪聊天根本不把 web_search 给它。
// 只在用户这句话确实像在问实时硬事实时才挂工具。只看"对方："（用户）说的话，
// 不被角色自己上一条回复（可能恰好提了天气）带偏。
const WEB_CUES =
  /(weather|temperature|rain|typhoon|stock|index|fund|exchange rate|price|quote|ticket|fare|inventory|availability|room status|news|headline|score|match|IPO|market cap|funding|earnings|flight|train|schedule|hotel|restaurant|booking|reservation|opening hours|menu|queue|seat|attraction|ticketing|route|address|phone|rating|review|official|source|verify|today|tomorrow|latest|current|now|nearby|map|availability|\u5929\u6c14|\u6c14\u6e29|\u4e0b\u96e8|\u53f0\u98ce|\u964d\u6e29|\u66b4\u96e8|\u80a1\u4ef7|\u80a1\u7968|\u5927\u76d8|\u6307\u6570|\u57fa\u91d1|\u6da8\u8dcc|\u6c47\u7387|\u7f8e\u5143|\u65e5\u5143|\u6b27\u5143|\u82f1\u9551|\u6bd4\u7279\u5e01|\u6cb9\u4ef7|\u91d1\u4ef7|\u623f\u4ef7|\u591a\u5c11\u94b1|\u62a5\u4ef7|\u7968\u4ef7|\u4ef7\u683c|\u8d39\u7528|\u65b0\u95fb|\u5934\u6761|\u53d1\u751f\u4e86\u4ec0\u4e48|\u51fa\u4ec0\u4e48\u4e8b|\u6bd4\u5206|\u8d5b\u4e8b|\u6bd4\u8d5b|\u593a\u51a0|\u5229\u7387|\u878d\u8d44|\u5e02\u503c|\u4e0a\u5e02|\u8d22\u62a5|\u822a\u73ed|\u8f66\u6b21|\u73ed\u6b21|\u52a8\u8f66|\u9ad8\u94c1|\u706b\u8f66|\u5217\u8f66|\u673a\u7968|\u706b\u8f66\u7968|\u9152\u5e97|\u9910\u9986|\u996d\u5e97|\u9884\u8ba2|\u8ba2\u623f|\u623f\u6001|\u83dc\u5355|\u6392\u961f|\u6392\u53f7|\u8425\u4e1a\u65f6\u95f4|\u5730\u5740|\u7535\u8bdd|\u8bc4\u5206|\u8bc4\u4ef7|\u9644\u8fd1|\u8def\u7ebf|\u5730\u56fe|\u666f\u70b9|\u95e8\u7968|\u5b98\u65b9|\u6765\u6e90|\u6838\u5b9e|\u4eca\u5929|\u660e\u5929|\u6700\u65b0|\u73b0\u5728|\u8def\u51b5|\u9650\u53f7|\u4e0a\u6620|\u7968\u623f|\u6392\u540d|\u699c\u5355)/i;
const WEB_VERBS = /(搜一?下|查一?下|搜搜|帮我查|查查|联网|百度|谷歌|google)/i;
const EXPLICIT_TURN_PROTOCOL = "\n\n[Task turn protocol] When the task is ready to end, call finish_turn as the only tool call in that response. Use completed only with a user-visible answer in assistant text or an artifact reference returned by a tool. Use waiting_input with one concrete question, or blocked with one concrete blocker. A tool action receipt alone is not a final delivery.";
function mightNeedWeb(user: string): boolean {
  const lines = user.split("\n").filter((l) => /^对方/.test(l)).join("\n") || user;
  return WEB_CUES.test(lines) || WEB_VERBS.test(lines);
}

function makeConnectionChat(
  connection: CompanionModelConnection,
  defaultModel: string,
  tools: AgentTool[] = [],
  additionalTools: AgentToolProvider = () => [],
  observer: () => AgentRunObserver | undefined = () => undefined,
  authorizer: () => AgentToolAuthorizer | undefined = () => undefined,
  ledger: () => FileLlmCallLedger | undefined = () => undefined,
): ChatFn {
  return async (system, user, model, maxTokens, context): Promise<string> => {
    const now = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
    const extraTools = context?.toolMode === "off" ? [] : [...await additionalTools(context?.instruction ?? user, context)];
    const runtimeTools = context?.toolMode === "off" ? [] : uniqueAgentTools([...tools, ...extraTools]).filter((tool) => context?.toolMode !== "read-only" || readOnlyAgentTool(tool));
    const useTools = runtimeTools.length > 0 && (mightNeedWeb(user) || extraTools.length > 0);
    const explicitTermination = context?.mode === "task" && useTools;
    const sys = (useTools
      ? `${system}${TOOL_POLICY}\n（现在是 ${now}（北京时间），引用搜索结果时务必注意时效，过时的就说过时。）`
      : system) + (explicitTermination ? EXPLICIT_TURN_PROTOCOL : "");
    const requestedMaxTokens = maxTokens || 800;
    const limits = agentLimits(context, requestedMaxTokens);
    const selectedModel = model || defaultModel;
    const completionTokens = Math.min(requestedMaxTokens, limits.maxTokens);
    const runId = context?.runId ?? `companion-chat-${randomUUID()}`;
    const budgetIdentity = context?.budgetIdentity ?? randomUUID();
    const runtime = new AgentRuntime(
      makeConnectionAgentModel({
        connection,
        model: selectedModel,
        reasoningEffort: context?.reasoningEffort,
        onModelAdmission: context?.onModelAdmission,
        maxTokens: completionTokens,
        temperature: 0.85,
        stream: false,
        runId,
        budgetIdentity,
        budgetOwnerKey: context?.budgetOwnerKey ?? runId,
        purpose: context?.llmPurpose,
        ledger: ledger(),
      }),
      useTools ? runtimeTools : [],
      {
        maxRounds: limits.maxRounds,
        maxToolRounds: limits.maxToolRounds,
        maxTotalTokens: limits.maxTotalTokens,
        authorizeTool: authorizer(),
        terminationProtocol: explicitTermination ? "explicit" : "legacy",
      },
    );
    const result = await runtime.run({
      runId,
      sessionId: context?.sessionId ?? runId,
      systemPrompt: sys,
      prompt: user,
      signal: context?.signal,
      metadata: agentMetadata(context, {
        budgetIdentity,
        budgetOwnerKey: context?.budgetOwnerKey ?? runId,
        budgetPolicyVersion: "3",
        model: selectedModel,
        maxTokens: String(completionTokens),
        maxRounds: String(limits.maxRounds),
        maxToolRounds: String(limits.maxToolRounds),
        maxTotalTokens: String(limits.maxTotalTokens),
        maxOutputChars: String(limits.maxOutputChars),
        stream: "false",
        terminationProtocol: explicitTermination ? "explicit" : "legacy",
      }),
      observer: observer(),
    });
    return completedAgentOutput(result, limits.maxOutputChars);
  };
}

// —— 流式对话（助理用）：每回合走 stream:true；命中工具推「查询中/工作中」，最终回合逐字推文字 ——
function makeConnectionChatStream(
  connection: CompanionModelConnection,
  defaultModel: string,
  tools: AgentTool[] = [],
  additionalTools: AgentToolProvider = () => [],
  observer: () => AgentRunObserver | undefined = () => undefined,
  authorizer: () => AgentToolAuthorizer | undefined = () => undefined,
  ledger: () => FileLlmCallLedger | undefined = () => undefined,
): ChatStreamFn {
  return async (system, user, cb, model, maxTokens, context) => {
    const now = new Date().toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
    const extraTools = context?.toolMode === "off" ? [] : [...await additionalTools(context?.instruction ?? user, context)];
    const runtimeTools = context?.toolMode === "off" ? [] : uniqueAgentTools([...tools, ...extraTools]).filter((tool) => context?.toolMode !== "read-only" || readOnlyAgentTool(tool));
    const useTools = runtimeTools.length > 0 && (mightNeedWeb(user) || extraTools.length > 0);
    const explicitTermination = context?.mode === "task" && useTools;
    const sys = (useTools
      ? `${system}${TOOL_POLICY}\n（现在是 ${now}（北京时间），引用搜索结果注意时效。）`
      : system) + (explicitTermination ? EXPLICIT_TURN_PROTOCOL : "");
    const requestedMaxTokens = maxTokens || 1200;
    const limits = agentLimits(context, requestedMaxTokens);
    const selectedModel = model || defaultModel;
    const completionTokens = Math.min(requestedMaxTokens, limits.maxTokens);
    let emittedChars = 0;
    const runId = context?.runId ?? `companion-stream-${randomUUID()}`;
    const budgetIdentity = context?.budgetIdentity ?? randomUUID();
    const runtime = new AgentRuntime(
      makeConnectionAgentModel({
        connection,
        model: selectedModel,
        reasoningEffort: context?.reasoningEffort,
        onModelAdmission: context?.onModelAdmission,
        maxTokens: completionTokens,
        temperature: 0.6,
        stream: true,
        runId,
        budgetIdentity,
        budgetOwnerKey: context?.budgetOwnerKey ?? runId,
        purpose: context?.llmPurpose,
        ledger: ledger(),
      }),
      useTools ? runtimeTools : [],
      {
        maxRounds: limits.maxRounds,
        maxToolRounds: limits.maxToolRounds,
        maxTotalTokens: limits.maxTotalTokens,
        authorizeTool: authorizer(),
        terminationProtocol: explicitTermination ? "explicit" : "legacy",
      },
    );
    const result = await runtime.run({
      runId,
      sessionId: context?.sessionId ?? runId,
      systemPrompt: sys,
      prompt: user,
      signal: context?.signal,
      metadata: agentMetadata(context, {
        budgetIdentity,
        budgetOwnerKey: context?.budgetOwnerKey ?? runId,
        budgetPolicyVersion: "3",
        model: selectedModel,
        maxTokens: String(completionTokens),
        maxRounds: String(limits.maxRounds),
        maxToolRounds: String(limits.maxToolRounds),
        maxTotalTokens: String(limits.maxTotalTokens),
        maxOutputChars: String(limits.maxOutputChars),
        stream: "true",
        terminationProtocol: explicitTermination ? "explicit" : "legacy",
      }),
      observer: observer(),
      onTextDelta: (text) => {
        const remaining = limits.maxOutputChars - emittedChars;
        if (remaining <= 0) return;
        const bounded = text.slice(0, remaining);
        emittedChars += bounded.length;
        if (bounded) cb.onToken(bounded);
      },
      onEvent: (event) => {
        if (event.type === "tool_start") {
          cb.onStatus(event.call.name === "web_search" ? "查询中" : "工作中");
        } else if (event.type === "tool_end") {
          cb.onStatus("整理中");
        }
      },
    });
    return completedAgentOutput(result, limits.maxOutputChars, (text) => cb.onToken(text));
  };
}

function makeConnectionAgentResume(
  connection: CompanionModelConnection,
  defaultModel: string,
  tools: AgentTool[],
  additionalTools: AgentToolProvider,
  observer: () => AgentRunObserver | undefined,
  authorizer: () => AgentToolAuthorizer | undefined,
  ledger: () => FileLlmCallLedger | undefined,
): NonNullable<ResolvedLLM["resumeAgentRun"]> {
  return async (run, checkpoint, cb) => {
    if (persistentBudgetStore && (run.metadata?.budgetPolicyVersion !== "3" || !run.metadata?.budgetIdentity)) {
      throw new Error("旧 Agent 运行缺少持久预算绑定，请新建任务。");
    }
    const context = storedAgentContext(run);
    const extraTools = [...await additionalTools(context?.instruction ?? run.prompt, context)];
    const runtimeTools = context?.toolMode === "off"
      ? []
      : uniqueAgentTools([...tools, ...extraTools]).filter((tool) => context?.toolMode !== "read-only" || readOnlyAgentTool(tool));
    // Old checkpoints predate the protocol and must resume under their original
    // text-only contract. New runs persist this flag before their first model call.
    const explicitTermination = run.metadata?.terminationProtocol === "explicit" && runtimeTools.length > 0;
    const selectedModel = run.metadata?.model || defaultModel;
    const { maxTokens, maxRounds, maxToolRounds, maxTotalTokens, maxOutputChars } = storedAgentBudget(run);
    let emittedChars = 0;
    cb?.onStatus("恢复任务");

    const runtime = new AgentRuntime(
      makeConnectionAgentModel({
        connection,
        model: selectedModel,
        reasoningEffort: context?.reasoningEffort,
        onModelAdmission: context?.onModelAdmission,
        maxTokens,
        temperature: 0.6,
        stream: Boolean(cb),
        runId: run.runId,
        budgetIdentity: run.metadata?.budgetIdentity,
        budgetOwnerKey: run.metadata?.budgetOwnerKey ?? run.runId,
        purpose: context?.llmPurpose,
        ledger: ledger(),
      }),
      runtimeTools,
      {
        maxRounds,
        maxToolRounds,
        maxTotalTokens,
        authorizeTool: authorizer(),
        terminationProtocol: explicitTermination ? "explicit" : "legacy",
      },
    );
    const result = await runtime.run({
      runId: run.runId,
      sessionId: run.sessionId,
      systemPrompt: run.systemPrompt + (explicitTermination ? EXPLICIT_TURN_PROTOCOL : ""),
      prompt: run.prompt,
      metadata: run.metadata,
      observer: observer(),
      resume: checkpoint,
      onTextDelta: cb ? (value) => {
        const remaining = maxOutputChars - emittedChars;
        if (remaining <= 0) return;
        const bounded = value.slice(0, remaining);
        emittedChars += bounded.length;
        if (bounded) cb.onToken(bounded);
      } : undefined,
    });
    return completedAgentOutput(result, maxOutputChars, (text) => cb?.onToken(text));
  };
}

/**
 * 未完成回合给用户看的一句话。运行时内部的判定文案是英文（"The model ended the turn
 * without a user-visible answer or artifact"），不能原样出现在聊天气泡里。
 */
export function turnDispositionUserMessage(disposition: AgentRunResult["disposition"]): string {
  if (disposition.state === "waiting_input") return disposition.question.trim() || "模型需要你补充信息后才能继续。";
  if (disposition.state === "blocked") {
    const blocker = disposition.blocker.trim();
    if (!blocker || /ended the turn without a user-visible answer/i.test(blocker)) return "模型这次没有给出可见的回答或成果；请重试，或换个说法、调低思考强度后再试。";
    const stopped = /stopped before a verified completion \((\w+)\)/i.exec(blocker);
    if (stopped) {
      const reason = stopped[1];
      if (reason === "max_rounds") return "达到本次运行的轮次上限，模型还没交出可核验的成果；可缩小任务范围、减少检索步骤后重试。";
      if (reason === "token_budget_exhausted") return "本次运行的 Token 预算已用完，模型还没交出可核验的成果；可缩小任务范围后重试。";
      if (reason === "repeated_tool_call") return "模型反复发起同一个工具调用，运行已停止；可换个说法或关闭工具后重试。";
      return `运行在完成前停止（${reason}），没有可核验的成果；请检查运行日志后重试。`;
    }
    return blocker;
  }
  if (disposition.state === "cancelled") return "这次运行已取消。";
  return "";
}

/**
 * 把 Agent 运行结果折成面向用户的正文。
 *
 * `waiting_input` 常见形态是"正文已交付 + 反问一句是否还要调整"。这时正文必须保留，
 * 反问追加在末尾（`onTrailingText` 让流式通道把这段补发出去，因为正文已经逐字推过了）。
 * 只有模型什么都没写、只剩一个问题时，才作为未完成回合抛给调用方。
 */
export function completedAgentOutput(result: AgentRunResult, maxOutputChars: number, onTrailingText?: (text: string) => void): string {
  const body = result.output.slice(0, maxOutputChars).trim();
  if (result.disposition.state === "waiting_input") {
    const question = result.disposition.question.trim();
    if (!body || body === question) throw new AgentTurnDispositionError(result.disposition);
    if (!question || body.endsWith(question)) return body;
    const trailing = `\n\n${question}`;
    onTrailingText?.(trailing);
    return body + trailing;
  }
  if (result.disposition.state === "blocked" || result.disposition.state === "cancelled") {
    throw new AgentTurnDispositionError(result.disposition);
  }
  if (!body && result.disposition.evidence.length === 0) {
    throw new Error("模型这次没有给出可见的回答或成果；请重试。");
  }
  return body;
}

export function storedAgentContext(run: Pick<AgentStoredRun, "metadata" | "runId" | "sessionId" | "prompt">): ChatAgentContext | undefined {
  const metadata = run.metadata;
  const mode = metadata?.mode;
  if (
    !metadata?.userId ||
    !metadata.personaId ||
    !metadata.scope ||
    (mode !== "chat" && mode !== "task" && mode !== "group")
  ) {
    return undefined;
  }
  // Missing legacy metadata may use the original scope. Present-but-empty or
  // malformed metadata must fail closed instead of granting memory access.
  let memoryScopes: string[] = metadata.memoryScopes === undefined ? [metadata.scope] : [];
  try {
    const parsed = JSON.parse(metadata.memoryScopes || "[]");
    if (Array.isArray(parsed)) {
      const cleaned = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
      // Explicit [] means memory lookup was disabled. Do not re-open it on resume.
      if (metadata.memoryScopes !== undefined) memoryScopes = cleaned;
    }
  } catch {
    // 保持保守的默认范围，不从损坏的元数据恢复额外权限。
  }
  return {
    runId: run.runId,
    budgetIdentity: metadata.budgetIdentity,
    sessionId: run.sessionId,
    userId: metadata.userId,
    personaId: metadata.personaId,
    instruction: run.prompt,
    scope: metadata.scope,
    memoryScopes,
    mode,
    surface: isStoredAgentSurface(metadata.surface) ? metadata.surface : undefined,
    reasoningEffort: metadata.reasoningEffort as ReasoningEffort | undefined,
    toolMode: metadata.toolMode === "off" ? "off" : metadata.toolMode === "read-only" ? "read-only" : "auto",
    llmPurpose: isLlmCallPurpose(metadata.llmPurpose) ? metadata.llmPurpose : undefined,
    taskContext: parseUnifiedTaskContext(metadata.taskContext),
  };
}

function isStoredAgentSurface(value: string | undefined): value is NonNullable<ChatAgentContext["surface"]> {
  return value === "task"
    || value === "education"
    || value === "capability"
    || value === "office"
    || value === "automation";
}

function readOnlyAgentTool(tool: AgentTool): boolean {
  return /(^|_)(search|read|get|list|find|lookup|preview|inspect|status|query)(_|$)/i.test(tool.definition.name);
}

function uniqueAgentTools(tools: readonly AgentTool[]): AgentTool[] {
  const byName = new Map<string, AgentTool>();
  for (const tool of tools) byName.set(tool.definition.name, tool);
  return [...byName.values()];
}

function agentMetadata(
  context?: ChatAgentContext,
  runtime: Record<string, string> = {},
): Record<string, string> | undefined {
  if (!context && Object.keys(runtime).length === 0) return undefined;
  return {
    ...(context ? {
      userId: context.userId,
      personaId: context.personaId,
      scope: context.scope,
      mode: context.mode,
      ...(context.surface ? { surface: context.surface } : {}),
      memoryScopes: JSON.stringify(context.memoryScopes),
      toolMode: context.toolMode ?? "auto",
      ...(context.llmPurpose ? { llmPurpose: context.llmPurpose } : {}),
      ...(context.taskContext ? { taskContext: JSON.stringify(context.taskContext) } : {}),
      ...(context.reasoningEffort ? { reasoningEffort: context.reasoningEffort } : {}),
      ...(context.mode === "chat" ? { objective: runObjective(context.instruction) } : {}),
    } : {}),
    ...runtime,
  };
}

function isLlmCallPurpose(value: unknown): value is LlmCallPurpose {
  return (LLM_CALL_PURPOSES as readonly string[]).includes(String(value));
}

function runObjective(instruction: string): string {
  const visible = instruction
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("【") && !line.startsWith("#")) || "对话记录";
  return visible
    .replace(/^(?:对方|用户|User)\s*[:：]\s*/i, "")
    .replace(/\s+/g, " ")
    .slice(0, 60);
}

/** 新发起的对话：把本次请求的回复长度与显式覆盖折算成预算，边界见 runtime-limits.ts。 */
function agentLimits(context: ChatAgentContext | undefined, defaultMaxTokens: number): AgentBudget {
  return resolveAgentBudget(context?.runtimeLimits, defaultMaxTokens);
}

/**
 * 续跑的任务：预算来自当初落盘的元数据，但必须走同一个折算函数。
 * 元数据缺失或被改坏时回退到与新发起路径完全相同的默认值。
 */
function storedAgentBudget(run: AgentStoredRun): AgentBudget {
  return resolveAgentBudget({
    maxTokens: storedNumber(run, "maxTokens"),
    maxRounds: storedNumber(run, "maxRounds"),
    maxToolRounds: storedNumber(run, "maxToolRounds"),
    maxTotalTokens: storedNumber(run, "maxTotalTokens"),
    maxOutputChars: storedNumber(run, "maxOutputChars"),
  }, storedNumber(run, "maxTokens") ?? AGENT_BUDGET.maxTokens.fallback);
}

function storedNumber(run: AgentStoredRun, key: string): number | undefined {
  const parsed = Number(run.metadata?.[key]);
  return Number.isFinite(parsed) ? parsed : undefined;
}
interface ConnectionAgentModelOptions {
  onModelAdmission?: ChatAgentContext['onModelAdmission'];
  reasoningEffort?: ReasoningEffort;
  connection: CompanionModelConnection;
  model: string;
  maxTokens: number;
  temperature: number;
  stream: boolean;
  /** Existing application run id, never a synthesized task identity. */
  runId?: string;
  /** Opaque task incarnation. The run id is diagnostic and is not a budget key. */
  budgetIdentity?: string;
  /** Stable owner key bound before provider admission; team stages use the queue idempotency key. */
  budgetOwnerKey?: string;
  /** Isolated tests can supply a store without changing the server singleton. */
  budgetStore?: ModelBudgetStore;
  purpose?: LlmCallPurpose;
  ledger?: FileLlmCallLedger;
  /** Synthetic readiness requests omit optional sampling/limit parameters. */
  readinessProbe?: boolean;
}

interface ZhipuToolCall {
  id?: string;
  index?: number;
  function?: { name?: string; arguments?: string };
}

interface ZhipuChatResponse {
  choices?: Array<{
    finish_reason?: string;
    message?: { content?: string; tool_calls?: ZhipuToolCall[] };
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export function makeConnectionAgentModel(options: ConnectionAgentModelOptions): AgentModel {
  return makeConnectionAgentModelInternal(options, false);
}

/** Only model-readiness imports this explicit synthetic-probe factory. */
export function makeReadinessProbeAgentModel(options: ConnectionAgentModelOptions): AgentModel {
  return makeConnectionAgentModelInternal(options, true);
}

function makeConnectionAgentModelInternal(options: ConnectionAgentModelOptions, readinessProbe: boolean): AgentModel {
  resolveReasoningEffort(options.connection, options.model, options.reasoningEffort);
  const storedCheck = options.connection.modelChecks?.[options.model];
  const check = storedCheck?.connectionRevision === options.connection.connectionRevision ? storedCheck : undefined;
  // Legacy Anthropic checks used "buffered" before native SSE existed. They have
  // not verified streaming, so retain JSON fallback until the user rechecks.
  const effective = check?.streaming === "failed" || check?.streaming === "buffered" ? { ...options, stream: false } : options;
  const transport = modelTransport(options.connection, options.model);
  const adapter = transport === "anthropic-messages"
    ? makeAnthropicMessagesAgentModel(effective)
    : transport === "openai-responses"
      ? makeOpenAIResponsesAgentModel(effective)
      : makeOpenAICompatibleAgentModel({ ...effective, readinessProbe });
  const anonymousIdentity = Symbol("model-call-task");
  return { complete: async (request) => {
    if (check?.chat === "failed") throw new Error("当前模型连接检查未通过，请在设置中重新检查或选择其他模型。");
    // A resumed checkpoint is rebuilt through this same adapter. Its historical
    // model name never grants access after the current connection has changed.
    if (!readinessProbe && options.connection.connectionRevision && !isModelCheckEligible(options.connection, check, options.model, "chat")) {
      throw new Error("当前模型尚未通过此连接的文字回复检查，请在设置中明确检查后再使用。");
    }
    if (request.tools.length && !readinessProbe && options.connection.connectionRevision && !isModelCheckEligible(options.connection, check, options.model, "tools")) {
      throw new Error("当前模型的工具调用检查未通过。请选择已验证工具调用的模型，或关闭工具后仅进行文字对话。");
    }
    const purpose = options.purpose ?? purposeFromRunId(options.runId);
    const safeRetry = !readinessProbe && !options.stream && request.tools.length === 0;
    for (let attempt = 0; attempt <= (safeRetry ? MODEL_CALL_POLICY.maxAutomaticRetries : 0); attempt++) {
      const requested = Math.min(options.maxTokens, request.maxOutputTokens ?? options.maxTokens);
      const store = options.budgetStore ?? persistentBudgetStore;
      const persistentReservation = !readinessProbe && store && options.budgetIdentity && options.budgetOwnerKey
        ? reservePersistentModelOutputTokens(store, "companion", options.budgetOwnerKey, options.budgetIdentity, purpose, requested)
        : undefined;
      const reservation = readinessProbe ? undefined : persistentReservation
        ?? reserveModelOutputTokens(options.budgetIdentity ?? anonymousIdentity, purpose, requested);
      let emitted = false;
      try {
        return await modelScheduler.run(modelResourceKey(options.connection), request.signal, async () => {
          reservation?.start();
          // One ledger entry per admitted provider attempt, including a safe retry.
          const entry = safelyStartLedger(options.ledger, {
            runId: options.runId,
            taskId: taskIdFromRunId(options.runId),
            purpose,
            provider: options.connection.provider,
            model: options.model,
          });
          try {
            const boundedRequest = reservation
              ? { ...request, maxOutputTokens: reservation.tokens, onTextDelta: (text: string) => {
                if (text) emitted = true;
                request.onTextDelta?.(text);
              } }
              : request;
            const response = await adapter.complete(boundedRequest);
            if (!readinessProbe && !response.text.trim() && !response.toolCalls?.length) {
              throw new EmptyModelOutputError("模型没有返回正文；请重试或调整思考强度。");
            }
            safelyFinishLedger(entry, { status: "completed", usage: providerUsage(response.inputTokens, response.outputTokens) });
            persistentReservation?.finish(response.outputTokens);
            return response;
          } catch (error) {
            safelyFinishLedger(entry, { status: request.signal.aborted ? "cancelled" : "failed", error });
            persistentReservation?.markAmbiguous();
            throw error;
          }
        }, options.onModelAdmission);
      } catch (error) {
        reservation?.releaseIfUnstarted();
        if (safeRetry && attempt < MODEL_CALL_POLICY.maxAutomaticRetries && error instanceof EmptyModelOutputError && !emitted && !request.signal.aborted) continue;
        throw error;
      }
    }
    throw new Error("模型重试次数已用完。");
  } };
}

export class EmptyModelOutputError extends Error {}

function purposeFromRunId(runId: string | undefined): LlmCallPurpose {
  if (!runId) return "other";
  if (/^team\/[\w.-]+\/planner\//.test(runId)) return "team_plan";
  if (/^team\/[\w.-]+\/final\//.test(runId)) return "team_final";
  if (/^team\/[\w.-]+\/review:/.test(runId)) return "team_review";
  if (/^team\/[\w.-]+\/work:/.test(runId)) return "team_worker";
  return "task_turn";
}

function taskIdFromRunId(runId: string | undefined): string | undefined {
  const match = /^team\/([\w.-]+)\//.exec(runId ?? "");
  return match?.[1];
}

function providerUsage(inputTokens: unknown, outputTokens: unknown) {
  const input = finiteToken(inputTokens), output = finiteToken(outputTokens);
  return input === undefined && output === undefined
    ? { reported: false }
    : { reported: true, inputTokens: input, outputTokens: output, totalTokens: input !== undefined && output !== undefined ? input + output : undefined };
}
function finiteToken(value: unknown): number | undefined { return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined; }
function safelyStartLedger(ledger: FileLlmCallLedger | undefined, input: Parameters<FileLlmCallLedger["start"]>[0]) {
  try { return ledger?.start(input); } catch { return undefined; }
}
function safelyFinishLedger(entry: ReturnType<FileLlmCallLedger["start"]> | undefined, outcome: Parameters<ReturnType<FileLlmCallLedger["start"]>["finish"]>[0]): void {
  try { entry?.finish(outcome); } catch { /* Observability must not affect the model result. */ }
}

function makeOpenAICompatibleAgentModel(options: ConnectionAgentModelOptions): AgentModel {
  return {
    complete: async (request) => {
      const capabilities = companionModelCapabilities(options.connection, options.model);
      const minimalZhipuReadiness = options.readinessProbe && options.connection.provider === "zhipu";
      // 「自动」对开启 thinking 的型号取最低档：不设上限时 GLM 会把 max_tokens 全部花在推理上，
      // 正文一字未出就被截断，前端只看到"没有可见输出"。显式选择的强度原样透传；
      // 就绪探针按"不带任何可选参数"的契约发送，同样只透传显式强度。
      const reasoningEffort = options.readinessProbe
        ? options.reasoningEffort
        : effectiveReasoningEffort(options.connection, options.model, options.reasoningEffort);
      const body: Record<string, unknown> = {
        model: options.model,
        messages: request.messages.map(toZhipuMessage),
        ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
      };
      const outputTokens = Math.max(1, Math.min(options.maxTokens, request.maxOutputTokens ?? options.maxTokens));
      if (options.connection.provider === "openai" && !minimalZhipuReadiness) {
        body.max_completion_tokens = outputTokens;
      } else if (!minimalZhipuReadiness) {
        body.max_tokens = outputTokens;
        body.temperature = options.temperature;
      }
      if (capabilities.thinking !== "omit") body.thinking = { type: capabilities.thinking };
      if (request.tools.length > 0) body.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
      if (options.stream || minimalZhipuReadiness) body.stream = options.stream;

      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (options.connection.apiKey) headers.Authorization = `Bearer ${options.connection.apiKey}`;
      const requestInit = {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: request.signal,
      };
      const resp = options.connection.transportDispatcher
        ? await undiciFetch(modelConnectionEndpoint(options.connection), { ...requestInit, dispatcher: options.connection.transportDispatcher })
        : await fetch(modelConnectionEndpoint(options.connection), requestInit);
      if (!resp.ok) {
        const requestId = safeProviderRequestId(resp.headers);
        const providerCode = options.connection.provider === "zhipu"
          ? await safeZhipuProviderErrorCode(resp)
          : undefined;
        if (options.connection.provider !== "zhipu") await resp.body?.cancel();
        throw new CompanionModelHttpError(resp.status, "模型请求", requestId, providerCode);
      }
      if (options.stream) return assertVisibleModelOutput(await readZhipuStream(resp, request.onTextDelta));
      const result = assertVisibleModelOutput(await readZhipuResponse(resp));
      if (result.text) request.onTextDelta?.(result.text);
      return result;
    },
  };
}

/**
 * finish_reason=length 且正文与工具调用都为空，说明输出上限被推理过程耗尽。
 * 交给运行时只会得到"没有可见输出"的笼统判定，这里换成用户能处理的原因。
 */
function assertVisibleModelOutput<T extends { text: string; toolCalls: unknown[]; stopReason?: string }>(result: T): T {
  if (result.stopReason === "length" && !result.text.trim() && result.toolCalls.length === 0) {
    throw new EmptyModelOutputError("模型的输出上限被推理过程用完，没有返回正文；请把思考强度调低后重试。");
  }
  return result;
}

function toZhipuMessage(message: AgentMessage): Record<string, unknown> {
  if (message.role === "assistant" && message.toolCalls?.length) {
    return {
      role: "assistant",
      content: message.content,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      })),
    };
  }
  if (message.role === "tool") {
    return {
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    };
  }
  return { role: message.role, content: message.content };
}

async function readZhipuResponse(resp: Response): Promise<{
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  stopReason?: string;
  inputTokens?: number;
  outputTokens?: number;
}> {
  const data = (await resp.json()) as ZhipuChatResponse;
  const choice = data.choices?.[0];
  const message = choice?.message;
  return {
    text: message?.content ?? "",
    toolCalls: parseZhipuToolCalls(message?.tool_calls ?? []),
    stopReason: choice?.finish_reason,
    inputTokens: data.usage?.prompt_tokens,
    outputTokens: data.usage?.completion_tokens,
  };
}

async function readZhipuStream(
  resp: Response,
  onTextDelta?: (text: string) => void,
): Promise<{
  text: string;
  toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>;
  stopReason?: string;
  inputTokens?: number;
  outputTokens?: number;
}> {
  if (!resp.body) throw new Error("[companion] zhipu stream response has no body");
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  let stopReason: string | undefined;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();

  const consumeLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") return;
    let data: {
      choices?: Array<{ finish_reason?: string | null; delta?: { content?: string; tool_calls?: ZhipuToolCall[] } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try { data = JSON.parse(payload) as typeof data; } catch { return; }
    if (Number.isFinite(data.usage?.prompt_tokens)) inputTokens = Math.max(0, Math.floor(data.usage!.prompt_tokens!));
    if (Number.isFinite(data.usage?.completion_tokens)) outputTokens = Math.max(0, Math.floor(data.usage!.completion_tokens!));
    if (typeof data.choices?.[0]?.finish_reason === "string") stopReason = data.choices[0].finish_reason;
    const delta = data.choices?.[0]?.delta;
    if (delta?.content) {
      content += delta.content;
      onTextDelta?.(delta.content);
    }
    for (const item of delta?.tool_calls ?? []) {
      const index = item.index ?? 0;
      const current = calls.get(index) ?? { id: "", name: "", arguments: "" };
      if (item.id) current.id = item.id;
      if (item.function?.name) current.name += item.function.name;
      if (item.function?.arguments) current.arguments += item.function.arguments;
      calls.set(index, current);
    }
  };

  for await (const chunk of resp.body as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      consumeLine(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) consumeLine(buffer);
  return {
    text: content,
    toolCalls: [...calls.entries()].flatMap(([index, call]) => call.name.trim()
      ? [{
          id: call.id || `tool-call-${index + 1}`,
          name: call.name.trim(),
          arguments: parseToolArguments(call.arguments),
        }]
      : []),
    stopReason,
    inputTokens,
    outputTokens,
  };
}

function parseZhipuToolCalls(calls: readonly ZhipuToolCall[]): Array<{
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}> {
  return calls.flatMap((call, index) => {
    const name = call.function?.name?.trim();
    if (!name) return [];
    return [{
      id: call.id || `tool-call-${index + 1}`,
      name,
      arguments: parseToolArguments(call.function?.arguments),
    }];
  });
}

function parseToolArguments(raw?: string): Record<string, unknown> {
  if (!raw) return {};
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : { value };
  } catch {
    return { __invalidJson: raw };
  }
}

export async function validateCompanionModelConnection(
  input: CompanionModelConnection,
): Promise<{ provider: string; model: string }> {
  const connection = normalizeCompanionModelConnection(input);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const model = makeConnectionAgentModel({
      connection,
      model: connection.model,
      maxTokens: 16,
      temperature: 0,
      stream: false,
    });
    const response = await model.complete({
      messages: [
        { role: "system", content: "你是连通性测试接口，只回复 OK。" },
        { role: "user", content: "ping" },
      ],
      tools: [],
      signal: controller.signal,
      maxOutputTokens: 16,
    });
    if (!response.text.trim()) throw new Error("接口没有返回有效回复。");
    return { provider: connection.provider, model: connection.model };
  } catch (error) {
    if (controller.signal.aborted) throw new Error("连接超时，请检查 API 地址与网络。 ");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// —— 离线兜底：本地启发式抽取 LLM（契约同 SDK SYSTEM_PROMPT JSON）——
export function localExtractionLLM(): LLMConfig {
  const pickLayer = (s: string): string => {
    if (/我.*(喜欢|讨厌|偏好|养|怕|想|打算)/.test(s)) return "personal_semantic";
    if (/(今天|昨天|刚才|上周|去世|走了)/.test(s)) return "episodic";
    return "semantic";
  };
  return {
    provider: "custom",
    name: "local-extract",
    chat: async (_system: string, user: string): Promise<string> => {
      const m = user.match(/用户内容：\n([\s\S]*)$/);
      const content = (m?.[1] || "").trim();
      const sentences = content
        .split(/[\n。.！!？?，,]+/)
        .map((x) => x.trim())
        .filter((x) => x.length > 2);
      const derived = sentences.slice(0, 5).map((sent) => ({
        layer: pickLayer(sent),
        content: sent,
        type: pickLayer(sent) === "personal_semantic" ? "user" : "project",
        source: { authoritative: false, origin: "local-extract", chain_depth: 1 },
        arousal: { value: 0.3, signal_sources: [] },
        surprise: { value: 0.2, basis: "local" },
      }));
      return JSON.stringify({
        archival: { arousal: { value: 0, signal_sources: [] }, surprise: { value: 0, basis: "raw" } },
        derived,
      });
    },
  };
}

// —— 离线兜底：回声脑（摘要事实块，证明记忆被用上）——
export const echoChat: ChatFn = async (system: string): Promise<string> => {
  const factsBlock = /【关于对方的事实】[\s\S]*?\n([\s\S]*?)\n\n【你自己的近况】/.exec(system)?.[1] ?? "";
  const bullets = [...factsBlock.matchAll(/^- (.+?)(?:\s+_.*_)?$/gm)].map((m) => m[1]!.trim());
  return bullets.length > 0
    ? `（我记得你说过：${bullets.join("；")}）嗯，我都记着呢。`
    : `（我们还不太熟，慢慢来。）`;
};
