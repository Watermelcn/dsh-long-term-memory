// 阶段49：memory_add 输出符合宿主 output schema（真实行为断言，不做源码文本匹配）。
// 宿主校验器规则：additionalProperties:false 要求所有 key 都在 properties 中声明；
// type 只接受单一字符串；undefined 的 key 在 tailViolations 仍被 Object.keys 检查 → 必须 delete。
import { apply, sanitizeToolResult } from '../index.js';

function validateSchemaValue(schema, value, path = 'output') {
  const violations = [];
  const types = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array', 'json']);
  function check(s, v, p) {
    const t = s.type;
    if (t === undefined) return;
    if (typeof t !== 'string' || !types.has(t)) { violations.push(`"${p}" invalid schema type`); return; }
    if (t === 'object') {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) { violations.push(`"${p}" must be an object`); return; }
      const props = s.properties ?? {};
      for (const k of Object.keys(v)) if (s.additionalProperties === false && !Object.hasOwn(props, k)) {
        violations.push(`"${k}" is not a declared property (additionalProperties: false)`);
      }
      for (const [k, child] of Object.entries(props)) if (Object.hasOwn(v, k)) check(child, v[k], `${p}.${k}`);
    } else if (t === 'array') {
      if (!Array.isArray(v)) { violations.push(`"${p}" must be an array`); return; }
      if (s.items) v.forEach((x, i) => check(s.items, x, `${p}[${i}]`));
    } else if (t === 'null') {
      if (v !== null) violations.push(`"${p}" must be null`);
    } else if (t === 'number' || t === 'integer') {
      if (typeof v !== 'number' || !Number.isFinite(v)) violations.push(`"${p}" must be a number`);
    } else if (t === 'json') {
      if (v === undefined) violations.push(`"${p}" must be a lossless JSON value`);
    } else if (typeof v !== t) {
      violations.push(`"${p}" must be a ${t}`);
    }
  }
  check(schema, value, path);
  return violations;
}

// 通过真实 apply() 注册路径拿到宿主收到的工具定义与 output schema。
const registered = [];
apply({
  inject: (_names, fn) => fn({
    tools: { register: (t) => { registered.push(t); return () => {}; } },
    effect: () => {},
  }),
  effect: () => {},
  on: () => {},
  get: () => undefined,
  webServer: { register: () => {} },
  logger: { info() {}, warn() {} },
}, {});

const addTool = registered.find((t) => t.name === 'memory_add');
if (!addTool?.output?.schema) { console.error('FAIL: apply() 未注册 memory_add output schema'); process.exit(1); }
const addSchema = addTool.output.schema;
if (addSchema.properties?.warning?.type !== 'string') {
  console.error('FAIL: memory_add output schema 未把 warning 声明为单一 string');
  process.exit(1);
}
console.log('SCHEMA_OK: apply() 注册的 memory_add.warning.type=string');

const base = { action: 'added', id: 'abc123', similarity: 0.1, detail: 'new', evidence: 'strong', hits: 0 };
const resultNullWarning = sanitizeToolResult({ ...base, warning: null });
let v1 = validateSchemaValue(addSchema, resultNullWarning);
if (v1.length || Object.hasOwn(resultNullWarning, 'warning')) {
  console.error('FAIL场景A: ' + (v1.join('; ') || 'warning 未剥离')); process.exit(1);
}
console.log('SCENARIO_A_OK: warning=null 经 sanitizeToolResult 剥离后通过校验');

const resultWithWarning = sanitizeToolResult({ ...base, warning: '您的永久记忆即将达到上限…' });
let v2 = validateSchemaValue(addSchema, resultWithWarning);
if (v2.length || resultWithWarning.warning === undefined) {
  console.error('FAIL场景B: ' + (v2.join('; ') || 'warning 被误删')); process.exit(1);
}
console.log('SCENARIO_B_OK: warning=string 保留时通过校验');

const resultBad = { ...base, warning: null };
let v3 = validateSchemaValue(addSchema, resultBad);
if (v3.length === 0) { console.error('FAIL场景C: 校验器应拒绝 warning=null 但未拒绝'); process.exit(1); }
console.log('SCENARIO_C_OK: 未修复时 warning=null 确实被拒绝 → 修复必要');

// 阶段87 M5：阶段85/86 新增的 ok / status 字段必须同时在注册 schema 中声明
const searchTool = registered.find((t) => t.name === 'memory_search');
const searchSchema = searchTool?.output?.schema;
if (addSchema.properties?.ok?.type !== 'boolean' || searchSchema?.properties?.status?.type !== 'string') {
  console.error('FAIL: output schema 未声明 ok / status'); process.exit(1);
}
const okAdd = sanitizeToolResult({ ok: true, action: 'added', id: 'abc123', similarity: 0.1,
  detail: 'new', evidence: 'weak', hits: 0, warning: null });
let v4 = validateSchemaValue(addSchema, okAdd);
if (v4.length) { console.error('FAIL场景D: ' + v4.join('; ')); process.exit(1); }
const blockedAdd = sanitizeToolResult({ ok: false, error: 'SENSITIVE_CONTENT_BLOCKED',
  action: 'blocked', detail: '禁写' });
let v5 = validateSchemaValue(addSchema, blockedAdd);
if (v5.length) { console.error('FAIL场景E: ' + v5.join('; ')); process.exit(1); }
for (const status of ['OK', 'EMPTY', 'BACKEND_UNAVAILABLE']) {
  const payload = sanitizeToolResult(status === 'OK'
    ? { status, found: true, hits: [{ id: 'abcdef12', content: 'x', score: 0.8,
        kind: 'project', updated_at: 0, evidence: 'weak', adopted: 0 }] }
    : { status, found: false, hits: [], note: '...',
        ...(status === 'BACKEND_UNAVAILABLE' ? { error: 'RuntimeError' } : {}) });
  const v = validateSchemaValue(searchSchema, payload);
  if (v.length) { console.error('FAIL场景F(' + status + '): ' + v.join('; ')); process.exit(1); }
}
console.log('SCHEMA_M5_OK: ok / status 与三分支均通过注册 schema');

// 阶段89 H1-a：memory_add / memory_search 不得向模型暴露 user_id 覆盖参数
if (Object.hasOwn(addTool?.parameters?.properties ?? {}, 'user_id')
    || Object.hasOwn(searchTool?.parameters?.properties ?? {}, 'user_id')) {
  console.error('FAIL: 工具声明仍暴露 user_id 覆盖参数'); process.exit(1);
}
console.log('SCHEMA_H1A_OK: user_id 不作为工具参数暴露');

console.log('ALL_TESTS_PASS');
