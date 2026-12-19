// 阶段46：提交前密钥扫描。只扫仓库受控文本文件，排除 tests 自身与备份文件
// （本脚本含密钥正则字面量，扫自己会自报；.bak-* 是历史副本，不参与门禁）。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const SKIP_DIR = new Set(['node_modules', '.git', 'tests']);
const TEXT_EXT = new Set(['.js', '.py', '.json', '.md', '.yml', '.yaml']);
// 明文密钥特征：OpenAI/DeepSeek sk-、GitHub ghp_/github_pat_、AWS AKIA
const PATTERNS = [
  [/\bsk-[A-Za-z0-9]{20,}\b/g, 'sk- key'],
  [/\bghp_[A-Za-z0-9]{20,}\b/g, 'github ghp_'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, 'github_pat_'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AWS AKIA'],
];
const PLACEHOLDER = /example|xxxx|YOUR_|placeholder|<[A-Z_]+>/i;

const files = [];
function walk(dir) {
  for (const n of readdirSync(dir)) {
    if (SKIP_DIR.has(n) || n.includes('.bak-')) continue;
    const p = join(dir, n);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (TEXT_EXT.has(extname(n))) files.push(p);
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
