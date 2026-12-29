/**
 * 阶段78：空闲补扫（积压探测 / 5×40 / UTC 每日预算 / 独立脱敏游标）行为测试。
 * 全部使用假 zstd 日志与 mock ingestFn，不调用 LLM。
 */
import { zstdCompressSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { probePending, runBackfill } = await import(new URL('../checkpoint.js', import.meta.url).href);

const root = mkdtempSync(join(tmpdir(), 'backfill-test-'));
const dbPath = join(root, 'db', 'memories.sqlite');
const stateFile = join(root, 'db', 'checkpoint_state.json');
const backfillFile = join(root, 'db', 'checkpoint_backfill_state.json');
mkdirSync(join(root, 'db'), { recursive: true });

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${detail}`); }
};
const userMsg = (seq, text) => ({ type: 'user/message', seq, data: { role: 'user', content: [{ type: 'text', text }] } });
const asstMsg = (seq, text) => ({ type: 'assistant/message', seq, data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } });
const writeSession = (dir, count, startSeq = 1) => {
  mkdirSync(dir, { recursive: true });
  const lines = [];
  for (let i = 0; i < count; i++) {
    const seq = startSeq + i;
    lines.push(seq % 2 ? userMsg(seq, `u${seq}`) : asstMsg(seq, `a${seq}`));
  }
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, zstdCompressSync(Buffer.from(lines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8')));
  return file;
};
const cfg = { dbPath, checkpointBatchSize: 40, checkpointBackfillSessions: 5, checkpointBackfillDailyBudget: 4000 };

try {
  const files = [];
  for (let i = 0; i < 7; i++) {
    files.push(writeSession(join(root, 'sessions', `s${i}`), 60));
    utimesSync(files[i], new Date(1700000000000 + i * 1000), new Date(1700000000000 + i * 1000));
  }
  check('probePending 发现 7 个待处理会话', probePending(cfg, { root }).pending === 7);

const calls = [];
  const ingest = async (msgs, key) => { calls.push({ n: msgs.length, key, roles: msgs.map((m) => m.role) }); return { extracted: 1, added: 1 }; };
  let r = await runBackfill(cfg, ingest, { root });
  check('首轮按 5 会话上限摄入 5 个', r.ingested === 5 && calls.length === 5, JSON.stringify(r));
  check('每会话从 seq1 正序取 40 条（用户+助手）', calls.every((c) => c.n === 40 && c.roles.every((role) => role === 'user' || role === 'assistant')), JSON.stringify(calls.map((c) => c.n)));
  check('预算=200 条 / 5 批', r.dailyBudget.messages === 200 && r.dailyBudget.batches === 5, JSON.stringify(r.dailyBudget));
  check('5 个会话 watermark=40，仍待续扫', probePending(cfg, { root }).pending === 7, JSON.stringify(probePending(cfg, { root })));

  calls.length = 0;
  r = await runBackfill(cfg, ingest, { root });
  check('次轮续扫 5 个会话的 seq41-60', r.ingested === 5 && calls.length === 5 && calls.every((c) => c.n === 20), JSON.stringify(calls.map((c) => c.n)));
  check('累计预算=300 条 / 10 批', r.dailyBudget.messages === 300 && r.dailyBudget.batches === 10, JSON.stringify(r.dailyBudget));
  check('probePending 剩 2 个未扫会话', probePending(cfg, { root }).pending === 2);

  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  check('checkpoint_state.json 顶层不含元数据', Object.keys(state).length === 5 && Object.values(state).every((v) => typeof v === 'number'), JSON.stringify(Object.keys(state)));
  const bf = JSON.parse(readFileSync(backfillFile, 'utf8'));
  check('脱敏游标仅含 hash 键与数值', Object.keys(bf.mtimes).length === 5 && Object.keys(bf.mtimes).every((k) => /^[0-9a-f]{16}$/.test(k)), JSON.stringify(bf.mtimes));
  const rawBf = readFileSync(backfillFile, 'utf8');
  check('脱敏游标不含路径/会话 id', !rawBf.includes('s0') && !rawBf.includes('sessions'), rawBf);

  calls.length = 0;
  r = await runBackfill(cfg, ingest, { root });
  check('第三轮开始从 seq1 正序扫剩余 2 个会话', r.ingested === 2 && calls.length === 2 && calls.every((c) => c.n === 40), JSON.stringify(calls.map((c) => c.n)));
  r = await runBackfill(cfg, ingest, { root });
  check('第四轮续扫 2 个会话的 seq41-60', r.ingested === 2 && r.dailyBudget.messages === 420 && r.dailyBudget.batches === 14, JSON.stringify(r.dailyBudget));
  check('积压清零', probePending(cfg, { root }).pending === 0);

  // 预算硬上限、M1 截断不推进 watermark 与跨日重置
  const root2 = mkdtempSync(join(tmpdir(), 'backfill-budget-'));
  const cfg2 = { ...cfg, dbPath: join(root2, 'db', 'memories.sqlite'), checkpointBackfillDailyBudget: 50 };
  mkdirSync(join(root2, 'db'), { recursive: true });
  const bigDir = join(root2, 'sessions', 'big');
  mkdirSync(bigDir, { recursive: true });
  const bigLines = [];
  for (let seq = 1; seq <= 100; seq++) bigLines.push(userMsg(seq, `u${seq}`));
  writeFileSync(join(bigDir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(bigLines.map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8')));
  const bigKey = join('sessions', 'big', 'session.v4.jsonl.zstd');
  writeFileSync(join(root2, 'db', 'checkpoint_state.json'), JSON.stringify({ [bigKey]: 0 }, null, 2), 'utf8');
  let r2 = await runBackfill(cfg2, async () => ({ extracted: 1, added: 1 }), { root: root2 });
  check('预算 50：首轮摄入 40 条', r2.ingested === 1 && r2.dailyBudget.messages === 40, JSON.stringify(r2.dailyBudget));
  r2 = await runBackfill(cfg2, async (msgs) => { check('截断只取剩余 10 条', msgs.length === 10); return { extracted: 1, added: 0 }; }, { root: root2 });
  check('预算截断并标记耗尽', r2.ingested === 1 && r2.dailyBudget.messages === 50 && r2.budgetExhausted === true, JSON.stringify(r2));
  check('M1 截断时 watermark 只到已摄入 seq50', JSON.parse(readFileSync(join(root2, 'db', 'checkpoint_state.json'), 'utf8'))[bigKey] === 50);
  check('M1 截断批次不缓存 mtime', Object.keys(JSON.parse(readFileSync(join(root2, 'db', 'checkpoint_backfill_state.json'), 'utf8')).mtimes).length === 0);
  r2 = await runBackfill(cfg2, async () => { throw new Error('预算耗尽不该调 LLM'); }, { root: root2 });
  check('耗尽后不再触发 ingest', r2.ingested === 0 && r2.budgetExhausted === true);
  const bp2 = join(root2, 'db', 'checkpoint_backfill_state.json');
  const bf2 = JSON.parse(readFileSync(bp2, 'utf8'));
  bf2.budget.date = '2020-01-01'; // 模拟 UTC 跨日
  writeFileSync(bp2, JSON.stringify(bf2, null, 2), 'utf8');
  r2 = await runBackfill(cfg2, async (msgs) => ({ extracted: 1, added: msgs.length }), { root: root2 });
  check('UTC 跨日后预算重置并继续摄入 40 条', r2.dailyBudget.date === new Date().toISOString().slice(0, 10) && r2.ingested === 1 && r2.dailyBudget.messages === 40, JSON.stringify(r2.dailyBudget));
  rmSync(root2, { recursive: true, force: true });

  // 失败不推进游标/预算
  const root3 = mkdtempSync(join(tmpdir(), 'backfill-fail-'));
  const cfg3 = { ...cfg, dbPath: join(root3, 'db', 'memories.sqlite') };
  mkdirSync(join(root3, 'db'), { recursive: true });
  writeSession(join(root3, 'sessions', 'f'), 20);
  let r3 = await runBackfill(cfg3, async () => ({ error: '模拟 LLM 失败' }), { root: root3 });
  check('失败 skipped=1 且预算为 0', r3.skipped === 1 && r3.dailyBudget.messages === 0, JSON.stringify(r3));
  check('失败后仍有积压', probePending(cfg3, { root: root3 }).pending === 1);
  r3 = await runBackfill(cfg3, async () => ({ extracted: 1, added: 1 }), { root: root3 });
  check('重试成功', r3.ingested === 1 && r3.dailyBudget.messages === 20, JSON.stringify(r3.dailyBudget));
  check('补扫状态文件已生成', existsSync(join(root3, 'db', 'checkpoint_backfill_state.json')));
  rmSync(root3, { recursive: true, force: true });

  // 阶段90 M1/M3：探测感知预算耗尽；补扫按 mtime 正序（与实时 tick 倒序分工）
  const root4 = mkdtempSync(join(tmpdir(), 'backfill-order-'));
  const cfg4 = { ...cfg, dbPath: join(root4, 'db', 'memories.sqlite'), checkpointBackfillDailyBudget: 40 };
  mkdirSync(join(root4, 'db'), { recursive: true });
  for (let i = 0; i < 3; i++) {
    const f = writeSession(join(root4, 'sessions', `o${i}`), 20);
    utimesSync(f, new Date(1700000000000 + i * 1000), new Date(1700000000000 + i * 1000));
  }
  const p4 = probePending(cfg4, { root: root4 });
  check('M1 探测返回 budgetExhausted=false', p4.pending === 3 && p4.budgetExhausted === false);
  const orderCalls = [];
  const r4 = await runBackfill(cfg4, async (msgs, key) => { orderCalls.push(key); return { extracted: 1, added: 1 }; }, { root: root4 });
  check('M3 按 mtime 正序补扫最旧会话', orderCalls.length === 2 && orderCalls[0].includes('o0') && orderCalls[1].includes('o1'), JSON.stringify(orderCalls));
  const bp4 = join(root4, 'db', 'checkpoint_backfill_state.json');
  const bf4 = JSON.parse(readFileSync(bp4, 'utf8'));
  bf4.budget.messages = 40;
  writeFileSync(bp4, JSON.stringify(bf4, null, 2), 'utf8');
  const p4b = probePending(cfg4, { root: root4 });
  check('M1 预算耗尽在探测层短路', p4b.budgetExhausted === true && p4b.pending >= 1);
  rmSync(root4, { recursive: true, force: true });

  // 阶段102：零抽取口径与实时通道统一（直接推进游标）；失败轮换与脱敏错误码透出保持
  const root5 = mkdtempSync(join(tmpdir(), 'backfill-resilience-'));
  const cfg5 = { ...cfg, dbPath: join(root5, 'db', 'memories.sqlite'), checkpointBackfillSessions: 2 };
  mkdirSync(join(root5, 'db'), { recursive: true });
  writeSession(join(root5, 'sessions', 'bad'), 20);
  writeSession(join(root5, 'sessions', 'good'), 20);
  const r5a = await runBackfill(cfg5, async (msgs, key) => {
    if (key.includes('bad')) {
      const err = new Error('LLM_UNAVAILABLE');
      err.llmError = 'LLM_BRIDGE_ERROR';
      throw err;
    }
    return { extracted: 0, added: 0 };
  }, { root: root5 });
  check('M2 单个失败会话不阻断其余会话', r5a.ingested === 1 && r5a.skipped === 1, JSON.stringify(r5a));
  check('M2 失败键仅 hash 且 llmError 透出', r5a.failedKeys.every((k) => /^[0-9a-f]{16}$/.test(k)) && r5a.llmErrors.includes('LLM_BRIDGE_ERROR'), JSON.stringify(r5a));
  check('M3 failures 含脱敏错误码', r5a.failures.some((f) => f.includes('LLM_BRIDGE_ERROR')), JSON.stringify(r5a.failures));
  const st5 = join(root5, 'db', 'checkpoint_state.json');
  const readState5 = () => existsSync(st5) ? JSON.parse(readFileSync(st5, 'utf8')) : {};
  check('零抽取首次即推进 watermark（与实时通道一致）', Object.keys(readState5()).length === 1, readFileSync(st5, 'utf8'));
  check('零抽取仍计入预算与批数', JSON.parse(readFileSync(join(root5, 'db', 'checkpoint_backfill_state.json'), 'utf8')).budget.batches === 1);
  check('统一成绩单形状 maxSessions/dailyBudget', typeof r5a.maxSessions === 'number' && typeof r5a.dailyBudget === 'object' && r5a.budget === undefined, JSON.stringify(r5a));
  rmSync(root5, { recursive: true, force: true });

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
} finally {
  rmSync(root, { recursive: true, force: true });
}
