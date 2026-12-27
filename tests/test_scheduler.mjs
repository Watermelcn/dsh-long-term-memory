/**
 * 阶段90 L3：调度器级行为测试（假时钟 / 假 probe / 假 backfill，不调 LLM、不读真实日志）。
 * 覆盖 H1 空闲触发模型、L1 相位、M1 预算短路、M2 诊断字段、M3 锁释放补跑与状态形状。
 */
import assert from 'node:assert/strict';
import { createIdleBackfillScheduler, classifyStatus } from '../scheduler.js';

const fakeClock = () => {
  let t = 1_000_000;
  let tid = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimer(fn, ms) { const id = ++tid; timers.set(id, { fn, at: t + ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    unrefTimer() {},
    advance(ms) {
      const target = t + ms;
      for (let i = 0; i < 32; i++) {
        const due = [...timers.entries()].filter(([, x]) => x.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        t = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
      }
      t = target;
    },
  };
};

let pass = 0;
const check = (name, condOrFn) => {
  try { assert.ok(typeof condOrFn === 'function' ? condOrFn() : condOrFn); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { console.error(`  ✗ ${name}: ${e.stack?.split('\n').slice(0, 3).join(' | ') ?? e.message}`); process.exitCode = 1; }
};
const awaitTick = () => new Promise((r) => setImmediate(r));

// 1. 状态分类：空串 / 未知形状不得被当作活动刷新空闲计时
check('classifyStatus 只认已知形状，空串返回 unknown',
  classifyStatus('') === 'unknown' &&
  classifyStatus({}) === 'unknown' &&
  classifyStatus({ status: 'idle' }) === 'unknown' && // 宿主若用此形状，不误判为活动
  classifyStatus({ phase: 'idle' }) === 'idle' &&
  classifyStatus({ kind: 'done' }) === 'idle' &&
  classifyStatus('working') === 'active');

// 2. H1/L1：活动后单次 180s 延时触发，无 setInterval 相位漂移
{
  const c = fakeClock();
  let probeCalls = 0, backfillCalls = 0;
  let cfg = { autoIngest: true, checkpointBackfillIdleSeconds: 180 };
  const s = createIdleBackfillScheduler({
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, unrefTimer: c.unrefTimer,
    getConfig: () => cfg, getRunning: () => false,
    probe: () => { probeCalls++; return { pending: 1, examined: 10 }; },
    backfill: async () => { backfillCalls++; return { ingested: 1, added: 0, budget: { messages: 40, limit: 4000 } }; },
    state: {},
  });
  s.arm();
  c.advance(179_000);
  await awaitTick();
  check('空闲未满 180s 不触发', probeCalls === 0 && backfillCalls === 0);
  c.advance(1_000);
  await awaitTick();
  check('恰好 180s 触发一次', probeCalls === 1 && backfillCalls === 1, `probe=${probeCalls} backfill=${backfillCalls}`);
  for (let i = 0; i < 2; i++) { c.advance(180_000); await awaitTick(); }
  check('M1 持续空闲每 180s 复查一轮（共 3 轮）', probeCalls === 3 && backfillCalls === 3, `probe=${probeCalls} backfill=${backfillCalls}`);
  check('M2 成功态状态字段', s.getState().lastBackfill?.status === 'done' && s.getState().lastBackfillSkip === null);
}

// 3. 活动重置计时
{
  const c = fakeClock();
  let calls = 0;
  const cfg = { autoIngest: true, checkpointBackfillIdleSeconds: 180 };
  const s = createIdleBackfillScheduler({
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, unrefTimer: c.unrefTimer,
    getConfig: () => cfg, getRunning: () => false,
    probe: () => ({ pending: 1 }), backfill: async () => { calls++; return { ingested: 1 }; },
  });
  s.arm();
  c.advance(100_000);
  s.noteActivity();
  c.advance(100_000); // 距活动仅 100s，虽总时长 200s 也不得触发
  check('新活动重建计时器，旧计时不误触发', calls === 0);
  c.advance(80_000);
  check('新活动后满 180s 正常触发', calls === 1);
}

// 4. M1 预算耗尽在探测层短路，不调 backfill
{
  const c = fakeClock();
  let backfillCalls = 0;
  const cfg = { autoIngest: true, checkpointBackfillIdleSeconds: 180 };
  const s = createIdleBackfillScheduler({
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, unrefTimer: c.unrefTimer,
    getConfig: () => cfg, getRunning: () => false,
    probe: () => ({ pending: 5, examined: 118, budgetExhausted: true, budget: { messages: 4000, limit: 4000 } }),
    backfill: async () => { backfillCalls++; return { ingested: 0 }; },
  });
  await s.fire();
  check('预算耗尽不调用 backfill', backfillCalls === 0);
  check('M2 跳过原因=budget-exhausted', s.getState().lastBackfillSkip?.reason === 'budget-exhausted');
}

// 5. M3 锁占用不丢弃补扫机会，锁释放后补跑
{
  const c = fakeClock();
  let locked = true, backfillCalls = 0;
  const cfg = { autoIngest: true, checkpointBackfillIdleSeconds: 180 };
  const s = createIdleBackfillScheduler({
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, unrefTimer: c.unrefTimer,
    getConfig: () => cfg, getRunning: () => locked,
    probe: () => ({ pending: 2 }), backfill: async () => { backfillCalls++; return { ingested: 2 }; },
  });
  c.advance(180_000); // 空闲达标后 fire 才可能被锁挡住
  await s.fire();
  check('锁占用置待补扫标记并记录 running', s.getState().pendingAfterLock === true && s.getState().lastBackfillSkip?.reason === 'running');
  locked = false;
  const resumed = s.onLockReleased();
  check('锁释放后补跑一次', resumed === true && backfillCalls === 1 && s.getState().pendingAfterLock === false);
}

// 6. M2 无积压 / 关闭开关 / 异常状态
{
  const c = fakeClock();
  let cfg = { autoIngest: true, checkpointBackfillIdleSeconds: 180 };
  let boom = false;
  const s = createIdleBackfillScheduler({
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, unrefTimer: c.unrefTimer,
    getConfig: () => cfg, getRunning: () => false,
    probe: () => ({ pending: 0, examined: 118 }),
    backfill: async () => { if (boom) throw new Error('模拟桥接失败'); return { ingested: 1 }; },
  });
  await s.fire();
  check('无积压记录 no-pending', s.getState().lastBackfillSkip?.reason === 'no-pending');
  cfg = { ...cfg, autoIngest: false };
  await s.fire();
  check('开关关闭记录 disabled', s.getState().lastBackfillSkip?.reason === 'disabled');
  cfg = { ...cfg, autoIngest: true };
  s.dispose();
  check('dispose 后无挂起计时器', s.getState().armed === false);
}

// 7. L2：单会话 ingest 失败记在 failures 时，status 不得误报 done
{
  const c = fakeClock();
  const cfg = { autoIngest: true, checkpointBackfillIdleSeconds: 180 };
  const s = createIdleBackfillScheduler({
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, unrefTimer: c.unrefTimer,
    getConfig: () => cfg, getRunning: () => false,
    probe: () => ({ pending: 2 }),
    backfill: async () => ({ ingested: 1, skipped: 1, failures: ['模拟单会话失败'] }),
  });
  await s.fire();
  check('L2 部分失败 status=error 且带 failures 计数',
    s.getState().lastBackfill?.status === 'error' && s.getState().lastBackfill?.failures === 1);
  s.dispose();
}

console.log(`\nSCHEDULER: ${pass} 通过${process.exitCode ? '（有失败）' : ''}`);
