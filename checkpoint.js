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
        const t = content.filter((b) => b?.type === "text").map((b) => b.text).join("");
        if (t.trim()) messages.push({ seq: o.seq, role: "user", text: t });
      }
    } else if (o.type === "assistant/message") {
      const content = o.data?.message?.content;
      let t = "";
      if (Array.isArray(content)) t = content.filter((b) => b?.type === "text").map((b) => b.text).join("");
      else if (typeof content === "string") t = content;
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
  const state = loadState(sp);
  // 按修改时间倒序：当前活跃会话优先（turn/end 触发时想立刻抽的就是它）。
  const files = findSessionLogs(root).sort((a, b) => {
    try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
  });
  // 每轮最多处理 N 个会话，摊薄 LLM 账单；未处理的下轮接着来（state 持久化）。
  const maxPerRun = Math.max(1, Math.min(20, Number(config.maxSessionsPerRun) || 3));
  const report = { sessions: files.length, ingested: 0, facts: 0, added: 0, skipped: 0, failures: [], budget: maxPerRun };

  for (const file of files) {
    if (report.ingested + report.skipped >= maxPerRun) break;
    const key = relative(root, file);
    const parsed = readLog(file);
    if (!parsed) { report.skipped++; continue; }
    const { messages, maxSeq } = parsed;
    if (maxSeq < 0) continue;
    const watermark = state[key];

    let toIngest;
    let newWatermark;
    if (watermark === undefined) {
      // 首次见到该会话：不做全量回填（避免一次性巨额 LLM 账单），
      // 只取最后 batchSize 条作为"近期"，watermark 直接推到当前 maxSeq。
      toIngest = messages.slice(-batchSize);
      newWatermark = maxSeq;
    } else {
      const fresh = messages.filter((m) => m.seq > watermark);
      if (!fresh.length) continue;
      toIngest = fresh.slice(0, batchSize);
      // watermark 只推进到本批处理掉的最后一条 seq，失败可重试
      newWatermark = toIngest[toIngest.length - 1].seq;
    }

    try {
      const result = await ingestFn(
        toIngest.map((m) => ({ role: m.role, text: m.text })),
        key
      );
      if (result?.error) throw new Error(result.error);
      report.ingested++;
      report.facts += result?.extracted ?? 0;
      report.added += result?.added ?? 0;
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
    } catch (error) {
      report.skipped++; // 单次失败不影响其它会话；watermark 不动，下轮重试
      report.failures.push(String(error?.message ?? error));
    }
  }
  return report;
}

// ---- 空闲补扫（阶段78）：独立游标 + 每日预算，不改现有 checkpoint_state.json 结构 ----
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
const mtimeFresh = (mtimes, key, mtimeMs) =>
  typeof mtimes[key] === "number" && Math.abs(mtimes[key] - mtimeMs) < 1;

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
  const day = utcDay();
  const dailyLimit = Math.max(1, Number(config.checkpointBackfillDailyBudget) || 4000);
  const saved = bf.budget && bf.budget.date === day ? bf.budget : {};
  const budget = {
    date: day,
    messages: Math.max(0, Number(saved.messages) || 0),
    batches: Math.max(0, Number(saved.batches) || 0),
    limit: dailyLimit,
  };
  return { pending: candidates.length, examined, budgetExhausted: budget.messages >= dailyLimit, budget };
}

/** 空闲补扫：串行处理积压会话（默认 5 会话 × 40 条），每日 UTC 日历日 4000 条硬预算。 */
export async function runBackfill(config, ingestFn, opts = {}) {
  const root = opts.root ?? config.checkpointSessionRoot ?? SESSION_ROOT;
  const batchSize = Math.max(1, Math.min(80, Number(config.checkpointBatchSize) || 40));
  const maxPerRun = Math.max(1, Math.min(20, Number(config.checkpointBackfillSessions) || 5));
  const dailyLimit = Math.max(1, Number(config.checkpointBackfillDailyBudget) || 4000);
  const sp = statePath(config);
  const bp = backfillStatePath(config);
  const state = loadState(sp);
  const { candidates, examined, bf } = backfillCandidates(config, root);
  const day = utcDay();
  const saved = bf.budget && bf.budget.date === day ? bf.budget : {};
  const budget = {
    date: day,
    messages: Math.max(0, Number(saved.messages) || 0),
    batches: Math.max(0, Number(saved.batches) || 0),
    limit: dailyLimit,
  };
  const mtimes = bf.mtimes && typeof bf.mtimes === "object" ? { ...bf.mtimes } : {};
  const report = {
    sessions: examined, pending: candidates.length, ingested: 0, facts: 0, added: 0,
    skipped: 0, failures: [], budgetExhausted: budget.messages >= dailyLimit,
    budget: { ...budget },
  };
  if (report.budgetExhausted) return report;

  for (const c of candidates) {
    if (report.ingested + report.skipped >= maxPerRun) break;
    if (budget.messages >= dailyLimit) { report.budgetExhausted = true; break; }
    const watermark = state[c.key];
    let toIngest;
    if (watermark === undefined) {
      toIngest = c.parsed.messages.slice(-batchSize);
    } else {
      const fresh = c.parsed.messages.filter((m) => m.seq > watermark);
      toIngest = fresh.slice(0, batchSize);
    }
    const remaining = dailyLimit - budget.messages;
    const truncated = toIngest.length > remaining;
    if (truncated) toIngest = toIngest.slice(0, remaining);
    if (!toIngest.length) { report.budgetExhausted = true; break; }
    const newWatermark = toIngest[toIngest.length - 1].seq;
    const freshCount = watermark === undefined
      ? c.parsed.messages.length
      : c.parsed.messages.filter((m) => m.seq > watermark).length;
    try {
      const result = await ingestFn(
        toIngest.map((m) => ({ role: m.role, text: m.text })),
        c.key
      );
      if (result?.error) throw new Error(result.error);
      report.ingested++;
      report.facts += result?.extracted ?? 0;
      report.added += result?.added ?? 0;
      state[c.key] = newWatermark;
      atomicWriteJson(sp, state);
      budget.messages += toIngest.length;
      budget.batches += 1;
      // 仅当本批吃完了当前所有新消息才缓存 mtime；否则保留候选，下轮继续消化长尾。
      // 仅当本批吃完了当前所有新消息（或首次尾部采样已推到 maxSeq）才缓存 mtime。
      if (watermark === undefined || freshCount <= toIngest.length) mtimes[hashKey(c.key)] = c.mtimeMs;
      atomicWriteJson(bp, { budget, mtimes });
      if (truncated || budget.messages >= dailyLimit) {
        report.budgetExhausted = true;
        break;
      }
    } catch (error) {
      report.skipped++; // 失败不动 watermark / mtimes / 预算，下轮重试
      report.failures.push(String(error?.message ?? error));
    }
  }
  report.budget = { ...budget };
  return report;
}
