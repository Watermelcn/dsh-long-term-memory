/**
 * 阶段99：全链路诊断持久化回归。
 * 验证所有静默早退/失败路径都落盘 lastAttempt 与 failed，且只写固定错误码与脱敏摘要；
 * 读接口纯读；scheduler 跳过钩子可注入；watermark 与预算不被失败推进。
 */
import { zstdCompressSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mod = await import(new URL('../checkpoint.js', import.meta.url).href);
const { runCheckpoint, runBackfill, readLastAttempt, writeLastAttempt } = mod;
const schedMod = await import(new URL('../scheduler.js', import.meta.url).href);
const { createIdleBackfillScheduler } = schedMod;

const root = mkdtempSync(join(tmpdir(), 'diag-test-'));
const dbDir = join(root, 'db');
mkdirSync(dbDir, { recursive: true });
const sessDir = join(root, 'sessions', 'ws');
mkdirSync(sessDir, { recursive: true });
const logFile = join(sessDir, 'session.v4.jsonl.zstd');
const bp = join(dbDir, 'checkpoint_backfill_state.json');
const sp = join(dbDir, 'checkpoint_state.json');
const config = { dbPath: join(dbDir, 'memories.sqlite'), checkpointBatchSize: 2,
  maxSessionsPerRun: 3, checkpointBackfillDailyBudget: 10 };
const writeLog = (lines) => {
  const text = lines.map(o => JSON.stringify(o)).join('\n') + '\n';
  writeFileSync(logFile, zstdCompressSync(Buffer.from(text, 'utf8')));
};
const userMsg = (seq, text) => ({ type: 'user/message', seq,
  time: new Date().toISOString(), data: { role: 'user', content: [{ type: 'text', text }] } });
const raw = () => readFileSync(bp, 'utf8');
const obj = () => JSON.parse(raw());

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${detail}`); }
};

try {
  // 1. 空日志路径：maxSeq<0 也必须落盘，不留陈旧成功态
  writeLog([]);
  let r = await runCheckpoint(config, async () => ({ extracted: 1 }), { root });
  check('maxSeq<0 落盘 EMPTY_LOG', obj().lastAttempt?.errorCode === 'EMPTY_LOG' && obj().lastAttempt?.status === 'skipped', raw());

  // 2. 真实 ingest 失败：attempts 增长 + 固定错误码 + failed 记录 + 脱敏
  writeLog([userMsg(1, '第一条'), userMsg(2, '第二条')]);
  r = await runCheckpoint(config, async () => {
    throw new Error('LLM_UNAVAILABLE: https://example.com/secret?apikey=MYKEY12345678 ' + logFile);
  }, { root });
  const a1 = obj().lastAttempt;
  check('catch 落盘 status=error', a1?.status === 'error' && a1?.reason === 'ingest-failed', raw());
  check('catch 落盘固定错误码', a1?.errorCode === 'LLM_UNAVAILABLE', raw());
  check('attempts 累计增长', a1?.attempts === 1 && r.attempts === 1, raw());
  check('failed 按 hash 记录错误码', Object.values(obj().failed || {})[0]?.errorCode === 'LLM_UNAVAILABLE', raw());
  check('脱敏：不含 URL / 路径 / 凭据', !/example\.com|MYKEY12345678|diag-test-/.test(raw()), raw());
  check('失败不推进 watermark', !existsSync(sp) || !readFileSync(sp, 'utf8').includes('ws/'), existsSync(sp) ? readFileSync(sp, 'utf8') : 'no state file');
  check('失败不消耗预算', obj().budget.messages === 0, raw());

  // 3. 成功路径覆盖 errorCode，attempts 继续累计
  r = await runCheckpoint(config, async () => ({ extracted: 0, added: 0 }), { root });
  const a2 = obj().lastAttempt;
  check('成功后 status=done 且 errorCode=null', a2?.status === 'done' && a2?.errorCode === null && a2?.reason === null, raw());
  check('成功保留累计 attempts', a2?.attempts === 2, raw());

  // 4. readLog 返回 null（坏帧）落盘 READ_LOG_ERROR
  writeFileSync(logFile, Buffer.from('not-a-zstd-frame'));
  await runCheckpoint(config, async () => ({ extracted: 0 }), { root });
  check('坏帧落盘 READ_LOG_ERROR', obj().lastAttempt?.errorCode === 'READ_LOG_ERROR', raw());

  // 5. 早退写入不覆盖预算/failed 字段
  writeLastAttempt(config, { status: 'skipped', reason: 'running', errorCode: 'RUNNING', source: 'runtime' });
  check('writeLastAttempt 不覆盖 budget/failed', obj().budget.messages === 2 &&
    Object.keys(obj().failed || {}).length === 1 && obj().lastAttempt?.errorCode === 'RUNNING', raw());
  const diag = readLastAttempt(config);
  check('readLastAttempt 纯读返回诊断', diag.lastAttempt?.errorCode === 'RUNNING' &&
    Object.keys(diag.failed).length === 1, JSON.stringify(diag));

  // 6. runBackfill 失败路径同样落盘
  writeFileSync(logFile, zstdCompressSync(Buffer.from(
    [userMsg(1, '第一条'), userMsg(2, '第二条'), userMsg(3, '补扫一条')].map(o => JSON.stringify(o)).join('\n') + '\n', 'utf8')));
  await runBackfill(config, async () => {
    throw new Error('LLM_PARSE_ERROR');
  }, { root });
  check('runBackfill catch 落盘固定错误码', obj().lastAttempt?.errorCode === 'LLM_PARSE_ERROR' &&
    obj().lastAttempt?.source === 'backfill', raw());
  check('runBackfill attempts 累计', obj().lastAttempt?.attempts === 3, raw());

  // 7. scheduler 跳过钩子由宿主注入，单测无钩子不落盘
  const before = obj().lastAttempt?.errorCode;
  const skipped = [];
  let fireTimer = null;
  let enabled = true;
  const s = createIdleBackfillScheduler({
    setTimer: (fn) => { fireTimer = fn; return {}; },
    clearTimer: () => {},
    unrefTimer: () => {},
    getConfig: () => ({ autoIngest: enabled, checkpointBackfillIdleSeconds: 180 }),
    getRunning: () => false,
    probe: () => ({ pending: 0 }),
    backfill: async () => ({ ingested: 0 }),
    persistSkip: (reason) => { skipped.push(reason); writeLastAttempt(config, { status: 'skipped', reason, errorCode: 'DISABLED', source: 'scheduler' }); },
  });
  s.arm();
  enabled = false; // 开关在定时器排队期间关闭
  await fireTimer?.();
  check('persistSkip 钩子被调用并落盘', skipped.includes('disabled') &&
    obj().lastAttempt?.errorCode === 'DISABLED' && before === 'LLM_PARSE_ERROR', raw());
  s.dispose();

  // 8. 真实桥接返回形状：message 为固定码、llmError 为异常类名，固定码优先
  writeLog([userMsg(1, '第一条'), userMsg(2, '第二条'), userMsg(3, '第三条')]);
  await runCheckpoint(config, async () => ({ error: 'LLM_UNAVAILABLE', llmError: 'RuntimeError' }), { root });
  const a3 = obj().lastAttempt;
  check('真实形状：固定码优先于 RuntimeError', a3?.errorCode === 'LLM_UNAVAILABLE' &&
    a3?.errorSummary?.startsWith('LLM_UNAVAILABLE') && a3?.errorSummary?.includes('RuntimeError'), raw());
  check('真实形状：failed 记录固定码', Object.values(obj().failed || {}).some(v => v.errorCode === 'LLM_UNAVAILABLE'), raw());

  // 9. error → no-pending 早退必须清空上一轮 errorSummary
  await runCheckpoint(config, async () => ({ extracted: 1, added: 0 }), { root });
  writeLastAttempt(config, { status: 'error', errorCode: 'LLM_UNAVAILABLE', errorSummary: 'RuntimeError' });
  await runCheckpoint(config, async () => ({ extracted: 0 }), { root });
  check('error→no-pending 清空 errorSummary', obj().lastAttempt?.status === 'skipped' &&
    obj().lastAttempt?.errorCode === 'NO_PENDING' && obj().lastAttempt?.errorSummary === null, raw());

  // 10. runBackfill 真实形状固定码优先 + writeLastAttempt 非 error 兜底清空
  writeLog([userMsg(1, '第一条'), userMsg(2, '第二条'), userMsg(3, '第三条'), userMsg(4, '补扫一条')]);
  await runBackfill(config, async () => ({ error: 'LLM_BRIDGE_ERROR', llmError: 'RuntimeError' }), { root });
  check('runBackfill 真实形状固定码优先', obj().lastAttempt?.errorCode === 'LLM_BRIDGE_ERROR' &&
    obj().lastAttempt?.errorSummary?.startsWith('LLM_BRIDGE_ERROR'), raw());
  writeLastAttempt(config, { status: 'error', errorCode: 'LLM_UNAVAILABLE', errorSummary: 'RuntimeError' });
  writeLastAttempt(config, { status: 'skipped', reason: 'no-pending', errorCode: 'NO_PENDING' });
  check('writeLastAttempt 非 error 兜底清空摘要', obj().lastAttempt?.errorSummary === null, raw());

  // 11. 陈旧 failed 键（>24h）在写入与只读汇总时均按 TTL 清理，避免误读为持续失败
  const stale = obj();
  stale.failed = {
    'deadbeefdeadbeef': { attempts: 48, errorCode: 'LLM_BRIDGE_ERROR', at: Date.now() - 25 * 3600 * 1000 },
    'cafebabecafebabe': { attempts: 1, errorCode: 'LLM_BRIDGE_STREAM_ERROR', at: Date.now() },
  };
  writeFileSync(bp, JSON.stringify(stale));
  writeLastAttempt(config, { status: 'done', reason: null, errorCode: null, errorSummary: null });
  check('陈旧 failed 键按 24h TTL 清理', Object.keys(obj().failed || {}).join(',') === 'cafebabecafebabe', raw());
  check('只读汇总同样隐藏陈旧 failed 键', Object.keys(readLastAttempt(config).failed).join(',') === 'cafebabecafebabe');

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
} finally {
  rmSync(root, { recursive: true, force: true });
}
