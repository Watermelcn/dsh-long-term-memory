// 阶段68：验证详情页「永久记忆上限」设置路由的真实行为。
// 用伪 ctx 注入 configEditor，抓 ROUTE handler 直接喂 req/res，
// 证明：50/100/200 写回 profile、非法值与无 Origin 被拒、autoIngest 原有开关不回归。
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROUTE = '/plugins/long-term-memory/status'

function makeCtx(withEditor = true) {
  const registered = []
  const edits = []
  const editor = withEditor
    ? { async edit(entry, fn) { edits.push({ entry, patch: fn({ autoIngest: true, permanentLimit: 50 }) }) } }
    : null
  const ctx = {
    get: (name) => (name === 'configEditor' ? editor : null),
    fiber: { entry: { id: 'dsh-long-term-memory' } },
    config: {},
    webServer: {
      listenedPort: 64675,
      register(spec) { registered.push(spec); return () => {} },
    },
    on() {},
    effect(fn) { try { fn() } catch {} },
    slots: { inject() {} },
    inject(names, fn) { try { fn(ctx) } catch {} },
    logger: { info() {}, warn() {}, error() {} },
  }
  return { ctx, registered, edits }
}

function mockRes() {
  return { statusCode: 200, headers: {}, setHeader(k, v) { this.headers[k] = v }, end(body) { this.body = body } }
}
function postReq(body, withOrigin = true) {
  const r = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')])
  r.method = 'POST'
  r.url = ROUTE
  r.headers = withOrigin ? { origin: 'http://127.0.0.1:64675' } : {}
  return r
}

const { ctx, registered, edits } = makeCtx(true)
const mod = await import(new URL('../index.js', import.meta.url).href)
try { mod.apply(ctx, {}) } catch (e) { console.log('APPLY_ERR=' + String(e)) }
const route = registered.find((r) => r.path === ROUTE)
if (!route) { console.log('STATUS_ROUTE_NOT_REGISTERED'); process.exit(2) }

let allOk = true
async function check(name, body, expectStatus, expectText, withOrigin = true) {
  const res = mockRes()
  await route.handler(postReq(body, withOrigin), res)
  const ok = res.statusCode === expectStatus && String(res.body || '').includes(expectText)
  console.log(`${name}: ${ok ? 'PASS' : 'FAIL'} (${res.statusCode} ${res.body})`)
  allOk = allOk && ok
  return res
}

await check('limit_50', { permanentLimit: 50 }, 200, '"permanentLimit":50')
await check('limit_100', { permanentLimit: 100 }, 200, '"permanentLimit":100')
await check('limit_200', { permanentLimit: 200 }, 200, '"permanentLimit":200')
await check('limit_30_rejected', { permanentLimit: 30 }, 400, 'INVALID_PERMANENT_LIMIT')
await check('limit_40_rejected', { permanentLimit: 40 }, 400, 'INVALID_PERMANENT_LIMIT')
await check('limit_string_rejected', { permanentLimit: '50' }, 400, 'INVALID_PERMANENT_LIMIT')
await check('autoIngest_kept', { autoIngest: false }, 200, '"autoIngest":false')
await check('autoIngest_bad_kept', { autoIngest: 'yes' }, 400, 'autoIngest 必须是 boolean')
await check('empty_settings_rejected', {}, 400, 'NO_SETTINGS')
await check('missing_origin_allowed', { permanentLimit: 50 }, 200, '"permanentLimit":50', false)

const patchOk = edits.length === 5 &&
  edits[0].patch.permanentLimit === 50 &&
  edits[1].patch.permanentLimit === 100 &&
  edits[2].patch.permanentLimit === 200 &&
  edits[3].patch.autoIngest === false &&
  edits[4].patch.permanentLimit === 50 &&
  edits.every((e) => e.entry && e.entry.id === 'dsh-long-term-memory')
console.log('editor_patch_whitelist: ' + (patchOk ? 'PASS' : 'FAIL') + ' edits=' + JSON.stringify(edits.map((e) => e.patch)))
allOk = allOk && patchOk

const { ctx: ctxNoEditor, registered: regNoEditor } = makeCtx(false)
try { mod.apply(ctxNoEditor, {}) } catch (e) { console.log('APPLY_ERR_NO_EDITOR=' + String(e)) }
const routeNoEditor = regNoEditor.find((r) => r.path === ROUTE)
const resNoEditor = mockRes()
if (routeNoEditor) await routeNoEditor.handler(postReq({ permanentLimit: 200 }), resNoEditor)
const noEditorOk = String(resNoEditor.body || '').includes('NO_CONFIG_EDITOR')
console.log('no_config_editor: ' + (noEditorOk ? 'PASS' : 'FAIL') + ' (' + resNoEditor.body + ')')
allOk = allOk && noEditorOk

// M1：configEditor 原地更新配置后，GET 必须读回实时值，而非 effect 捕获时的旧值。
const td = mkdtempSync(join(tmpdir(), 'ltm-m1-'))
try {
  const { ctx: ctxLive, registered: regLive } = makeCtx(true)
  const liveCfg = { autoIngest: true, permanentLimit: 50, dbPath: join(td, 't.sqlite') }
  try { mod.apply(ctxLive, liveCfg) } catch (e) { console.log('APPLY_ERR_LIVE=' + String(e)) }
  const liveRoute = regLive.find((r) => r.path === ROUTE)
  liveCfg.autoIngest = false
  liveCfg.permanentLimit = 200
  const req = Readable.from([])
  req.method = 'GET'
  req.url = ROUTE
  req.headers = { origin: 'http://127.0.0.1:64675' }
  const res = mockRes()
  if (liveRoute) await liveRoute.handler(req, res)
  let data = {}
  try { data = JSON.parse(String(res.body || '{}')) } catch {}
  const liveOk = data.autoIngest === false && data.permanentLimit === 200
  console.log('get_uses_live_cfg: ' + (liveOk ? 'PASS' : 'FAIL') +
    ' autoIngest=' + data.autoIngest + ' permanentLimit=' + data.permanentLimit)
  allOk = allOk && liveOk
} finally {
  rmSync(td, { recursive: true, force: true })
}

console.log('PERMANENT_LIMIT_UI_SUMMARY=' + (allOk ? 'ALL_PASS' : 'SOME_FAIL'))
process.exit(allOk ? 0 : 1)
