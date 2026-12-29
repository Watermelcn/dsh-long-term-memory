// 阶段47：串行跑所有关键回归。宿主 node ≥18（本机实测 v24.22.3）。
// 口径说明：这里是 27 项关键行为回归（覆盖 H1/H2/M1-M4/L1 与阶段78 空闲补扫、阶段83 抽取校验、阶段85 写入语义、阶段86 召回语义等防护与回归点），
// 不是逐文件代码覆盖率统计；未列入本清单的文件不代表已由覆盖率工具验证。
// .py 测试用 python 解释器，其余用当前 node。
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const tests = [
  'test_checkpoint_logic.mjs',
  'test_delete_guard.mjs',
  'test_restore_guard.mjs',
  'test_warning_schema.mjs',
  'test_client_render.mjs',
  'test_permanent_limit_ui.mjs',
  'test_restore_logic.py',
  'test_search_observability.py',
  'test_permanent_limit_store.py',
  'test_rules_backup.py',
  'test_cli_path.mjs',
  'test_backfill.mjs',
  'test_ttl_30d.py',
  'test_extract_facts.py',
  'test_write_semantics.py',
  'test_recall_semantics.py',
  'test_recall_guards.py',
  'test_ingest_duplicate_no_touch.py',
  'test_scheduler.mjs',
  'test_same_origin.mjs',
  'test_event_wiring.mjs',
  'test_llm_model_choice.mjs',
  'test_route_disposal.mjs',
  'test_host_bridge_contract.mjs',
  'test_diag_persistence.mjs',
  'test_bridge_error_codes.mjs',
  'test_bridge_error_codes.py',
];
let failed = 0;
for (const t of tests) {
  console.log('\n=== ' + t + ' ===');
  const isPy = t.endsWith('.py');
  const cmd = isPy ? (process.env.PYTHON || 'python') : process.execPath;
  const r = spawnSync(cmd, [join(here, t)], { stdio: 'inherit' });
  if (r.status !== 0) { failed++; console.log('FAILED: ' + t); }
}
console.log('\n汇总: ' + (tests.length - failed) + '/' + tests.length + ' 通过');
process.exit(failed ? 1 : 0);
