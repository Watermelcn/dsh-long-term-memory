// 阶段96 H1：真实 Python extract_facts() → 真实 Node 桥接 handler 的跨进程契约测试。
// 不经 mock 替换 _chat_host / hostBridgeMaxTokens；任何一侧键名回退都会让本测试变红。
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const require = createRequire(import.meta.url)
const cp = require('node:child_process')
const { promisify } = require('node:util')
const origExecFile = cp.execFile
let capturedEnv = null
cp.execFile = function (file, args, options, callback) {
  if (options?.env?.MEMORY_LLM_BRIDGE_TOKEN) capturedEnv = options.env
  return origExecFile.call(this, file, args, options, callback)
}
cp.execFile[promisify.custom] = function (file, args, options) {
  return new Promise((resolve, reject) => {
    cp.execFile(file, args, options, (err, stdout, stderr) => {
      if (err) reject(err)
      else resolve({ stdout, stderr })
    })
  })
}

const FACT = {
  kind: 'lesson',
  subject: '桥接输出预算键名',
  action_or_state: '统一为 maxTokens',
  reasoning_or_cause: '两端键名错配会回落到 64 tokens',
  identifiers: ['maxTokens'],
  discardable_noise: [],
}
const streamCalls = []
const llm = {
  async listModels() { return [] },
  async isModelInCatalog() { return true },
  async *stream(options) {
    streamCalls.push(options)
    yield { type: 'text-delta', text: JSON.stringify([FACT]) }
  },
}
const liveCfg = {
  autoIngest: true, permanentLimit: 50, llmBackend: 'host', llmModel: 'hy4.1-flash-paid',
  llmExtractMaxTokens: 2500, llmMergeMaxTokens: 600,
}
const registered = []
const editor = {
  async edit(entry, fn) { Object.assign(liveCfg, fn(liveCfg)) },
}
const ctx = {
  get: (name) => (name === 'configEditor' ? editor : name === 'llm' ? llm : null),
  fiber: { entry: { id: 'dsh-long-term-memory' } },
  config: liveCfg,
  webServer: { listenedPort: 64675, register(spec) { registered.push(spec); return () => {} } },
  on() {},
  effect(fn) { try { fn() } catch {} },
  slots: { inject() {} },
  inject(names, fn) { try { fn(ctx) } catch {} },
  logger: { info() {}, warn() {}, error() {} },
}

const mod = await import(new URL('../index.js', import.meta.url).href)
try { mod.apply(ctx, liveCfg) } catch {}
const bridge = registered.find((r) => r.path === '/plugins/long-term-memory/llm')
if (!bridge) { console.log('BRIDGE_NOT_REGISTERED'); process.exit(2) }
// GET status 触发 callCli，借 execFile spy 捕获本进程 BRIDGE_TOKEN（不回显）。
const statusRoute = registered.find((r) => r.path === '/plugins/long-term-memory/status')
if (statusRoute) {
  const req = Readable.from([])
  req.method = 'GET'
  req.url = '/plugins/long-term-memory/status'
  req.headers = { origin: 'http://127.0.0.1:64675' }
  const res = { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
  try { await statusRoute.handler(req, res) } catch {}
}
const token = capturedEnv?.MEMORY_LLM_BRIDGE_TOKEN
if (!token) { console.log('BRIDGE_TOKEN_NOT_CAPTURED'); process.exit(2) }

const server = createServer((req, res) => {
  bridge.handler(req, res).catch((e) => console.log('BRIDGE_HANDLER_ERR=' + String(e)))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()

const py = `
import json, os, sys
sys.path.insert(0, ${JSON.stringify(join(root, "python"))})
import llm_client
facts = llm_client.extract_facts([{"role": "user", "text": "统一用 maxTokens"}])
print(json.dumps({"facts": facts, "llmError": llm_client.last_llm_error()}, ensure_ascii=True))
`
const env = {
  ...process.env,
  MEMORY_LLM_BACKEND: 'host',
  MEMORY_LLM_BRIDGE_URL: `http://127.0.0.1:${port}/plugins/long-term-memory/llm`,
  MEMORY_LLM_BRIDGE_TOKEN: token,
  MEMORY_LLM_MODEL: 'hy4.1-flash-paid',
  MEMORY_LLM_EXTRACT_MAX_TOKENS: '2500',
}
// 必须异步等子进程：spawnSync 会阻塞 Node 事件循环，导致同进程 HTTP 桥接无法响应。
const res = await new Promise((resolve) => {
  const child = cp.spawn(process.env.PYTHON || 'python', ['-c', py], { env })
  let stdout = '', stderr = ''
  child.stdout.on('data', (c) => { stdout += c })
  child.stderr.on('data', (c) => { stderr += c })
  child.on('close', (status) => resolve({ status, stdout, stderr }))
})
server.close()

let ok = true
const check = (name, cond, detail = '') => {
  console.log(`${name}: ${cond ? 'PASS' : 'FAIL'}${detail ? ' ' + detail : ''}`)
  ok = ok && Boolean(cond)
}
check('python_exit_zero', res.status === 0, `status=${res.status} stderr=${String(res.stderr || '').slice(-600)}`)
let parsed = {}
try { parsed = JSON.parse(String(res.stdout || '{}')) } catch {}
check('stream_received_maxTokens_2500', streamCalls.length === 1 && streamCalls[0].maxTokens === 2500,
  'calls=' + JSON.stringify(streamCalls.map((c) => c.maxTokens)))
check('extract_facts_survived_roundtrip', Array.isArray(parsed.facts) && parsed.facts.length === 1 &&
  parsed.facts[0].content.includes('maxTokens') && parsed.llmError === null,
  'stdout=' + String(res.stdout || '').slice(0, 300))
check('bridge_helper_compat_legacy_key', mod.hostBridgeMaxTokens({ max_tokens: 600 }) === 600 &&
  mod.hostBridgeMaxTokens({ maxTokens: 2500, max_tokens: 64 }) === 2500)

console.log('HOST_BRIDGE_CONTRACT_SUMMARY=' + (ok ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(ok ? 0 : 1)
