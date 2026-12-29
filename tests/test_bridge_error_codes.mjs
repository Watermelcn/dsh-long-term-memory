// 阶段101：桥接路由 catch 只透出白名单 e.code，未知/带 URL 的码不得回传。
import { bridgeErrorCode } from '../index.js'

let pass = 0, fail = 0
const check = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name} ${detail}`) }
}

for (const code of ['NO_LLM_SERVICE', 'UNAUTHORIZED', 'ABORTED', 'STREAM_ERROR', 'RATE_LIMITED']) {
  check(`白名单透出 ${code}`, bridgeErrorCode(code) === code)
}
for (const code of [null, undefined, 401, 'ECONNRESET', 'https://evil.example/leak', 'NO_LLM_SERVICE:secret']) {
  check(`非白名单拒绝 ${String(code)}`, bridgeErrorCode(code) === null)
}

console.log(`BRIDGE_ERROR_CODES_JS: ${pass}/${pass + fail}`)
if (fail) process.exit(1)
