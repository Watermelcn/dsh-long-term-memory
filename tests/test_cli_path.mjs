// 阶段74 / H1：验证含空格或中文的安装路径下，插件目录与 CLI 路径不出现 %20 等百分号编码。
import { join } from 'node:path'
import { resolvePluginDir } from '../index.js'

const cases = [
  ['含空格 Windows 路径', 'file:///C:/Program%20Files/DeepSeek%20Harness/resources/app.asar/dsh/plugins/ltm/index.js', 'DeepSeek Harness'],
  ['含中文 Windows 路径', 'file:///C:/Users/GAXQ7H6/AppData/Local/Programs/' + encodeURIComponent('深度求索') + '/index.js', '深度求索'],
]

let ok = true
for (const [name, url, expect] of cases) {
  const dir = resolvePluginDir(url)
  const cli = join(dir, 'python', 'cli.py')
  const pass = dir.includes(expect) && !dir.includes('%') && !cli.includes('%')
  console.log(`${name}: ${pass ? 'PASS' : 'FAIL'} dir=${dir}`)
  ok = ok && pass
}
const real = resolvePluginDir(new URL('../index.js', import.meta.url).href)
const realOk = real.endsWith('dsh-long-term-memory') && !real.includes('%')
console.log(`本机插件目录: ${realOk ? 'PASS' : 'FAIL'} dir=${real}`)
ok = ok && realOk
process.exit(ok ? 0 : 1)
