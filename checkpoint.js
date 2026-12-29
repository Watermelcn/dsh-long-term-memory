/**
 * 增量 checkpoint 调度器（）。
 *
 * 数据源：会话日志真相源 ~/.dsh/sessions/**\/session.v4.jsonl.zstd
 * 用 Node 内置 zstd 解压（Python 3.14 无 zstandard wheel），逐行 JSON.parse，
 * 取 user/message 与 assistant/message 的正文。watermark 用日志行自带的全局
 * 递增 seq，存在独立 state 文件里，崩溃后从上次 seq 继续，天然不重复抽取。
 *
 * 本模块只依赖 node: 内置模块，可被测试脚本直接 import 调用。
 */
import { zstdDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, unlinkSync, mkdirSync, statSync } from "node:fs";
import { join, dirname, relative } from "node:path";
import { homedir } from "node:os";

const SESSION_ROOT = join(homedir(), ".dsh", "sessions");
const LOG_NAME = "session.v4.jsonl.zstd";
const MAX_DECOMPRESSED = 256 * 1024 * 1024;
const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];

/**
 * 解压日志：会话日志是增量追加的「多帧 zstd」拼接文件。
 * node v24 的 zstdDecompressSync 只解第一帧（只有 session header），
 * v26 才解全部帧。为跨版本一致，按 zstd 帧魔数扫描并逐帧解压后拼接。
 */
function decompressLog(raw) {
  const starts = [];
  for (let i = 0; i + 4 <= raw.length; i++) {
    if (raw[i] === ZSTD_MAGIC[0] && raw[i + 1] === ZSTD_MAGIC[1] &&
        raw[i + 2] === ZSTD_MAGIC[2] && raw[i + 3] === ZSTD_MAGIC[3]) starts.push(i);
  }
  if (starts.length <= 1) {
    // 单帧（或空文件）：直接整体解压即可
    return zstdDecompressSync(raw, { maxOutputLength: MAX_DECOMPRESSED }).toString("utf8");
  }
  const chunks = [];
  let total = 0;
  // 压缩载荷内可能偶现 zstd 帧魔数（伪帧）。只有能成功解压的段才作为
  // 帧边界；失败时把后续候选点合并进当前段重试，避免误切导致整个会话永久卡住。
  let k = 0;
  while (k < starts.length) {
    const s = starts[k];
    let frame = null;
    let next = starts.length;
    let attempts = 0;
    for (let j = k + 1; j <= starts.length && attempts < 16; j++) {
      const e = j < starts.length ? starts[j] : raw.length;
      try {
        frame = zstdDecompressSync(raw.subarray(s, e), { maxOutputLength: MAX_DECOMPRESSED });
        next = j;
        break;
      } catch { attempts++; /* 伪魔数或尾部未写完：继续合并后续段 */ }
    }
    if (!frame) {
      // 尾部帧半写入时保留已解码内容，避免已完整帧被永久阻塞；watermark 只推进到此处。
      if (chunks.length) break;
      throw new Error("decompressed log frame failed");
    }
    total += frame.length;
    if (total > MAX_DECOMPRESSED) throw new Error("decompressed log too large");
    chunks.push(frame.toString("utf8"));
    k = next;
  }
  return chunks.join("");
}

/** 递归找所有 session.v4.jsonl.zstd（session 日志真相源）。 */
export function findSessionLogs(root = SESSION_ROOT) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6 || !existsSync(dir)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.name === LOG_NAME) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

// 宿主会把 AGENTS.md 规则段与 system-reminder 注入 user/message；
// 它们不是用户陈述，必须在送入抽取前剥离，避免被当成用户事实逐字记住。
const stripInjectedContext = (text) => String(text || "")
  .replace(/<system-reminder\b[^>]*>[\s\S]*?<\/system-reminder>/gi, "")
  .replace(/<!--\s*dsh-long-term-memory:rules-begin\s*-->[\s\S]*?<!--\s*dsh-long-term-memory:rules-end\s*-->/gi, "")
  .trim();

/** 解压+解析一个日志，返回 {messages:[{seq,role,text}], maxSeq}。读取失败返回 null。 */
export function readLog(file) {
  let text;
  try {
    text = decompressLog(readFileSync(file));
  } catch {
    return null; // 正在写入的部分文件：跳过，下次 tick 重试
  }
  const messages = [];
  let maxSeq = -1;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (typeof o.seq === "number" && o.seq > maxSeq) maxSeq = o.seq;
    if (o.type === "user/message") {
      const content = o.data?.content;
      if (Array.isArray(content)) {
        const t = stripInjectedContext(content.filter((b) => b?.type === "text").map((b) => b.text).join(""));
        if (t.trim()) messages.push({ seq: o.seq, role: "user", text: t });
      }
    } else if (o.type === "assistant/message") {
      const content = o.data?.message?.content;
      let t = "";
      if (Array.isArray(content)) t = content.filter((b) => b?.type === "text").map((b) => b.text).join("");
      else if (typeof content === "string") t = content;
      t = stripInjectedContext(t);
      if (t.trim()) messages.push({ seq: o.seq, role: "assistant", text: t });
    }
  }
  return { messages, maxSeq };
}

const statePath = (config) => {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? "";
  const db = /^~[\\/]/.test(config.dbPath) ? join(home, config.dbPath.slice(2)) : config.dbPath;
  return join(dirname(db), "checkpoint_state.json");
};

const loadState = (p) => {
  try { return JSON.parse(readFileSync(p, "utf8")); } catch { return {}; }
};

/**
 * 跑一次增量 checkpoint。
 * @param config 插件配置（dbPath/userId/checkpointBatchSize/checkpointSessionRoot）
 * @param ingestFn async (messages, sessionKey) => result   —— 通常闭包调用 Python ingest
 * @param opts {root?:string} 测试时可注入日志根目录
 * @returns {sessions, ingested, facts, added, skipped}
 */
export async function runCheckpoint(config, ingestFn, opts = {}) {
  const root = opts.root ?? config.checkpointSessionRoot ?? SESSION_ROOT;
  const batchSize = Math.max(1, Math.min(80, Number(config.checkpointBatchSize) || 40));
  const sp = statePath(config);
  const bp = backfillStatePath(config);
  const state = loadState(sp);
  const { budget, lastAttempt, failed, mtimes } = loadBackfill(config);
  let attempt = lastAttempt ? { ...lastAttempt } : null;
  const saveAttempt = (patch) => {
    attempt = { ...attempt, ...patch, at: Date.now() };
    atomicWriteJson(bp, { budget, mtimes, failed, lastAttempt: attempt });
  };
  // 按修改时间倒序：当前活跃会话优先（turn/end 触发时想立刻抽的就是它）。
  const files = findSessionLogs(root).sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  // 每轮最多处理 N 个会话，摊薄 LLM 账单；未处理的下轮接着来（state 持久化）。
  const maxPerRun = Math.max(1, Math.min(20, Number(config.maxSessionsPerRun) || 3));
  const report = {
    sessions: files.length, ingested: 0, facts: 0, added: 0, skipped: 0, attempts: 0,
    failures: [], llmErrors: [], failedKeys: [], maxSessions: maxPerRun,
    budgetExhausted: budget.messages >= budget.limit, dailyBudget: { ...budget },
  };
  if (report.budgetExhausted) {
    saveAttempt({ status: "skipped", reason: "budget-exhausted", errorCode: "BUDGET_EXHAUSTED", errorSummary: null, source: "checkpoint" });
    return report;
  }

  for (const file of files) {
    if (report.ingested + report.skipped >= maxPerRun) break;
    if (budget.messages >= budget.limit) { report.budgetExhausted = true; break; }
    const key = relative(root, file);
    const parsed = readLog(file);
    if (!parsed) {
      report.skipped++;
      saveAttempt({
        status: "error", reason: "read-log-failed", errorCode: "READ_LOG_ERROR",
        errorSummary: "Failed to decompress or parse session log", source: "checkpoint",
      });
      continue;
    }
    const { messages, maxSeq } = parsed;
    if (maxSeq < 0) {
      saveAttempt({ status: "skipped", reason: "empty-log", errorCode: "EMPTY_LOG", errorSummary: null, source: "checkpoint" });
      continue;
    }
    const watermark = state[key];

    // 两通道共用同一每日预算账本；首次见会话从编号 1 正序补齐（阶段98）。
    const picked = chooseBatch(messages, watermark, batchSize, budget.limit - budget.messages);
    const { toIngest, newWatermark } = picked;
    if (!toIngest.length) {
      saveAttempt({ status: "skipped", reason: "no-pending", errorCode: "NO_PENDING", errorSummary: null, source: "checkpoint" });
      continue;
    }

    try {
      report.attempts++;
      attempt = { ...attempt, attempts: (Number(attempt?.attempts) || 0) + 1 };
      const result = await ingestFn(
        toIngest.map((m) => ({ role: m.role, text: m.text })),
        key
      );
      if (result?.error) {
        const err = new Error(result.error);
        if (result.llmError) err.llmError = result.llmError;
        throw err;
      }
      report.ingested++;
      report.facts += result?.extracted ?? 0;
      report.added += result?.added ?? 0;
      budget.messages += toIngest.length;
      budget.batches += 1;
      state[key] = newWatermark;
      mkdirSync(dirname(sp), { recursive: true });
      // 原子替换：避免进程中途退出把 checkpoint_state.json 写成半截 JSON。
      const tmp = `${sp}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
        renameSync(tmp, sp);
      } finally {
        if (existsSync(tmp)) unlinkSync(tmp);
      }
      saveAttempt({ status: "done", reason: null, errorCode: null, errorSummary: null, source: "checkpoint" });
    } catch (error) {
      report.skipped++; // 单次失败不影响其它会话；watermark 不动，下轮重试
      const { message, llmError } = failureDetail(error);
      // 固定错误码（message）优先于异常类名（llmError），避免 RuntimeError 遮蔽 LLM_* 码。
      const errorCode = errorCodeOf(message || llmError);
      recordFailedKey(failed, key, errorCode);
      report.failures.push(message);
      if (llmError) report.llmErrors.push(llmError);
      report.failedKeys.push(hashKey(key));
      saveAttempt({
        status: "error", reason: "ingest-failed", errorCode,
        errorSummary: scrubDetail(message + (llmError ? ` | ${llmError}` : "")), source: "checkpoint",
      });
    }
  }
  report.dailyBudget = { ...budget };
  return report;
}

// ---- 空闲补扫（阶段78 引入，阶段98 起与实时通道共用游标与每日预算）----
// 元数据单独落 checkpoint_backfill_state.json：会话标识只存 sha256 前 16 位，
// 不含路径/原文/会话 id；预算按 UTC 日历日计数，只落数字。
const backfillStatePath = (config) => join(dirname(statePath(config)), "checkpoint_backfill_state.json");
const utcDay = () => new Date().toISOString().slice(0, 10);
const hashKey = (key) => createHash("sha256").update(key).digest("hex").slice(0, 16);
const atomicWriteJson = (p, obj) => {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    renameSync(tmp, p);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
};
/** 只写固定错误码与脱敏摘要，禁止路径/URL/凭据/原文进入持久化诊断。 */
const scrubDetail = (value) => String(value ?? "")
  .replace(/https?:\/\/[^\s"'<>]+/g, "[URL]")
  .replace(/[A-Za-z]:[\\/][^\s"'<>)\];,]+/g, "[PATH]")
  .replace(/(sk-[A-Za-z0-9_-]{8,}|Bearer\s+[^\s"']+|(?:api[_-]?key|token|secret|password|MYKEY)\s*[:=]\s*[^\s"',;]+)/gi, "[REDACTED]")
  .replace(/dsh-memory-[A-Za-z0-9-]+/g, "[TMP]")
  .slice(0, 160);
const errorCodeOf = (detail) => {
  const m = String(detail ?? "").match(/^[A-Z][A-Z0-9_]{2,40}/);
  return m ? m[0] : "UNKNOWN_ERROR";
};
const normalizeFailed = (saved) => {
  const out = {};
  for (const [k, v] of Object.entries(saved && typeof saved === "object" ? saved : {})) {
    if (typeof v === "number") out[k] = { attempts: Math.max(0, v), errorCode: null, at: null };
    else if (v && typeof v === "object") out[k] = {
      attempts: Math.max(0, Number(v.attempts) || 0),
      errorCode: typeof v.errorCode === "string" ? v.errorCode.slice(0, 48) : null,
      at: typeof v.at === "number" ? v.at : null,
    };
  }
  return out;
};
/** 失败键 TTL（24h）：按错误码过期清理陈旧失败标记，避免成功后仍被误读为持续失败。 */
const FAILED_TTL_MS = 24 * 60 * 60 * 1000;
const pruneFailed = (failed, now = Date.now()) => {
  const out = {};
  for (const [k, v] of Object.entries(failed || {})) {
    if (typeof v?.at === "number" && Number.isFinite(v.at) && now - v.at < FAILED_TTL_MS) out[k] = v;
  }
  return out;
};
const failedCount = (failed, key) => Math.max(0, Number(failed[hashKey(key)]?.attempts) || 0);
const recordFailedKey = (failed, key, errorCode) => {
  const h = hashKey(key);
  const prev = failed[h];
  failed[h] = {
    attempts: (typeof prev === "number" ? Math.max(0, prev) : (Number(prev?.attempts) || 0)) + 1,
    errorCode: errorCode ?? null,
    at: Date.now(),
  };
};
/** 读取当日预算账本（实时与空闲补扫共用同一份，UTC 日历日归零）。 */
const loadBackfill = (config) => {
  const bf = loadState(backfillStatePath(config));
  const day = utcDay();
  const dailyLimit = Math.max(1, Number(config.checkpointBackfillDailyBudget) || 4000);
  const saved = bf.budget && bf.budget.date === day ? bf.budget : {};
  return {
    bf,
    budget: {
      date: day,
      messages: Math.max(0, Number(saved.messages) || 0),
      batches: Math.max(0, Number(saved.batches) || 0),
      limit: dailyLimit,
    },
    lastAttempt: bf.lastAttempt && typeof bf.lastAttempt === "object" ? { ...bf.lastAttempt } : null,
    failed: pruneFailed(normalizeFailed(bf.failed)),
    mtimes: bf.mtimes && typeof bf.mtimes === "object" ? { ...bf.mtimes } : {},
  };
};
/** 持久化单次尝试诊断：同步读最新磁盘再原子写，避免覆盖其它字段。 */
export function writeLastAttempt(config, patch = {}) {
  const bp = backfillStatePath(config);
  const bf = loadState(bp);
  const prev = bf.lastAttempt && typeof bf.lastAttempt === "object" ? bf.lastAttempt : {};
  const next = { ...prev, ...patch, at: Date.now() };
  if (patch.attempts === undefined) next.attempts = Math.max(0, Number(prev.attempts) || 0);
  if (patch.status !== "error" && patch.errorSummary === undefined) next.errorSummary = null;
  atomicWriteJson(bp, { ...bf, failed: pruneFailed(normalizeFailed(bf.failed)), lastAttempt: next });
  return next;
}
/** 供 status 路由只读汇总持久化诊断，不写盘。 */
export function readLastAttempt(config) {
  const bf = loadState(backfillStatePath(config));
  return {
    lastAttempt: bf.lastAttempt && typeof bf.lastAttempt === "object" ? bf.lastAttempt : null,
    failed: pruneFailed(normalizeFailed(bf.failed)),
  };
}
const mtimeFresh = (mtimes, key, mtimeMs) =>
  typeof mtimes[key] === "number" && Math.abs(mtimes[key] - mtimeMs) < 1;

/**
 * 选一批待抽取的消息（阶段98）：用户陈述 + 助手总结均纳入（工具输出不在日志内）。
 * 首次见会话从编号 1 正序取最多 batchSize 条；增量按 seq 正序取最多 batchSize 条。
 * 预算截断时不推进 watermark 到未摄入的位置；吃完全部新消息才推到 maxSeq。
 */
function chooseBatch(messages, watermark, batchSize, budgetRemaining = Infinity) {
  const entries = messages.filter((m) => m.role === "user" || m.role === "assistant");
  const maxSeq = entries.reduce((mx, m) => Math.max(mx, m.seq), -1);
  const fresh = watermark === undefined ? entries : entries.filter((m) => m.seq > watermark);
  const cap = Math.min(batchSize, Math.max(0, budgetRemaining));
  const toIngest = fresh.slice(0, cap);
  const exhausted = fresh.length <= toIngest.length;
  const newWatermark = exhausted
    ? maxSeq
    : (toIngest.length ? toIngest[toIngest.length - 1].seq : (watermark ?? -1));
  return {
    toIngest, newWatermark, exhausted,
    freshCount: fresh.length,
    budgetTruncated: fresh.length > cap && cap === budgetRemaining && budgetRemaining < batchSize,
  };
}

const failureDetail = (error) => {
  const message = String(error?.message ?? error);
  const llmError = error?.llmError ? String(error.llmError) : "";
  return { message: llmError ? `${message}:${llmError}` : message, llmError };
};

/** 列出待补扫候选（按 mtime 正序：最旧优先，与实时 tick 的倒序形成分工）：先 statSync 筛选，仅对变动会话解压。不写盘、不调 LLM。 */
function backfillCandidates(config, root) {
  const ckpt = loadState(statePath(config));
  const bf = loadState(backfillStatePath(config));
  const mtimes = bf.mtimes && typeof bf.mtimes === "object" ? bf.mtimes : {};
  const files = findSessionLogs(root).sort((a, b) => {
    try { return statSync(a).mtimeMs - statSync(b).mtimeMs; } catch { return 0; }
  });
  const candidates = [];
  for (const file of files) {
    const key = relative(root, file);
    let mtimeMs;
    try { mtimeMs = statSync(file).mtimeMs; } catch { continue; }
    const watermark = ckpt[key];
    if (watermark !== undefined && mtimeFresh(mtimes, hashKey(key), mtimeMs)) continue;
    const parsed = readLog(file);
    if (!parsed || parsed.maxSeq < 0) continue;
    if (watermark === undefined) { candidates.push({ key, mtimeMs, parsed }); continue; }
    if (parsed.messages.some((m) => m.seq > watermark)) candidates.push({ key, mtimeMs, parsed });
  }
  return { candidates, examined: files.length, bf };
}

/** 轻量积压探测：供空闲调度器判断「待处理积压 > 0」，只读不写。 */
export function probePending(config, opts = {}) {
  const root = opts.root ?? config.checkpointSessionRoot ?? SESSION_ROOT;
  const { candidates, examined, bf } = backfillCandidates(config, root);
  const { budget } = loadBackfill(config);
  return { pending: candidates.length, examined, budgetExhausted: budget.messages >= budget.limit, budget };
}

/** 空闲补扫：串行处理积压会话（默认 5 会话 × 40 条），与实时通道共用每日 UTC 日历日 4000 条硬预算。 */
export async function runBackfill(config, ingestFn, opts = {}) {
  const root = opts.root ?? config.checkpointSessionRoot ?? SESSION_ROOT;
  const batchSize = Math.max(1, Math.min(80, Number(config.checkpointBatchSize) || 40));
  const maxPerRun = Math.max(1, Math.min(20, Number(config.checkpointBackfillSessions) || 5));
  const dailyLimit = Math.max(1, Number(config.checkpointBackfillDailyBudget) || 4000);
  const sp = statePath(config);
  const bp = backfillStatePath(config);
  const state = loadState(sp);
  const { candidates, examined, bf } = backfillCandidates(config, root);
  const { budget, lastAttempt, failed: normalizedFailed } = loadBackfill(config);
  const mtimes = bf.mtimes && typeof bf.mtimes === "object" ? { ...bf.mtimes } : {};
  const failed = normalizedFailed;
  let attempt = lastAttempt ? { ...lastAttempt } : null;
  const saveAttempt = (patch) => {
    attempt = { ...attempt, ...patch, at: Date.now() };
    atomicWriteJson(bp, { budget, mtimes, failed, lastAttempt: attempt });
  };
  const report = {
    sessions: examined, pending: candidates.length, ingested: 0, facts: 0, added: 0,
    skipped: 0, failures: [], attempts: 0, budgetExhausted: budget.messages >= dailyLimit,
    llmErrors: [], failedKeys: [], maxSessions: maxPerRun, dailyBudget: { ...budget },
  };
  if (report.budgetExhausted) {
    saveAttempt({ status: "skipped", reason: "budget-exhausted", errorCode: "BUDGET_EXHAUSTED", errorSummary: null, source: "backfill" });
    return report;
  }

  // 失败会话按失败次数向后轮换，单个持续失败的会话不能占满整轮配额（M2）。
  const ordered = [...candidates].sort((a, b) =>
    failedCount(failed, a.key) - failedCount(failed, b.key)
  );
  const maxAttempts = maxPerRun * 3;
  for (const c of ordered) {
    if (report.ingested >= maxPerRun) break;
    if (report.ingested + report.skipped >= maxAttempts) break;
    if (budget.messages >= dailyLimit) { report.budgetExhausted = true; break; }
    const watermark = state[c.key];
    const remaining = dailyLimit - budget.messages;
    const picked = chooseBatch(c.parsed.messages, watermark, batchSize, remaining);
    let toIngest = picked.toIngest;
    const truncated = picked.budgetTruncated;
    if (!toIngest.length) {
      report.budgetExhausted = true;
      saveAttempt({ status: "skipped", reason: "no-pending", errorCode: "NO_PENDING", errorSummary: null, source: "backfill" });
      break;
    }
    const newWatermark = picked.newWatermark;
    const zeroKey = hashKey(c.key);
    try {
      report.attempts++;
      attempt = { ...attempt, attempts: (Number(attempt?.attempts) || 0) + 1 };
      const result = await ingestFn(
        toIngest.map((m) => ({ role: m.role, text: m.text })),
        c.key
      );
      if (result?.error) {
        const err = new Error(result.error);
        if (result.llmError) err.llmError = result.llmError;
        throw err;
      }
      report.ingested++;
      report.facts += Number(result?.extracted) || 0;
      report.added += result?.added ?? 0;
      budget.messages += toIngest.length;
      budget.batches += 1;
      delete failed[zeroKey];
      // 零抽取与实时通道口径一致：模型判定无需记忆即推进游标；
      // 若抽取结果有问题应改提取侧规则，不在此处重复消耗预算重试。
      state[c.key] = newWatermark;
      atomicWriteJson(sp, state);
      // 仅当本批吃完了当前所有新消息才缓存 mtime；否则保留候选，下轮继续消化长尾。
      if (picked.exhausted && !truncated) mtimes[zeroKey] = c.mtimeMs;
      saveAttempt({ status: "done", reason: null, errorCode: null, errorSummary: null, source: "backfill" });
      if (truncated || budget.messages >= dailyLimit) {
        report.budgetExhausted = true;
        break;
      }
    } catch (error) {
      report.skipped++; // 失败不动 watermark / mtimes / 预算，下轮重试
      const { message, llmError } = failureDetail(error);
      // 固定错误码（message）优先于异常类名（llmError），避免 RuntimeError 遮蔽 LLM_* 码。
      const errorCode = errorCodeOf(message || llmError);
      recordFailedKey(failed, c.key, errorCode);
      report.failures.push(message);
      if (llmError) report.llmErrors.push(llmError);
      report.failedKeys.push(zeroKey);
      saveAttempt({
        status: "error", reason: "ingest-failed", errorCode,
        errorSummary: scrubDetail(message + (llmError ? ` | ${llmError}` : "")), source: "backfill",
      });
    }
  }
  report.dailyBudget = { ...budget };
  return report;
}
