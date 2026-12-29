// 阶段92：验证「写入自动化」事件钩子真的接到 Cordis 事件总线上。
//
// 旧实现把 turn/end 当成 ctx 事件注册（宿主只在 'session/event' 的
// post-commit feed 里投递它），并把 'agent/status' 当成 (agent, status)
// 两个位置参数（宿主只给一个 payload { agent, status }）。两处都静默失效，
// 于是 noteActivity() 从不调用，空闲补扫无法按「最后一次活动」计时。
//
// 本测试用伪 ctx 驱动真实的 apply()，抓 ctx.on 注册的回调并喂真实形状的事件，
// 断言调度器真的重建了 180s 空闲计时 / 20s debounce 计时——行为断言，不读源码文本。
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;

const scheduled = [];
const intervalHandles = [];
globalThis.setTimeout = (fn, ms) => {
  const handle = { unref() {}, ms };
  scheduled.push({ fn, ms, handle });
  return handle;
};
globalThis.setInterval = (fn, ms) => {
  const handle = { unref() {}, ms };
  intervalHandles.push(handle);
  return handle;
};
globalThis.clearTimeout = () => {};
globalThis.clearInterval = () => {};

const listeners = new Map();
const registered = [];
const disposers = [];
const ctx = {
  get: () => null,
  fiber: { entry: { id: 'dsh-long-term-memory' } },
  config: {},
  webServer: {
    listenedPort: 64675,
    register(spec) { registered.push(spec); return () => {}; },
  },
  on(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
  effect(fn) {
    try {
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
      return dispose;
    } catch (e) {
      console.log('EFFECT_ERR=' + String(e?.message ?? e));
      return () => {};
    }
  },
  slots: { inject() {} },
  inject(names, fn) { try { fn(ctx); } catch {} },
  logger: { info() {}, warn() {}, error() {} },
};

const mod = await import(new URL('../index.js', import.meta.url).href);
try { mod.apply(ctx, {}); } catch (e) { console.log('APPLY_ERR=' + String(e?.message ?? e)); }

let allOk = true;
function check(name, ok, detail = '') {
  console.log(`${name}: ${ok ? 'PASS' : 'FAIL'}${detail ? ' ' + detail : ''}`);
  allOk = allOk && ok;
}
function delays() { return scheduled.map((s) => s.ms); }
function reset() { scheduled.length = 0; }

const sessionEvent = listeners.get('session/event');
const agentStatus = listeners.get('agent/status');
check('session_event_registered', typeof sessionEvent === 'function');
check('agent_status_registered', typeof agentStatus === 'function');
check('dead_turn_end_hook_removed', !listeners.has('turn/end'));
check('boot_arms_idle_timer', delays().includes(180000), 'delays=' + JSON.stringify(delays()));

if (typeof sessionEvent === 'function') {
  reset();
  sessionEvent(null, { type: 'step/end' });
  check('non_turn_end_session_event_ignored', delays().length === 0, 'delays=' + JSON.stringify(delays()));

  reset();
  sessionEvent(null, { type: 'turn/end' });
  const d = delays();
  check('turn_end_refreshes_idle_clock', d.includes(180000), 'delays=' + JSON.stringify(d));
  check('turn_end_schedules_debounce', d.includes(20000), 'delays=' + JSON.stringify(d));
}

if (typeof agentStatus === 'function') {
  reset();
  agentStatus({ agent: {}, status: 'running' });
  const d = delays();
  check('running_refreshes_idle_clock', d.includes(180000) && !d.includes(20000), 'delays=' + JSON.stringify(d));

  reset();
  agentStatus({ agent: {}, status: 'idle' });
  const d2 = delays();
  check('idle_schedules_debounce_only', d2.includes(20000) && !d2.includes(180000), 'delays=' + JSON.stringify(d2));

  reset();
  agentStatus({ agent: {} });
  check('unknown_status_ignored', delays().length === 0, 'delays=' + JSON.stringify(delays()));

  reset();
  agentStatus('running');
  check('legacy_two_arg_shape_ignored', delays().length === 0, 'delays=' + JSON.stringify(delays()));
}

// 清理：apply 注册的 effect disposer 会清掉假计时器句柄，避免影响后续测试进程。
for (const dispose of disposers.reverse()) { try { dispose(); } catch {} }
globalThis.setTimeout = realSetTimeout;
globalThis.setInterval = realSetInterval;
globalThis.clearTimeout = realClearTimeout;
globalThis.clearInterval = realClearInterval;

console.log('EVENT_WIRING: ' + (allOk ? 'ALL_PASS' : 'SOME_FAIL'));
process.exit(allOk ? 0 : 1);
