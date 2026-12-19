// 阶段45/46 回归：memory_add 输出符合宿主 output schema（warning 处理）。
// 宿主校验器规则：additionalProperties:false 要求所有 key 都在 properties 中声明；
// type 只接受单一字符串；undefined 的 key 在 tailViolations 仍被 Object.keys 检查 → 必须 delete。
import { readFileSync } from 'node:fs';

const SRC = new URL('../index.js', import.meta.url);

const src = readFileSync(SRC, 'utf8');
const addBlock = src.slice(src.indexOf('name: "memory_add"'), src.indexOf('name: "memory_search"'));
if (!/warning:\s*\{\s*type:\s*"string"\s*\}/.test(addBlock)) {
  console.error('FAIL: memory_add schema 未把 warning 声明为单一 string');
  process.exit(1);
}
if (!/delete copy\.warning/.test(src)) {
  console.error('FAIL: execute 未在 warning=null 时 delete 字段');
  process.exit(1);
}
console.log('STATIC_OK: warning schema=string + null-strip present');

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

const addSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    action: { type: 'string' }, id: { type: 'string' },
    similarity: { type: 'number' }, detail: { type: 'string' },
    evidence: { type: 'string' }, hits: { type: 'number' },
    warning: { type: 'string' }, error: { type: 'string' },
  },
};

const resultNullWarning = { action: 'added', id: 'abc123', similarity: 0.1, detail: 'new', evidence: 'strong', hits: 0 };
let v1 = validateSchemaValue(addSchema, resultNullWarning);
if (v1.length) { console.error('FAIL场景A: ' + v1.join('; ')); process.exit(1); }
console.log('SCENARIO_A_OK: warning=null 剥离后输出通过校验');

const resultWithWarning = { ...resultNullWarning, warning: '您的永久记忆即将达到上限…' };
let v2 = validateSchemaValue(addSchema, resultWithWarning);
if (v2.length) { console.error('FAIL场景B: ' + v2.join('; ')); process.exit(1); }
console.log('SCENARIO_B_OK: warning=string 保留时输出通过校验');

const resultBad = { ...resultNullWarning, warning: null };
let v3 = validateSchemaValue(addSchema, resultBad);
if (v3.length === 0) { console.error('FAIL场景C: 校验器应拒绝 warning=null 但未拒绝'); process.exit(1); }
console.log('SCENARIO_C_OK: 未修复时 warning=null 确实被拒绝 → 修复必要');

console.log('ALL_TESTS_PASS');
