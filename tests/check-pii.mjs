// 阶段49：提交前密钥扫描。覆盖仓库全部受控文本文件（含 .mjs/.env/.bak-*），
// 仅排除本脚本自身（含密钥正则字面量，扫自己会自报）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP_DIR = new Set(['node_modules', '.git']);
const TEXT_EXT = new Set(['.js', '.mjs', '.py', '.json', '.md', '.yml', '.yaml']);
const isEnvFile = (n) => n === '.env' || n.startsWith('.env.');
// 明文密钥特征：OpenAI/DeepSeek/Anthropic sk-、GitHub ghp_/github_pat_、AWS AKIA
const PATTERNS = [
  [/\bsk-(?:ant-|proj-|or-)?[A-Za-z0-9_-]{20,}\b/g, 'sk- key'],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, 'github ghp_'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AWS AKIA'],
];
const PLACEHOLDER = /example|xxxx|YOUR_|placeholder|<[A-Z_]+>/i;

const files = [];
function walk(dir) {
  for (const n of readdirSync(dir)) {
    if (SKIP_DIR.has(n)) continue;
    const p = join(dir, n);
    if (relative(root, p) === 'tests' + (p.includes('\\') ? '\\' : '/') + 'check-pii.mjs') continue;
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else {
      // .bak-* 副本按原始文件扩展名判定是否文本文件（如 cli.py.bak-stage49-...）。
      const orig = n.split('.bak-')[0];
      if (TEXT_EXT.has(extname(orig)) || isEnvFile(orig)) files.push(p);
    }
  }
}
walk(root);

let hits = 0;
for (const f of files) {
  const text = readFileSync(f, 'utf8');
  for (const [re, label] of PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      if (PLACEHOLDER.test(m[0])) continue;
      const line = text.slice(0, m.index).split('\n').length;
      console.log('PII ' + relative(root, f) + ':' + line + ' ' + label);
      hits++;
    }
  }
}
console.log('check-pii: 扫描 ' + files.length + ' 文件，命中 ' + hits);
process.exit(hits ? 1 : 0);
