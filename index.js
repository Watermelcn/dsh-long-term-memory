/**
 * Host half of @watermelcn/dsh-long-term-memory.
 *
 * Registers the memory tools. All storage work is delegated to a short-lived
 * Python CLI (python/cli.py) which reuses the self-contained memory_store.py.
 * Usage rules live in the user's AGENTS.md (installed via the detail panel) —
 * no per-turn profile section is injected.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { runCheckpoint, probePending, runBackfill, readLastAttempt, writeLastAttempt } from "./checkpoint.js";
import { createIdleBackfillScheduler, classifyStatus } from "./scheduler.js";

const execFileAsync = promisify(execFile);

export const inject = ["tools", "systemPrompt", "webServer"];

/** 把插件 moduleUrl 解析成真实目录：fileURLToPath 会做百分号解码，兼容含空格/中文的安装路径。 */
export const resolvePluginDir = (moduleUrl) => resolve(fileURLToPath(new URL(".", moduleUrl)));

const HERE = resolvePluginDir(import.meta.url);
const CLI = join(HERE, "python", "cli.py");
const DEFAULT_DB = "~/.dsh/long-term-memory/memories.sqlite";
/** 插件详情页配置面板读取/切换开关用的本地路由。 */
const ROUTE = "/plugins/long-term-memory/status";
/** 记忆管理后台（分页列表 / 二次确认删除）。 */
const LIST_ROUTE = "/plugins/long-term-memory/list";
const DELETE_ROUTE = "/plugins/long-term-memory/delete";
/** 快照回滚——列出可回滚快照 / 从快照恢复（管理后台入口）。 */
const SNAPSHOTS_ROUTE = "/plugins/long-term-memory/snapshots";
const RESTORE_ROUTE = "/plugins/long-term-memory/restore";
/** Python 子进程回调宿主 LLM的本地桥接路由。 */
const LLM_ROUTE = "/plugins/long-term-memory/llm";
/** 每次加载生成随机 token，仅通过环境变量交给自己的 Python 子进程，
 *  外部本机进程不知道 token，无法盗用宿主订阅额度或篡改配置。 */
const BRIDGE_TOKEN = randomBytes(24).toString("hex");
/** 宿主 llm.stream 异常码白名单：只透出已知枚举，绝不把 e.code 原文回传/落盘。 */
const BRIDGE_CODE_ALLOWLIST = new Set([
  "UNAUTHORIZED", "AUTH_REQUIRED", "HTTP_401", "NO_LLM_SERVICE",
  "NO_ADAPTER", "RATE_LIMITED", "ABORTED", "TIMEOUT", "STREAM_ERROR", "CONCURRENCY",
]);
export function bridgeErrorCode(code) {
  return typeof code === "string" && BRIDGE_CODE_ALLOWLIST.has(code) ? code : null;
}

/** 统一脱敏：本机路径、URL、凭据模式与临时文件名一律不进入返回值或日志。 */
function scrubText(value) {
  return String(value ?? "")
    .replace(/[A-Za-z]:[\\/][^\s"'<>)\];,]+/g, "[PATH]")
    .replace(/https?:\/\/[^\s"'<>]+/g, "[URL]")
    .replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[^\s"']+|(?:api[_-]?key|token|secret|password|MYKEY)\s*[:=]\s*[^\s"',;]+)/gi, "[REDACTED]")
    .replace(/dsh-memory-[A-Za-z0-9-]+/g, "[TMP]");
}
const safeError = (e) => scrubText(String(e?.scrubbedDetail ?? e?.message ?? e)).slice(0, 800);

/** 桥接路由输出预算：Python 侧统一发 maxTokens，兼容旧插件包残留的 max_tokens。 */
export function hostBridgeMaxTokens(body) {
  const raw = body?.maxTokens ?? body?.max_tokens;
  return Math.max(16, Math.min(8192, Number(raw) || 64));
}

/** 同源校验：带 Origin 时严格验本机 loopback 端口；无 Origin 的桌面端 dsh-app:// 同源请求由宿主 webServer 鉴权把关。 */
export function createSameOrigin(ctx) {
  return (req) => {
    if (req.headers?.["sec-fetch-site"] === "cross-site") return false;
    const origin = req.headers?.origin;
    if (!origin) return true;
    try {
      const u = new URL(origin);
      if (u.protocol !== "http:") return false;
      if (u.hostname !== "127.0.0.1" && u.hostname !== "localhost") return false;
      const port = ctx.webServer?.listenedPort ?? ctx.webServer?.server?.address?.()?.port;
      if (port && Number(u.port || 80) !== Number(port)) return false;
      return true;
    } catch { return false; }
  };
}

/** 由插件 Config 注入，缺省值在这里兜底（Config 形状见文末）。 */
const DEFAULTS = {
  pythonPath: "",
  dbPath: DEFAULT_DB,
  provider: "onnx",
  modelPath: "",                 // bge-m3 ONNX 模型目录；留空则自动探测（见 resolveModelDir）
  minScore: 0.55,
  topK: 5,
  userId: "default",
  // 写入自动化
  autoIngest: true,               // 默认开启；详情页可一键关闭（关闭后不自动抽取写入）
  checkpointBatchSize: 40,        // 每个会话每轮最多抽取的消息数
  maxSessionsPerRun: 3,           // 每轮最多处理几个会话（摊薄 LLM 账单）
  checkpointIntervalMinutes: 30,  // 定时兜底周期（分钟）
  checkpointDebounceSeconds: 20,  // turn/end 后延迟合并触发（秒）
  // 空闲补扫：有待处理积压 AND 连续空闲 >= 180s 时每 180s 激活一次（串行 5 会话 × 40 条，与实时通道共用每日预算）
  checkpointBackfillIdleSeconds: 180,
  checkpointBackfillSessions: 5,
  checkpointBackfillDailyBudget: 4000, // 每日 UTC 日历日补扫消息条数硬上限
  // LLM 后端：host 桥接复用 DSH 自带模型订阅，不另存 key
  llmBackend: "host",             // host=经宿主 ctx.llm 桥接/ custom=自带服务
  llmModel: "hy4flash",           // 宿主通道下的模型 id（custom 下为该服务模型 id）
  llmExtractMaxTokens: 2500,      // 抽取输出预算（含 thinking）
  llmJudgeMaxTokens: 64,          // 判定输出预算（thinking 会占用，需留余量）
  llmMergeMaxTokens: 600,         // merge 融合输出预算
  // 用户自带 LLM（llmBackend: custom），支持两种 API 格式
  llmBaseUrl: "",                 // 如 https://api.deepseek.com / https://api.openai.com/v1
  llmApiFormat: "openai",         // custom 的 API 格式：openai=chat/completions / anthropic=/v1/messages
  apiKeyEnv: "",                  // API key 所在的环境变量名（key 本体不写进配置）
  apiKeyCred: "",                 // 或凭据文件中的键名（~/.dsh/.credentials.yaml）
  // 去重阈值：sim>0.85 直接判重复（hits+1、不新增）；[0.75,0.85] 才调 judge（含 merge）；<0.75 新增。
  similarThreshold: 0.85,
  fuzzyLow: 0.75,
  // 永久记忆上限（50/100/200 三档，默认50）
  permanentLimit: 50,
  // AGENTS.md 使用规则文件路径（默认 ~/.dsh/AGENTS.md）
  rulesPath: "",
};

const configOf = (cfg) => {
  const c = cfg ?? {};
  return { ...DEFAULTS, ...c };
};

/** 宿主订阅通道下可供用户选择的模型目录，与会话 LLM 选择器同源（ctx.llm.listModels）。
 *  只投射 id/name/badge，不推断计费倍率、不含凭据；目录不可用时返回空数组，不阻断状态读取。 */
const HOST_LLM_PROVIDER = "workbuddy";
async function hostModelOptions(ctx) {
  const llm = ctx.get?.("llm");
  if (!llm || typeof llm.listModels !== "function") return [];
  try {
    const models = await llm.listModels(HOST_LLM_PROVIDER);
    if (!Array.isArray(models)) return [];
    return models.slice(0, 200)
      .filter((m) => m && typeof m.id === "string" && /^[A-Za-z0-9._:-]{1,64}$/.test(m.id))
      .map((m) => ({
        id: m.id,
        name: typeof m.name === "string" && m.name ? m.name.slice(0, 80) : m.id,
        ...(typeof m.badge?.text === "string" ? { badge: m.badge.text.slice(0, 40) } : {}),
      }));
  } catch { return []; }
}

/**
 * 本地版 defineTool：宿主 @deepseek-ai/dsh-tools 在 workspace junction 下解析不到，
 * 这里复刻其最小行为——把「参数名→schema」映射编译成对象根 JSON Schema，
 * 并把 render 挂进 output（register() 只检查 output.render）。
 * 跳过参数运行时校验：模型侧已按 schema 约束，且我们的参数都是简单标量。
 */
function defineTool(options) {
  const properties = {};
  for (const [key, spec] of Object.entries(options.parameters ?? {})) {
    const node = {};
    if (spec && typeof spec === "object") {
      if (spec.type !== undefined) node.type = spec.type;
      if (spec.description !== undefined) node.description = spec.description;
      if (spec.enum !== undefined) node.enum = spec.enum;
      if (spec.items !== undefined) node.items = spec.items;
    }
    properties[key] = node;
  }
  return {
    name: options.name,
    description: options.description,
    parameters: { type: "object", properties },
    output: { schema: options.output.schema, render: options.output.render },
    execute: options.execute,
  };
}

/** 找可用的 python：Config 指定 → 环境变量 → PATH 上的 python。 */
async function resolvePython(config) {
  if (config.pythonPath) return config.pythonPath;
  // 不硬编码任何本机路径：Config 指定 → 环境变量 → PATH 上的 python/python3。
  // Windows 上 python 未入 PATH 时，请配置 pythonPath 或 MEMORY_PYTHON。
  const candidates = [
    process.env.MEMORY_PYTHON,
    "python",
    "python3",
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      await execFileAsync(p, ["--version"], { timeout: 5000 });
      return p;
    } catch { /* try next */ }
  }
  throw new Error("找不到可用的 Python（请配置 pythonPath）");
}

/** 找 ONNX 模型目录：Config 指定 → 本仓库 python/models/bge-m3。 */
function resolveModelDir(config) {
  if (config.modelPath) return config.modelPath;
  const candidates = [
    join(HERE, "python", "models", "bge-m3"),       // 自包含：放进仓库
  ];
  for (const d of candidates) {
    if (existsSync(join(d, "model.onnx"))) return d;
  }
  return null; // 让 Python 端按默认路径加载并给出可读错误
}

/** 调用 CLI：参数写入 UTF-8 临时文件，绕开 Windows 控制台 stdin 编码问题。 */
async function callCli(ctx, config, command, args) {
  const python = await resolvePython(config);
  const dir = mkdtempSync(join(tmpdir(), "dsh-memory-"));
  const argFile = join(dir, "args.json");
  try {
    // 工具名 → CLI 命令名（CLI 用短名 add/search/...，status 同名）。
    const CLI_COMMANDS = {
      memory_add: "add", memory_search: "search", memory_update: "update",
      memory_delete: "delete", status: "status", list: "list",
      memory_used: "memory_used", sweep: "sweep", recheck: "recheck",
      rules_check: "rules_check", rules_install: "rules_install",
    };
    const cliCommand = CLI_COMMANDS[command] ?? command;
    writeFileSync(argFile, JSON.stringify({ command: cliCommand, ...args }), "utf8");
    // ~ 直接展开为用户主目录；config.dbPath 形如 ~/.dsh/long-term-memory/memories.sqlite，
    // 不能再拼 DSH_HOME（它本身已是 ~/.dsh，否则会得到 .dsh\.dsh 双重路径）。
    const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
    const dbPath = /^~[\\/]/.test(config.dbPath)
      ? join(home, config.dbPath.slice(2))
      : config.dbPath;
    // 从干净环境构建：DSH 主进程（Electron）的环境里可能带有干扰
    // Python/ONNX Runtime 的变量（PYTHONHOME/PYTHONPATH/OMP_NUM_THREADS 等）。
    // 只保留 Windows 启动 Python 与加载 DLL 必需的最小集合。
    const keep = ["SystemRoot", "TEMP", "TMP", "PATH", "USERPROFILE", "HOMEPATH", "HOMEDRIVE", "ComSpec", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE"];
    const env = {};
    for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
    // 独立 CLI 与插件模式都支持 MEMORY_MODEL_DIR；配置 modelPath 优先于环境变量。
    if (process.env.MEMORY_MODEL_DIR && !config.modelPath) env.MEMORY_MODEL_DIR = process.env.MEMORY_MODEL_DIR;
    env.MEMORY_DB_PATH = dbPath;
    env.MEMORY_PROVIDER = config.provider;
    env.MEMORY_MIN_SCORE = String(config.minScore);
    env.MEMORY_SIMILAR_THRESHOLD = String(config.similarThreshold);
    env.MEMORY_FUZZY_LOW = String(config.fuzzyLow);
    env.MEMORY_PERMANENT_LIMIT = String(config.permanentLimit ?? 50);
    const modelDir = resolveModelDir(config);
    if (modelDir) env.MEMORY_MODEL_DIR = modelDir;
    // 把宿主 LLM 桥接地址与模型参数传给 Python 子进程。
    // 端口每次启动不同，必须从 ctx.webServer 现场取（优先 listenedPort，回退 server.address()）。
    env.MEMORY_LLM_BACKEND = config.llmBackend;
    env.MEMORY_LLM_MODEL = config.llmModel;
    env.MEMORY_LLM_EXTRACT_MAX_TOKENS = String(config.llmExtractMaxTokens);
    env.MEMORY_LLM_JUDGE_MAX_TOKENS = String(config.llmJudgeMaxTokens);
    env.MEMORY_LLM_MERGE_MAX_TOKENS = String(config.llmMergeMaxTokens);
    // 用户自带服务：base_url / 格式 / 模型 / key 引用只经配置传入，key 本体不进配置与日志。
    env.MEMORY_LLM_BASE_URL = String(config.llmBaseUrl ?? "");
    // 账号隔离唯一可信来源：宿主配置注入子进程 env，工具入参不得覆盖。
    env.MEMORY_USER_ID = String(config.userId ?? "default");
    env.MEMORY_LLM_API_FORMAT = String(config.llmApiFormat ?? "openai");
    env.MEMORY_LLM_API_KEY_ENV = String(config.apiKeyEnv ?? "");
    env.MEMORY_LLM_API_KEY_CRED = String(config.apiKeyCred ?? "");
    // 宿主侧解析密钥并只经子进程 env 传递，不写配置/命令/日志。
    // 优先环境变量引用，其次 ~/.dsh/.credentials.yaml 中的凭据键名。
    const keyEnvName = String(config.apiKeyEnv ?? "").trim();
    const credKeyName = String(config.apiKeyCred ?? "").trim();
    let resolvedKey = keyEnvName ? process.env[keyEnvName] : "";
    if (!resolvedKey && credKeyName) {
      try {
        const credText = readFileSync(join(home, ".dsh", ".credentials.yaml"), "utf8");
        const escaped = credKeyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const m = credText.match(new RegExp("^\\s*" + escaped + "\\s*:\\s*[\"']?([^\"'\\s#]+)", "m"));
        if (m) resolvedKey = m[1];
      } catch { /* 凭据文件缺失时交给 Python 侧报错 */ }
    }
    if (resolvedKey) env.MEMORY_LLM_API_KEY = resolvedKey;
    if (config.llmBackend === "host") {
      const port = ctx.webServer?.listenedPort ?? ctx.webServer?.server?.address?.()?.port;
      if (port) env.MEMORY_LLM_BRIDGE_URL = `http://127.0.0.1:${port}${LLM_ROUTE}`;
      env.MEMORY_LLM_BRIDGE_TOKEN = BRIDGE_TOKEN;
    }
    try {
      const { stdout } = await execFileAsync(python, [CLI, argFile], {
        env,
        cwd: HERE,
        // 桥接 abort 90s + Python urlopen 100s，子进程超时需留足余量（阶段96 M4）。
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      var stdoutText = stdout;
    } catch (err) {
      // 诊断信息只附在脱敏后的错误对象上，不落固定路径日志。
      err.scrubbedDetail = [
        "cmd=" + cliCommand,
        "code=" + err.code,
        "signal=" + err.signal,
        "killed=" + err.killed,
        "stdout=" + scrubText(err.stdout),
        "stderr=" + scrubText(err.stderr),
        "message=" + scrubText(err.message),
      ].join(" | ");
      throw err;
    }
    const stdout = stdoutText;
    const text = stdout.trim();
    if (!text) throw new Error("CLI 无输出");
    const result = JSON.parse(text);
    if (result.code === "MODEL_NOT_READY") {
      const err = new Error(result.hint || "embedding 模型未就绪");
      err.code = "MODEL_NOT_READY";
      throw err;
    }
    if (result.error) {
      const err = new Error(result.error);
      if (result.llmError) err.llmError = String(result.llmError);
      throw err;
    }
    return result;
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

const toolDefs = [
  {
    name: "memory_add",
    description: "写入一条跨会话记忆。用户明确说「记住 X」或出现值得长期保留的偏好/事实时调用。写入时自动去重、发现矛盾会保留较新一条。与抽取侧共用同一敏感/隐私禁写清单（密钥/Token/密码/cookie/会话 id/uid/昵称/邮箱/手机号/请求 URL/凭据路径一律不得写入，显式「记住」也不能覆盖），只写一句话单向摘要、不写原始值。用户明确说「记住 X」时传 explicit:true 直接转为 strong 永久记忆（命中重复则升格旧条）；自动抽取默认 weak，需经 memory_search → 回答中引用 → memory_used 回执累计 3 次才升为 strong。判重写入不受「不要检索」限制。",
    parameters: {
      content: { type: "string", description: "要记住的事实，一句话单向摘要（只写判据与可复用结论，不含敏感原值）。" },
      kind: {
        type: "string",
        description: "类别：preference(偏好)/convention(约定，仅『以后所有项目都这样』)/pending(待确认，项目级)/project(项目现状，默认及拿不准时兜底)/lesson(带因果的踩坑经验)/decision(带取舍理由的决策)/profile_fact(职业/背景抽象摘要，不含可识别身份字段)。",
      },
      explicit: { type: "boolean", description: "用户明确说了「记住 X」时传 true：直接 strong，不走 hits 累计。仅在用户亲口要求记忆时为 true。" },
      agent_id: { type: "string", description: "可选，多 agent 协作时指定。" },
    },
    schema: {
      type: "object", additionalProperties: false,
      properties: {
        ok: { type: "boolean" },
        action: { type: "string" }, id: { type: "string" },
        similarity: { type: "number" }, detail: { type: "string" },
        evidence: { type: "string" }, hits: { type: "number" },
        // 永久记忆上限告警：有值时为提示字符串，通常为 null。
        // 宿主 output schema 校验器只接受单一 type（不支持 type 数组），
        // 且 additionalProperties:false 要求字段必须声明。故这里按 string
        // 声明，execute() 在 warning 为 null 时移除该字段，两种取值都能过校验。
        warning: { type: "string" },
        error: { type: "string" },
      },
    },
  },
  {
    name: "memory_search",
    description: "按语义检索跨会话记忆。必须检索：① 用户明确指向过往（之前/上次/我说过/按老规矩/继续昨天那个）；② 回答将引用当前上下文无出处、只能来自跨会话历史的具体值或作断言性回溯；③ 用户纠正跨会话偏好/事实或指出用了旧记忆。不要检索：自包含任务或用户明说不用查。score 是相关度排序，回执用 memory_used；status 为 OK / EMPTY / BACKEND_UNAVAILABLE：EMPTY 时如实转述未找到、不要编造，BACKEND_UNAVAILABLE 时如实告知检索不可用、不要断言没有相关记忆。",
    parameters: {
      query: { type: "string", description: "检索问题或关键词。" },
      top_k: { type: "number", description: "可选，返回条数 1-20，默认配置值。" },
      min_score: { type: "number", description: "可选，最低相似度 0-1，默认配置值。" },
    },
    schema: {
      type: "object", additionalProperties: false,
      properties: {
        status: { type: "string" },
        found: { type: "boolean" },
        hits: {
          type: "array",
          items: {
            type: "object", additionalProperties: false,
            properties: {
              id: { type: "string" }, content: { type: "string" },
              score: { type: "number" }, kind: { type: "string" },
              updated_at: { type: "number" },
              evidence: { type: "string" }, adopted: { type: "number" },
            },
          },
        },
        note: { type: "string" }, error: { type: "string" },
      },
    },
  },
  {
    name: "memory_used",
    description: "回执：本轮回答若引用/转述了 memory_search 返回条目中的内容，调用本工具回执这些条目的 id，累计采纳次数。判断标准是『本轮回答是否实际引用/转述了该条目的内容』，而不是它是否出现、是否相似、是否相关。累计 3 次采纳后它会从 weak 升级为 strong 永久记忆。仅检索到但未在回答中引用/转述时不要调用。",
    parameters: {
      ids: { type: "array", description: "本轮回答实际引用/转述了的记忆 id 数组，来自 memory_search 的 hits[].id（最多 20 个）。" },
    },
    schema: {
      type: "object", additionalProperties: false,
      properties: {
        ok: { type: "boolean" },
        results: {
          type: "array",
          items: {
            type: "object", additionalProperties: false,
            properties: {
              id: { type: "string" },
              updated: { type: "object", additionalProperties: true },
            },
          },
        },
        error: { type: "string" },
      },
    },
  },
  {
    name: "memory_update",
    description: "按记忆 id 更新内容。用户说「之前那条改成 Y」或确认偏好变化时，先用 memory_search 找到 id，再调此工具。与抽取侧共用同一敏感/隐私禁写清单（密钥/Token/密码/cookie/会话 id/uid/昵称/邮箱/手机号/请求 URL/凭据路径一律不得写入），更新同样不得写入敏感原值。",
    parameters: {
      id: { type: "string", description: "要更新的记忆 id（来自 memory_search）。" },
      content: { type: "string", description: "新的内容。" },
    },
    schema: { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" }, error: { type: "string" } } },
  },
  {
    name: "memory_delete",
    description: "按记忆 id 删除一条。用户明确说「忘掉 X」时，先 search 找到 id 再调用；删除会留快照可回滚。",
    parameters: {
      id: { type: "string", description: "要删除的记忆 id。" },
      reason: { type: "string", description: "可选，删除原因。" },
    },
    schema: { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" }, error: { type: "string" } } },
  },
];

/** 宿主 output schema 校验器不接受 type 数组与 null 值；warning 为 null 时移除字段。 */
export function sanitizeToolResult(result) {
  if (result && typeof result === "object" && result.warning === null) {
    const copy = { ...result };
    delete copy.warning;
    return copy;
  }
  return result;
}

export function apply(ctx, config) {
  const current = () => configOf(config);
  const log = (msg) => ctx.logger?.info?.("[long-term-memory] " + msg);
  const warn = (msg) => ctx.logger?.warn?.("[long-term-memory] " + msg);

  ctx.inject(["tools"], (sctx) => {
    const disposers = toolDefs.map((def) => {
      const tool = defineTool({
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: { schema: def.schema, render(args, value) {
          const text = JSON.stringify(value?.content ?? value, null, 2);
          return [{ type: "text", text }];
        } },
        async execute(args) {
          const cfg = current();
          const payload = { ...args };
          // H1-a：无条件覆盖，忽略模型/调用方传入的任何 user_id，防止跨账号检索或写入。
          payload.user_id = cfg.userId;
          if (def.name === "memory_search") {
            if (payload.top_k === undefined) payload.top_k = cfg.topK;
            if (payload.min_score === undefined) payload.min_score = cfg.minScore;
          }
          try {
            const result = await callCli(ctx, cfg, def.name, payload);
            return sanitizeToolResult(result);
          } catch (error) {
            return { error: safeError(error) };
          }
        },
      });
      return sctx.tools.register(tool);
    });
    sctx.effect(() => () => disposers.forEach((d) => { try { d(); } catch { /* ignore */ } }), "long-term-memory: dispose tools");
  });

  // ---- 写入自动化 ----
  // 触发只做"加速信号"：turn/end 与 agent/status 把一次 checkpoint 合并到
  // debounce 秒后执行；真正的数据源是会话日志，watermark 用全局 seq，
  // 所以事件漏发/重发都不会重复抽取。定时兜底保证无人触发时也能推进。
  // 共享调度器句柄——详情页切开关后立即触发一次回填，
  // 不必等下一次 turn/end 或 30 分钟定时兜底。
  const runtime = { tick: null, lastTick: null, lastBackfill: null };
  // 修复：autoIngest 检查放进 tick() 而非 effect 入口。
  // 详情页 configEditor.edit 可能只原地更新 config、不重载插件；
  // 入口 early-return 会让调度器永远注册不起来（本次开关失效的根因）。
  ctx.effect(() => {
    let debounceTimer = null;
    let periodicTimer = null;
    let bootTimer = null;
    let running = false;
    let backfillScheduler = null;

    const tick = async () => {
      // 早退也落盘诊断，避免 lastTick 保留上一次陈旧成功态（阶段99）。
      if (running) {
        try { writeLastAttempt(current(), { status: "skipped", reason: "running", errorCode: "RUNNING", source: "runtime" }); }
        catch (error) { warn("持久化运行状态失败：" + safeError(error)); }
        return; // 串行：上一次没跑完就跳过本次
      }
      if (!current().autoIngest) {
        try { writeLastAttempt(current(), { status: "skipped", reason: "disabled", errorCode: "DISABLED", source: "runtime" }); }
        catch (error) { warn("持久化关闭状态失败：" + safeError(error)); }
        return; // 开关关闭时什么都不做
      }
      running = true;
      const cfg = current();
      runtime.lastTick = { at: Date.now(), status: "running" };
      try {
        const report = await runCheckpoint(
          cfg,
          async (messages, sessionKey) => {
            try {
              return await callCli(ctx, cfg, "ingest", {
                messages,
                session_key: sessionKey,
                user_id: cfg.userId,
              });
            } catch (error) {
              return { error: safeError(error), llmError: error?.llmError ? safeError(error.llmError) : undefined };
            }
          }
        );
        // 失败保护链路里 ingestFn 会把错误转成 report.failures（不抛），
        // 因此 lastTick 必须按 failures 判 error，否则详情页永远显示 done。
        const failures = Array.isArray(report.failures) ? report.failures.length : 0;
        runtime.lastTick = {
          at: Date.now(),
          status: failures ? "error" : "done",
          report,
          ...failures ? { error: safeError(report.failures[0]) } : {},
        };
        if (report.ingested || report.added || report.skipped) {
          log(`checkpoint: sessions=${report.sessions} ingested=${report.ingested} facts=${report.facts} added=${report.added} skipped=${report.skipped}`);
        }
      } catch (error) {
        runtime.lastTick = { at: Date.now(), status: "error", error: safeError(error) };
        warn("checkpoint 调度失败：" + safeError(error));
      } finally {
        running = false;
        if (backfillScheduler) backfillScheduler.onLockReleased();
      }
    };
    runtime.tick = tick; // 暴露给配置面板 POST 后立即触发

    const schedule = () => {
      if (!current().autoIngest) return;
      const secs = Math.max(2, Number(current().checkpointDebounceSeconds) || 20);
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => { debounceTimer = null; tick(); }, secs * 1000);
      // 不因定时器阻止进程退出
      if (typeof debounceTimer?.unref === "function") debounceTimer.unref();
    };

    const onTurnEnd = () => schedule();
    // 'agent/status' 是单 payload 事件：{ agent, status }，status 为 'idle' | 'running'。
    // 旧写法按 (agent, status) 两个位置参数取值，status 恒为 undefined，
    // classifyStatus 返回 unknown 直接 return，活动计时永远不刷新。
    const onStatus = (payload) => {
      // 只在 agent 进入空闲/完成时调度，避免每步都触发
      const kind = classifyStatus(payload?.status);
      // 未知事件形状不刷新活动计时，避免非匹配形状误把空闲当活动
      if (kind === "unknown") return;
      if (kind === "idle") schedule();
      else backfillScheduler?.noteActivity();
    };

    // 'turn/end' 是 session 日志事件，不是 Cordis 事件；宿主只在
    // 'session/event'(session, event) 的 post-commit feed 里投递它。
    // 旧写法注册到不存在的 ctx 事件上，noteActivity 与 debounce 都不会触发，
    // 空闲补扫只能靠启动时的单次 arm()，无法按「最后一次活动」计时。
    try {
      ctx.on("session/event", (_session, event) => {
        if (event?.type !== "turn/end") return;
        backfillScheduler?.noteActivity();
        onTurnEnd();
      });
    }
    catch (error) { warn("session/event 事件注册失败：" + String(error?.message ?? error)); }
    try { ctx.on("agent/status", onStatus); }
    catch (error) { warn("agent/status 事件注册失败：" + String(error?.message ?? error)); }

    const mins = Math.max(1, Number(current().checkpointIntervalMinutes) || 30);
    periodicTimer = setInterval(() => tick(), mins * 60 * 1000);
    if (typeof periodicTimer?.unref === "function") periodicTimer.unref();

    // 启动后延迟跑一次首轮（让宿主完成启动再动日志）
    bootTimer = setTimeout(() => tick(), 15 * 1000);
    if (typeof bootTimer?.unref === "function") bootTimer.unref();

    // 积压增量补扫：最后一次活动后单次 idle 延时触发（无 setInterval 相位漂移），
    // 预算耗尽在探测层直接短路，锁占用置待补扫标记由锁释放后补跑。
    const idleSecs = Math.max(30, Number(current().checkpointBackfillIdleSeconds) || 180);
    backfillScheduler = createIdleBackfillScheduler({
      getConfig: current,
      getRunning: () => running,
      probe: probePending,
      backfill: async (cfg, probeResult) => {
        running = true;
        try {
          return await runBackfill(cfg, async (messages, sessionKey) => {
            try {
              return await callCli(ctx, cfg, "ingest", {
                messages,
                session_key: sessionKey,
                user_id: cfg.userId,
              });
            } catch (error) {
              return { error: safeError(error), llmError: error?.llmError ? safeError(error.llmError) : undefined };
            }
          });
        } finally {
          running = false;
          backfillScheduler?.onLockReleased();
        }
      },
      log, warn, state: runtime,
      persistSkip: (reason, extra = {}) => {
        const codes = {
          disabled: "DISABLED", running: "RUNNING", "probe-error": "PROBE_ERROR",
          "budget-exhausted": "BUDGET_EXHAUSTED", "no-pending": "NO_PENDING",
        };
        try {
          writeLastAttempt(current(), {
            status: "skipped", reason,
            errorCode: codes[reason] || "UNKNOWN_ERROR",
            errorSummary: extra?.error ? safeError(extra.error) : null,
            source: "scheduler",
          });
        } catch (error) { warn("持久化跳过原因失败：" + safeError(error)); }
      },
    });
    runtime.getBackfillState = backfillScheduler.getState;
    runtime.armBackfill = backfillScheduler.arm;
    backfillScheduler.arm();

    log(`写入自动化调度器已注册：autoIngest=${current().autoIngest} interval=${mins}min debounce=${current().checkpointDebounceSeconds}s backfillIdle=${idleSecs}s（活动后单次延时）backfillBudget=${current().checkpointBackfillDailyBudget}条/日`);
    return () => {
      runtime.tick = null;
      runtime.lastBackfill = null;
      runtime.getBackfillState = null;
      runtime.armBackfill = null;
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      if (periodicTimer) { clearInterval(periodicTimer); periodicTimer = null; }
      if (bootTimer) clearTimeout(bootTimer);
      backfillScheduler?.dispose();
      backfillScheduler = null;
    };
  }, "long-term-memory: auto ingest scheduler");

  // ---- 证据分级 TTL 清理 ----
  // 每天一次淘汰 30 天无活跃的 weak（写快照可回滚）；与 autoIngest 无关，
  // 即使关闭自动回填也维护库容量。启动后延迟 60s 跑首轮。
  ctx.effect(() => {
    const run = async () => {
      try {
        const result = await callCli(ctx, current(), "sweep", {});
        if (result.removed_count) {
          log(`证据分级清理：淘汰 ${result.removed_count} 条 weak，剩余 ${result.remaining}`);
        }
        for (const w of result.warnings ?? []) warn(w);
      } catch (error) {
        warn("证据分级清理失败：" + String(error?.message ?? error));
      }
    };
    const day = 24 * 60 * 60 * 1000;
    const boot = setTimeout(run, 60 * 1000);
    boot.unref?.();
    const timer = setInterval(run, day);
    timer.unref?.();
    return () => { clearTimeout(boot); clearInterval(timer); };
  }, "long-term-memory: evidence sweep");

  // ---- 插件详情页配置面板 ----
  // bundle 级 `plugins.bundle.config` slot 不携带 form（formFor 只给 row/item），
  // 所以开关的读写走本插件自己的 webServer 路由；写回用 configEditor 改 profile
  // 的 row config（skill 明确要求，禁止直接写 cordis.patch.yml）。
  ctx.effect(() => {
    const cfg = current();
    const send = (res, payload, code = 200) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(payload));
    };
    const editor = ctx.get?.("configEditor");
    const entry = ctx.fiber?.entry;
    // 仅允许同源的插件详情页面板调用；桌面端 dsh-app:// 同源 POST 不带 Origin，
    // 由宿主 webServer 自身鉴权把关，不能因缺少 Origin 一律拒绝（0dd05b1 回归）。
    const sameOrigin = createSameOrigin(ctx);
    // webServer 是共享服务：插件 fiber 重启时它不会重建，exact 路由表仍在。
    // register() 返回的 disposer 必须交给 ctx.effect 收集，否则旧 handler（闭包里
    // 是旧 config 快照）会一直占着路由，新实例注册时抛 duplicate exact route，
    // 详情页 GET 便永远读到旧 llmModel。
    const disposers = [];
    const disposeRoutes = () => {
      for (const d of disposers.splice(0).reverse()) { try { d(); } catch { /* ignore */ } }
    };

    try {
      disposers.push(ctx.webServer.register({
        kind: "exact",
        path: ROUTE,
        handler: async (req, res) => {
          try {
            if (!sameOrigin(req)) { send(res, { ok: false, error: "FORBIDDEN_ORIGIN" }, 403); return; }
            if (req.method === "GET" || req.method === "HEAD") {
              // 用 current() 而非 effect 捕获时的 cfg：configEditor 原地更新配置后
              // 无需重载即可读到新的 permanentLimit 等字段。
              const liveCfg = current();
              const result = await callCli(ctx, liveCfg, "status", {});
              const rulesPath = liveCfg.rulesPath || join(homedir(), ".dsh", "AGENTS.md");
              const rules = await callCli(ctx, liveCfg, "rules_check", { path: rulesPath });
              const diag = readLastAttempt(liveCfg);
              send(res, {
                ok: true,
                autoIngest: Boolean(liveCfg.autoIngest),
                rulesInstalled: Boolean(rules.installed),
                rulesCurrent: Boolean(rules.current),
                rulesPath,
                dbPath: result.dbPath,
                provider: result.provider,
                modelReady: result.modelReady ?? null,
                count: result.count ?? 0,
                activeCount: result.activeCount ?? result.count ?? 0,
                hits: result.hits ?? { adopted: 0, totalHits: 0 },
                snapshots: result.snapshots ?? 0,
                recent: Array.isArray(result.recent) ? result.recent : [],
                lastIngestAt: result.lastIngestAt ?? null,
                lastTick: runtime.lastTick ?? null,
                lastBackfill: runtime.getBackfillState?.() ?? runtime.lastBackfill ?? null,
                lastAttempt: diag.lastAttempt,
                failed: diag.failed,
                permanentCount: result.permanentCount ?? 0,
                permanentLimit: result.permanentLimit ?? liveCfg.permanentLimit ?? 50,
                llmProvider: HOST_LLM_PROVIDER,
                llmModel: String(liveCfg.llmModel ?? ""),
                llmModels: await hostModelOptions(ctx),
                warning: result.warning ?? null,
              });
              return;
            }
            if (req.method === "POST") {
              // 读请求体（有界）
              const chunks = [];
              let size = 0;
              for await (const chunk of req) {
                size += chunk.length;
                if (size > 4096) break;
                chunks.push(chunk);
              }
              let body = {};
              try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
              catch { send(res, { ok: false, error: "BAD_JSON" }, 400); return; }
              // 一键安装 AGENTS.md 使用规则（幂等、带哨兵、自动备份）。
              if (body.action === "install_rules") {
                const liveCfg = current();
                const rulesPath = liveCfg.rulesPath || join(homedir(), ".dsh", "AGENTS.md");
                const result = await callCli(ctx, liveCfg, "rules_install", { path: rulesPath });
                send(res, { ok: true, ...result });
                return;
              }
              // 支持三种详情页设置：autoIngest（boolean）、permanentLimit（50/100/200）、llmModel（宿主目录内 id）。
              // 按字段白名单构造 patch，避免浏览器回传的整份配置覆盖远端 profile。
              const patch = {};
              if (Object.prototype.hasOwnProperty.call(body, "permanentLimit")) {
                const value = body.permanentLimit;
                if (typeof value !== "number" || ![50, 100, 200].includes(value)) {
                  send(res, { ok: false, error: "INVALID_PERMANENT_LIMIT" }, 400);
                  return;
                }
                patch.permanentLimit = value;
              }
              if (Object.prototype.hasOwnProperty.call(body, "autoIngest")) {
                if (typeof body.autoIngest !== "boolean") {
                  send(res, { ok: false, error: "autoIngest 必须是 boolean" }, 400);
                  return;
                }
                patch.autoIngest = body.autoIngest;
              }
              if (Object.prototype.hasOwnProperty.call(body, "llmModel")) {
                const value = body.llmModel;
                if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(value)) {
                  send(res, { ok: false, error: "INVALID_LLM_MODEL" }, 400);
                  return;
                }
                // 只接受宿主当前目录里真实存在的 id：不扩大桥接路由的可用模型集合，
                // 也不让 token 持有者借路由切到任意 provider / 计费倍率。
                const llm = ctx.get?.("llm");
                let allowed = false;
                try {
                  allowed = typeof llm?.isModelInCatalog === "function"
                    ? await llm.isModelInCatalog(HOST_LLM_PROVIDER, value)
                    : (await hostModelOptions(ctx)).some((entry) => entry.id === value);
                } catch { allowed = false; }
                if (!allowed) {
                  send(res, { ok: false, error: "INVALID_LLM_MODEL" }, 400);
                  return;
                }
                patch.llmModel = value;
              }
              if (Object.keys(patch).length === 0) {
                send(res, { ok: false, error: "NO_SETTINGS" }, 400);
                return;
              }
              if (!editor || entry === undefined) {
                send(res, {
                  ok: false,
                  error: "NO_CONFIG_EDITOR",
                  detail: "此 profile 不支持保存配置（configEditor/fiber.entry 不可用）",
                }, 200);
                return;
              }
              await editor.edit(entry, (cur) => ({ ...(cur ?? {}), ...patch }));
              send(res, { ok: true, ...patch, restarting: true });
              // 开启后立即触发一次回填，不必等 turn/end 或定时兜底。
              // 延迟 2s 让配置写入/插件重载稳定；若实例被重载，旧 tick 会被 dispose，
              // 新实例的 bootTimer 也会在 15s 内自行跑首轮，双保险。
              if (patch.autoIngest === true && typeof runtime.tick === "function") {
                setTimeout(() => { try { runtime.tick?.(); } catch { /* 已 dispose */ } }, 2000).unref?.();
                runtime.armBackfill?.();
              }
              return;
            }
            res.statusCode = 405;
            res.setHeader("allow", "GET, POST");
            res.end();
          } catch (error) {
            send(res, { ok: false, error: safeError(error) }, 200);
          }
        },
      }, "long-term-memory: config panel route"));

      // 记忆管理后台——分页列出活跃记忆（只读，无 embedding）。
      disposers.push(ctx.webServer.register({
        kind: "exact",
        path: LIST_ROUTE,
        handler: async (req, res) => {
          try {
            if (!sameOrigin(req)) { send(res, { ok: false, error: "FORBIDDEN_ORIGIN" }, 403); return; }
            if (req.method !== "GET" && req.method !== "HEAD") {
              res.statusCode = 405;
              res.setHeader("allow", "GET");
              res.end();
              return;
            }
            const url = new URL(req.url || LIST_ROUTE, "http://localhost");
            const filter = url.searchParams.get("filter") === "permanent" ? "permanent" : "";
            const limit = url.searchParams.get("limit") || "20";
            const offset = url.searchParams.get("offset") || "0";
            const result = await callCli(ctx, cfg, "list", { filter, limit, offset });
            send(res, result);
          } catch (error) {
            send(res, { ok: false, error: safeError(error) }, 200);
          }
        },
      }, "long-term-memory: memory list route"));

      // 删除记忆——强制 confirm:true 兜底（前端另有二次确认弹窗）。
      disposers.push(ctx.webServer.register({
        kind: "exact",
        path: DELETE_ROUTE,
        handler: async (req, res) => {
          try {
            if (!sameOrigin(req)) { send(res, { ok: false, error: "FORBIDDEN_ORIGIN" }, 403); return; }
            if (req.method !== "POST") {
              res.statusCode = 405;
              res.setHeader("allow", "POST");
              res.end();
              return;
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
              size += chunk.length;
              if (size > 4096) break;
              chunks.push(chunk);
            }
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
            catch { send(res, { ok: false, error: "BAD_JSON" }, 400); return; }
            const id = typeof body.id === "string" ? body.id.trim() : "";
            if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) {
              send(res, { ok: false, error: "INVALID_ID" }, 400);
              return;
            }
            if (body.confirm !== true) {
              send(res, { ok: false, error: "DELETE_NEEDS_CONFIRM" }, 400);
              return;
            }
            const result = await callCli(ctx, cfg, "delete", { id, reason: "manual-ui" });
            send(res, result);
          } catch (error) {
            send(res, { ok: false, error: safeError(error) }, 200);
          }
        },
      }, "long-term-memory: memory delete route"));

      // 列出可回滚快照（只读 GET，不含 payload 大字段）。
      disposers.push(ctx.webServer.register({
        kind: "exact",
        path: SNAPSHOTS_ROUTE,
        handler: async (req, res) => {
          try {
            if (!sameOrigin(req)) { send(res, { ok: false, error: "FORBIDDEN_ORIGIN" }, 403); return; }
            if (req.method !== "GET" && req.method !== "HEAD") {
              res.statusCode = 405;
              res.setHeader("allow", "GET");
              res.end();
              return;
            }
            const result = await callCli(ctx, cfg, "snapshots", {});
            send(res, result);
          } catch (error) {
            send(res, { ok: false, error: safeError(error) }, 200);
          }
        },
      }, "long-term-memory: snapshots list route"));

      // 从快照恢复——强制 confirm:true 兜底（前端另有二次确认弹窗）。
      // 写路径最小化：只带 snapshot_id + confirm，不回传浏览器完整状态。
      disposers.push(ctx.webServer.register({
        kind: "exact",
        path: RESTORE_ROUTE,
        handler: async (req, res) => {
          try {
            if (!sameOrigin(req)) { send(res, { ok: false, error: "FORBIDDEN_ORIGIN" }, 403); return; }
            if (req.method !== "POST") {
              res.statusCode = 405;
              res.setHeader("allow", "POST");
              res.end();
              return;
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of req) {
              size += chunk.length;
              if (size > 4096) break;
              chunks.push(chunk);
            }
            let body = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
            catch { send(res, { ok: false, error: "BAD_JSON" }, 400); return; }
            const sid = typeof body.snapshot_id === "string" ? body.snapshot_id.trim() : "";
            if (!/^[A-Za-z0-9_-]{8,128}$/.test(sid)) {
              send(res, { ok: false, error: "INVALID_SNAPSHOT_ID" }, 400);
              return;
            }
            if (body.confirm !== true) {
              send(res, { ok: false, error: "RESTORE_NEEDS_CONFIRM" }, 400);
              return;
            }
            const result = await callCli(ctx, cfg, "restore", { snapshot_id: sid, confirm: true });
            send(res, result);
          } catch (error) {
            send(res, { ok: false, error: safeError(error) }, 200);
          }
        },
      }, "long-term-memory: memory restore route"));
    } catch (error) {
      warn("配置/管理路由注册失败：" + safeError(error));
      // 部分注册成功时也要回收已占的路由，不能留下半套旧 handler。
      disposeRoutes();
      return () => {};
    }
    return disposeRoutes;
  }, "long-term-memory: config panel route effect");

  // ---- 宿主 LLM 桥接 ----
  // Python 子进程（llm_client.py）无法直接拿到 宿主订阅凭证，
  // 但宿主插件能用 ctx.get("llm") 复用订阅通道。这里把 LLM 调用暴露成
  // 仅监听 127.0.0.1 的本地路由，供子进程回调，复用宿主订阅通道与用户选定的模型。
  ctx.effect(() => {
    const send = (res, payload, code = 200) => {
      res.statusCode = code;
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(payload));
    };
    try {
      return ctx.webServer.register({
        kind: "exact",
        path: LLM_ROUTE,
        // 仅放行宿主 admission；订阅额度由本路由的 x-memory-token 把关，
        // 否则继承宿主默认 required 会导致 Python 子进程 401（阶段100）。
        auth: "anonymous",
        handler: async (req, res) => {
          if (req.method !== "POST") {
            res.statusCode = 405;
            res.setHeader("allow", "POST");
            res.end();
            return;
          }
          // 启动随机 token：只有本插件派生的 Python 子进程通过 env 拿到，
          // 外部本机进程无法盗用宿主订阅额度。
          const supplied = req.headers?.["x-memory-token"];
          if (typeof supplied !== "string" || supplied !== BRIDGE_TOKEN) {
            send(res, { ok: false, error: "UNAUTHORIZED" }, 401);
            return;
          }
          const llm = ctx.get?.("llm");
          if (llm === undefined || typeof llm.stream !== "function") {
            send(res, { ok: false, error: "NO_LLM_SERVICE" });
            return;
          }
          // 读有界 body
          const chunks = [];
          let size = 0;
          for await (const c of req) {
            size += c.length;
            if (size > 262144) break;
            chunks.push(c);
          }
          let body = {};
          try { body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); }
          catch { send(res, { ok: false, error: "BAD_JSON" }, 400); return; }

          const system = typeof body.system === "string" ? body.system.slice(0, 16384) : "只输出一个词。";
          const text = typeof body.text === "string" ? body.text : "";
          if (text.length > 262144) { send(res, { ok: false, error: "TEXT_TOO_LARGE" }, 400); return; }
          const maxTokens = hostBridgeMaxTokens(body);
          // 仅允许宿主订阅通道与用户在详情页显式选定的模型 id：不采信请求体里的 model，
          // 防止 token 持有者借用路由调用任意 provider / 模型（含不同计费倍率）。
          const provider = HOST_LLM_PROVIDER;
          const model = current().llmModel;
          if (typeof model !== "string" || !/^[A-Za-z0-9._:-]{1,64}$/.test(model)) {
            send(res, { ok: false, error: "NO_LLM_MODEL" });
            return;
          }
          const started = Date.now();
          try {
            const ac = new AbortController();
            const timeout = setTimeout(() => ac.abort(new Error("llm bridge timeout 90s")), 90000);
            timeout.unref?.();
            const textParts = [];
            let reasoningChars = 0;
            let finish = null;
            let usage = null;
            try {
              for await (const chunk of llm.stream({
                provider,
                model,
                system,
                messages: [{ role: "user", content: [{ type: "text", text }] }],
                maxTokens,
                signal: ac.signal,
              })) {
                const t = chunk.type ?? chunk.kind;
                if (t === "text-delta") {
                  textParts.push(String(chunk.text ?? chunk.delta ?? ""));
                } else if (t === "reasoning-delta") {
                  reasoningChars += String(chunk.text ?? chunk.delta ?? "").length;
                } else if (t === "finish") {
                  finish = { reason: chunk.reason ?? null };
                } else if (t === "usage") {
                  usage = { input: chunk.input ?? null, output: chunk.output ?? null };
                }
              }
            } finally {
              clearTimeout(timeout);
            }
            const answer = textParts.join("").trim();
            log(`LLM 桥接调用完成：model=${model} maxTokens=${maxTokens} textChars=${answer.length} reasoningChars=${reasoningChars} elapsed=${Date.now() - started}ms`);
            send(res, {
              ok: true,
              answer,
              model,
              reasoningChars,
              finish,
              usage,
              elapsedMs: Date.now() - started,
            });
          } catch (e) {
            warn(`LLM 桥接调用失败：${safeError(e)}`);
            send(res, { ok: false, error: "BRIDGE_ERROR", code: bridgeErrorCode(e?.code) });
          }
        },
      }, "long-term-memory: host llm bridge route");
    } catch (error) {
      warn("LLM 桥接路由注册失败：" + safeError(error));
      return () => {};
    }
  }, "long-term-memory: host llm bridge effect");
}
