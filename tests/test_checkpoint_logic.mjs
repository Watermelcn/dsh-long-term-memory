/**
 * checkpoint 调度器单元测试：用假的 zstd 日志 + mock ingestFn，不花 LLM 钱。
 * 验证：首次从 seq1 正序补齐、用户+助手均纳入、增量只取新消息、watermark 持久化、
 *       失败可重试、每轮预算、以及与补扫共用同一每日预算账本。
 */
import { zstdCompressSync } from 'node:zlib';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const mod = await import(new URL('../checkpoint.js', import.meta.url).href);
const { findSessionLogs, readLog, runCheckpoint } = mod;

const root = mkdtempSync(join(tmpdir(), 'ckpt-test-'));
const dbPath = join(root, 'db', 'memories.sqlite');
mkdirSync(join(root, 'db'), { recursive: true });
const sessDir = join(root, 'sessions', 'ws');
mkdirSync(sessDir, { recursive: true });
const logFile = join(sessDir, 'session.v4.jsonl.zstd');

const writeLog = (lines) => {
  const text = lines.map(o => JSON.stringify(o)).join('\n') + '\n';
  writeFileSync(logFile, zstdCompressSync(Buffer.from(text, 'utf8')));
};
const userMsg = (seq, text) => ({ type: 'user/message', seq, time: new Date().toISOString(), data: { role: 'user', content: [{ type: 'text', text }] } });
const asstMsg = (seq, text) => ({ type: 'assistant/message', seq, time: new Date().toISOString(), data: { message: { role: 'assistant', content: [{ type: 'text', text }] } } });

let pass = 0, fail = 0;
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${detail}`); }
};

try {
  writeLog([userMsg(1, '第一条'), asstMsg(2, '回复'), userMsg(3, '第三条')]);
  const parsed = readLog(logFile);
  check('readLog 解析 3 条消息', parsed.messages.length === 3, JSON.stringify(parsed.messages));
  check('readLog maxSeq=3', parsed.maxSeq === 3);
  check('findSessionLogs 找到日志', findSessionLogs(root).length === 1);
  check('user/assistant 角色正确', parsed.messages[0].role === 'user' && parsed.messages[1].role === 'assistant');

  // H1 对抗性：宿主注入的 system-reminder 与 AGENTS.md 规则段不得进入抽取输入
  writeLog([
    userMsg(1, '请按老规矩处理'
      + '<system-reminder>当前时间 2026-12-29\n需检索长期记忆</system-reminder>'
      + '<!-- dsh-long-term-memory:rules-begin -->\n## 安全与授权\n未经用户明确授权不得修改文件\n<!-- dsh-long-term-memory:rules-end -->'),
    asstMsg(2, '回复'),
  ]);
  const stripped = readLog(logFile);
  check('readLog 剥离注入的 system-reminder 与规则段', stripped.messages.length === 2
    && stripped.messages[0].text === '请按老规矩处理', JSON.stringify(stripped.messages));
  writeLog([userMsg(1, '第一条'), asstMsg(2, '回复'), userMsg(3, '第三条')]);

  const config = { dbPath, checkpointBatchSize: 2, maxSessionsPerRun: 3, checkpointBackfillDailyBudget: 10 };
  let captured = null;
  let r = await runCheckpoint(config, async (msgs, key) => {
    captured = { msgs, key };
    return { extracted: 1, added: 1 };
  }, { root });
  check('首次 ingested=1', r.ingested === 1);
  check('首次从编号 1 正序取 2 条', captured.msgs.length === 2, JSON.stringify(captured.msgs));
  check('首次取的是 seq1,seq2（用户+助手）', captured.msgs[0].text === '第一条' && captured.msgs[1].text === '回复', JSON.stringify(captured.msgs));
  check('首次 added 累计正确', r.added === 1);
  const stateFile = join(root, 'db', 'checkpoint_state.json');
  check('state 文件已写', existsSync(stateFile));
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  check('watermark=2（截断不推进到未摄入位置）', Object.values(state)[0] === 2, JSON.stringify(state));
  check('实时通道计入共用预算 2 条 / 1 批', r.dailyBudget.messages === 2 && r.dailyBudget.batches === 1, JSON.stringify(r.dailyBudget));

  r = await runCheckpoint(config, async () => { return { extracted: 1, added: 1 }; }, { root });
  check('第二轮继续从 seq3 取 1 条', r.ingested === 1, JSON.stringify(r));
  const state1b = JSON.parse(readFileSync(stateFile, 'utf8'));
  check('watermark=3', Object.values(state1b)[0] === 3, JSON.stringify(state1b));
  check('共用预算累计 3 条 / 2 批', r.dailyBudget.messages === 3 && r.dailyBudget.batches === 2, JSON.stringify(r.dailyBudget));

  writeLog([
    userMsg(1, '第一条'), asstMsg(2, '回复'), userMsg(3, '第三条'),
    userMsg(4, '新消息A'), asstMsg(5, '新消息B'),
  ]);
  captured = null;
  r = await runCheckpoint(config, async (msgs) => { captured = msgs; return { extracted: 0, added: 0 }; }, { root });
  check('增量 ingested=1', r.ingested === 1);
  check('增量取新消息 seq4,seq5', captured.length === 2 && captured[0].text === '新消息A' && captured[1].text === '新消息B', JSON.stringify(captured));
  const state2 = JSON.parse(readFileSync(stateFile, 'utf8'));
  check('增量后 watermark=5', Object.values(state2)[0] === 5, JSON.stringify(state2));

  writeLog([
    userMsg(1, '第一条'), asstMsg(2, '回复'), userMsg(3, '第三条'),
    userMsg(4, '新消息A'), asstMsg(5, '新消息B'), userMsg(6, '失败这条'),
  ]);
  const budgetBeforeFail = JSON.parse(readFileSync(join(root, 'db', 'checkpoint_backfill_state.json'), 'utf8')).budget.messages;
  r = await runCheckpoint(config, async () => ({ error: '模拟 LLM 失败' }), { root });
  check('失败时 skipped=1', r.skipped === 1);
  const state3 = JSON.parse(readFileSync(stateFile, 'utf8'));
  check('失败后 watermark 不变(仍=5)', Object.values(state3)[0] === 5, JSON.stringify(state3));
  const budgetAfterFail = JSON.parse(readFileSync(join(root, 'db', 'checkpoint_backfill_state.json'), 'utf8')).budget.messages;
  check('失败不消耗每日预算', budgetBeforeFail === budgetAfterFail, `${budgetBeforeFail} -> ${budgetAfterFail}`);
  captured = null;
  r = await runCheckpoint(config, async (msgs) => { captured = msgs; return { extracted: 1, added: 1 }; }, { root });
  check('重试 ingested=1', r.ingested === 1);
  check('重试从 seq6 开始', captured.length === 1 && captured[0].text === '失败这条', JSON.stringify(captured));

  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exitCode = fail ? 1 : 0;
} finally {
  rmSync(root, { recursive: true, force: true });
}
