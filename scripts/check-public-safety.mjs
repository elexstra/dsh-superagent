#!/usr/bin/env node
/**
 * check-public-safety.mjs
 * 可复用公开仓推前脱敏守卫（卷宗 §I.3 / 工单 b093a008e1dc）。
 *
 * 用法：
 *   node check-public-safety.mjs [--root <dir>] [--git] [--range <git-range>] [--max-bytes <n>] [--json]
 *
 * 默认：扫描 --root（缺省 cwd）下的工作树文本文件（跳过 .git 目录本体）。
 * --git：在工作树全扫基础上，额外扫描 git commit message、git rev-list --objects --all
 *        可达历史对象内容，以及（给出 --range 时）`git diff --unified=0 <range>` 的新增行。
 *        无 .git 时 git 附加扫描会记录 skipped 并继续工作树扫描。
 *
 * 命中：打印 path:line:category:match，汇总，exit 1。零命中：打印 OK，exit 0。
 * 无网络依赖、无第三方包。Node >= 18（ESM）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
function argValue(name, def = undefined) {
  const i = argv.indexOf(name);
  if (i === -1) return def;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) return def;
  return v;
}
const has = (name) => argv.includes(name);
if (has('--help') || has('-h')) {
  console.log(`Usage: node check-public-safety.mjs [--root <dir>] [--git] [--range <git-range>] [--max-bytes <n>] [--json]\n` +
    `  --root <dir>     scan root (default: cwd)\n` +
    `  --git            worktree scan + git commit messages + rev-list --objects --all history object scan (+ range diff when --range given)\n` +
    `  --range <range>  git range for diff scan (implies --git), e.g. origin/main..HEAD\n` +
    `  --max-bytes <n>  skip files larger than n bytes (default: 5242880). Skipped files are reported.\n` +
    `  --json           emit JSON summary to stdout (hits still listed line-by-line first)`);
  process.exit(0);
}

const root = path.resolve(argValue('--root', process.cwd()));
const gitMode = has('--git') || !!argValue('--range');
const range = argValue('--range');
const maxBytes = Number(argValue('--max-bytes', '5242880'));
const jsonOut = has('--json');

/** @typedef {{file:string,line:number,category:string,match:string}} Hit */
/** @type {Hit[]} */
const hits = [];
/** @type {{file:string,reason:string}[]} */
const skipped = [];

const TEXT_EXT_SKIP = new Set([
  '.png','.jpg','.jpeg','.gif','.ico','.bmp','.webp','.avif',
  '.woff','.woff2','.ttf','.eot','.otf',
  '.zip','.gz','.7z','.tar','.tgz','.rar','.xz','.bz2',
  '.exe','.dll','.so','.dylib','.bin','.dat','.db','.sqlite','.sqlite3',
  '.pdf','.doc','.docx','.xls','.xlsx','.ppt','.pptx',
  '.mp3','.mp4','.wav','.ogg','.webm','.mov',
]);

// --- forbidden patterns (卷宗 §I.3) ---
/** @type {{category:string, re:RegExp}[]} */
const CONTENT_RULES = [
  // personal path / identity
  { category: 'personal-path/jjw', re: /\bjjw\b/i },
  { category: 'personal-path/windows-user', re: /\b[A-Z]:\\Users\\/i },
  { category: 'personal-path/windows-user-posix', re: /\b[A-Z]:\/Users\//i },
  { category: 'personal-path/OneDrive', re: /\bOneDrive\b/ },
  { category: 'personal-path/建造工程', re: /建造工程/ },
  { category: 'personal-path/TencentDB', re: /TencentDB/i },
  { category: 'personal-path/unix-home', re: /\/Users\/(?!runner\/|shared\/)/ }, // allow common CI paths
  // private roles / worldview
  { category: 'private-name/熊烬霆', re: /熊烬霆/ },
  { category: 'private-name/沃鲁利尔', re: /沃鲁利尔/ },
  { category: 'private-name/伊莱克', re: /伊莱克/ },
  { category: 'private-name/克莱斯塔', re: /克莱斯塔/ },
  { category: 'private-name/龙熊', re: /龙熊/ },
  { category: 'private-name/老熊', re: /老熊/ },
  { category: 'private-name/格拉霍尔', re: /格拉霍尔/ },
  { category: 'private-name/苍鳞', re: /苍鳞/ },
  { category: 'private-name/海陵', re: /海陵/ },
  { category: 'private-name/唐堂', re: /唐堂/ },
  { category: 'private-name/tangtang', re: /\btangtang\b/i },
  { category: 'private-name/cloud-zoo', re: /\bcloud-zoo\b/i },
  { category: 'private-name/dragon-translator', re: /dragon-translator/i },
  { category: 'private-name/dragon-voice', re: /dragon-voice/i },
  { category: 'private-name/preset-dragon', re: /preset-dragon-/i },
  { category: 'private-name/黑龙', re: /黑龙/ },
  { category: 'private-name/暗绿鳞', re: /暗绿鳞/ },
  { category: 'private-name/偏殿', re: /偏殿/ },
  // private traces
  { category: 'private-trace/session-id', re: /\bsession-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i },
  { category: 'private-trace/local-contract-id', re: /\bcontract-[0-9a-f]{8}-[0-9a-f-]{8,}\b/i },
  { category: 'private-trace/local-workorder-id', re: /\bworkorder-[0-9a-f]{8,}\b/i },
  // credentials / tokens / private keys
  { category: 'credential/github-ghp', re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { category: 'credential/github-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { category: 'credential/aws-akia', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { category: 'credential/private-key', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { category: 'credential/bearer-token', re: /\bBearer\s+[A-Za-z0-9\-._~+\/=]{20,}\b/ }, // long Bearer token (卷宗：长 Bearer)
  { category: 'credential/api-key-assignment', re: /\b(?:api[_-]?key|apikey)\s*[:=]\s*['"][^'"\s]{8,}['"]/i },
  { category: 'credential/secret-assignment', re: /\b(?:secret|client_secret)\s*[:=]\s*['"][^'"\s]{8,}['"]/i },
  { category: 'credential/token-assignment', re: /\b(?:access[_-]?token|refresh[_-]?token|auth[_-]?token)\s*[:=]\s*['"][^'"\s]{8,}['"]/i },
];

/** @type {{category:string, re:RegExp}[]} */
const PATH_RULES = [
  { category: 'runtime-state/sqlite-db', re: /(^|[\\/]).*\.sqlite3?$/i },
  { category: 'runtime-state/db', re: /(^|[\\/]).*\.db$/i },
  { category: 'runtime-state/books-main', re: /(^|[\\/])books[\\/]main\.json$/i },
  { category: 'runtime-state/world-json', re: /(^|[\\/])state[\\/].*\.world\.json$/i },
  { category: 'runtime-state/modes-dir', re: /(^|[\\/])modes[\\/]/i },
  // also flag private names in path itself
  ...CONTENT_RULES.filter(r => r.category.startsWith('personal-path/') || r.category.startsWith('private-name/'))
    .map(r => ({ category: `path/${r.category}`, re: r.re })),
];

function rel(file) {
  const r = path.relative(root, file);
  return r.split(path.sep).join('/');
}

function isAllowedMatch(category, match) {
  // Synthetic test session IDs (all-same hex char, e.g. aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa) are not real traces.
  if (category.includes('private-trace/session-id')) {
    const hex = String(match).slice('session-'.length).replace(/-/g, '').toLowerCase();
    if (/^(.)\1+$/.test(hex)) return true;
  }
  return false;
}

function addHit(file, line, category, match) {
  const m = String(match).slice(0, 240);
  if (isAllowedMatch(category, m)) return;
  hits.push({ file: rel(file), line, category, match: m });
}

function pushHit(file, line, category, match) {
  const m = String(match).slice(0, 240);
  if (isAllowedMatch(category, m)) return;
  hits.push({ file, line, category, match: m });
}

function scanPathName(file) {
  const r = rel(file);
  for (const rule of PATH_RULES) {
    const m = rule.re.exec(r);
    if (m) addHit(file, 0, rule.category, m[0]);
  }
}

function isProbablyBinary(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
  return false;
}

function scanContent(file, text) {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of CONTENT_RULES) {
      rule.re.lastIndex = 0;
      const m = rule.re.exec(line);
      if (m) addHit(file, i + 1, rule.category, m[0]);
    }
  }
}

function scanFile(file) {
  // The guard's own source contains the forbidden pattern literals by necessity.
  // Skip self by basename so worktree scan and git-object scan stay usable.
  if (path.basename(file) === 'check-public-safety.mjs') { skipped.push({ file: rel(file), reason: 'self-guard-script' }); return; }
  scanPathName(file);
  let st;
  try { st = fs.statSync(file); } catch (e) { skipped.push({ file: rel(file), reason: `stat-error:${e.code || e.message}` }); return; }
  if (!st.isFile()) return;
  if (st.size > maxBytes) { skipped.push({ file: rel(file), reason: `too-large:${st.size}` }); return; }
  const ext = path.extname(file).toLowerCase();
  if (TEXT_EXT_SKIP.has(ext)) { skipped.push({ file: rel(file), reason: `binary-ext:${ext}` }); return; }
  let buf;
  try { buf = fs.readFileSync(file); } catch (e) { skipped.push({ file: rel(file), reason: `read-error:${e.code || e.message}` }); return; }
  if (isProbablyBinary(buf)) { skipped.push({ file: rel(file), reason: 'binary-content' }); return; }
  scanContent(file, buf.toString('utf8'));
}

function walkDir(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { skipped.push({ file: rel(dir), reason: `readdir-error:${e.code || e.message}` }); return; }
  for (const ent of entries) {
    if (ent.name === '.git') continue; // skip .git directory itself; git object scans are separate in --git mode
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkDir(full);
    else if (ent.isFile()) scanFile(full);
    // ignore symlinks/sockets etc.
  }
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

function hasGitRepo() {
  try { git(['rev-parse', '--git-dir']); return true; } catch { return false; }
}

function scanGitTracked() {
  let out;
  try { out = git(['ls-files', '-z']); } catch (e) { skipped.push({ file: '(git ls-files)', reason: `git-ls-files-error:${e.message}` }); return 0; }
  const files = out.split('\0').filter(Boolean);
  for (const f of files) {
    const full = path.join(root, f);
    scanFile(full);
  }
  return files.length;
}

function scanGitRangeDiff(r) {
  // Scan added lines in diff (the content that would enter history via this range).
  let diff;
  try { diff = git(['diff', '--unified=0', '--no-color', '--diff-filter=AMCR', r]); }
  catch (e) { skipped.push({ file: `(git diff ${r})`, reason: `git-diff-error:${e.message}` }); return; }
  let currentFile = '(diff)';
  let currentLine = 0;
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith('+++ b/')) { currentFile = raw.slice('+++ b/'.length); continue; }
    if (raw.startsWith('@@')) {
      // @@ -a,b +c,d @@
      const m = /\+(\d+)(?:,(\d+))?/.exec(raw);
      currentLine = m ? Number(m[1]) : 0;
      continue;
    }
    if (raw.startsWith('+') && !raw.startsWith('+++')) {
      const line = raw.slice(1);
      if (path.basename(currentFile) === 'check-public-safety.mjs') { currentLine++; continue; }
      for (const rule of CONTENT_RULES) {
        rule.re.lastIndex = 0;
        const m = rule.re.exec(line);
        if (m) pushHit(currentFile, currentLine, `diff/${rule.category}`, m[0]);
      }
      currentLine++;
    }
  }
}

function scanGitCommitMessages() {
  let out;
  try { out = git(['log', '--all', '--format=__COMMIT__%H%n%B__ENDCOMMIT__']); }
  catch (e) { skipped.push({ file: '(git log --all)', reason: `git-log-error:${e.message}` }); return 0; }
  const commits = out.split('__COMMIT__').filter(Boolean);
  let n = 0;
  for (const block of commits) {
    const end = block.indexOf('__ENDCOMMIT__');
    const text = end >= 0 ? block.slice(0, end) : block;
    const nl = text.indexOf('\n');
    const sha = (nl >= 0 ? text.slice(0, nl) : text).trim();
    const message = nl >= 0 ? text.slice(nl + 1) : '';
    n++;
    const lines = message.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const rule of CONTENT_RULES) {
        rule.re.lastIndex = 0;
        const m = rule.re.exec(line);
        if (m) pushHit(`git:commit:${sha}`, i + 1, `commit/${rule.category}`, m[0]);
      }
    }
  }
  return n;
}

function scanGitAllObjects() {
  let out;
  try { out = git(['rev-list', '--objects', '--all']); }
  catch (e) { skipped.push({ file: '(git rev-list --objects --all)', reason: `git-rev-list-error:${e.message}` }); return 0; }
  const lines = out.split(/\r?\n/).filter(Boolean);
  let scanned = 0;
  for (const line of lines) {
    const sp = line.indexOf(' ');
    const sha = (sp >= 0 ? line.slice(0, sp) : line).trim();
    const name = sp >= 0 ? line.slice(sp + 1) : sha;
    if (!sha) continue;
    // Determine object type/size.
    let type = '';
    let size = 0;
    try {
      const meta = git(['cat-file', '-t', sha]).trim();
      type = meta;
      if (meta === 'blob') size = Number(git(['cat-file', '-s', sha]).trim() || '0');
    } catch (e) {
      skipped.push({ file: `git:object:${sha}`, reason: `git-cat-file-meta-error:${e.message}` }); continue;
    }
    if (type !== 'blob') continue;
    if (size > maxBytes) { skipped.push({ file: `git:object:${sha}:${name}`, reason: `too-large:${size}` }); continue; }
    // Skip the guard script itself (it contains forbidden pattern literals by necessity).
    if (path.basename(name) === 'check-public-safety.mjs') { skipped.push({ file: `git:object:${sha}:${name}`, reason: 'self-guard-script' }); continue; }
    // Scan path name of the object too.
    for (const rule of PATH_RULES) {
      const m = rule.re.exec(name);
      if (m) pushHit(`git:object:${sha}:${name}`, 0, rule.category, m[0]);
    }
    // Skip obvious binary extensions by object path name.
    const ext = path.extname(name).toLowerCase();
    if (TEXT_EXT_SKIP.has(ext)) { skipped.push({ file: `git:object:${sha}:${name}`, reason: `binary-ext:${ext}` }); continue; }
    let buf;
    try { buf = execFileSync('git', ['cat-file', '-p', sha], { cwd: root, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }); }
    catch (e) { skipped.push({ file: `git:object:${sha}:${name}`, reason: `git-cat-file-error:${e.message}` }); continue; }
    if (isProbablyBinary(buf)) { skipped.push({ file: `git:object:${sha}:${name}`, reason: 'binary-content' }); continue; }
    scanned++;
    const text = buf.toString('utf8');
    const textLines = text.split(/\r?\n/);
    for (let i = 0; i < textLines.length; i++) {
      const lineText = textLines[i];
      for (const rule of CONTENT_RULES) {
        rule.re.lastIndex = 0;
        const m = rule.re.exec(lineText);
        if (m) pushHit(`git:object:${sha}:${name}`, i + 1, `object/${rule.category}`, m[0]);
      }
    }
  }
  return scanned;
}

// --- main ---
const scanned = { mode: gitMode ? 'worktree+git' : 'worktree', root, range: range || null };

// Always scan worktree files by default. In --git mode also scan worktree (fix: --git must not skip untracked worktree).
walkDir(root);

if (gitMode) {
  if (hasGitRepo()) {
    scanned.trackedFiles = scanGitTracked();
    scanned.commitMessages = scanGitCommitMessages();
    scanned.historyObjectsScanned = scanGitAllObjects();
    if (range) scanGitRangeDiff(range);
  } else {
    skipped.push({ file: '(git)', reason: 'no-git-repo' });
  }
}

// De-dupe identical hits (can happen when git mode scans tracked files/objects and walkDir also scanned them).
const seen = new Set();
const uniq = [];
for (const h of hits) {
  const k = `${h.file}\t${h.line}\t${h.category}\t${h.match}`;
  if (seen.has(k)) continue;
  seen.add(k);
  uniq.push(h);
}

for (const h of uniq) {
  console.log(`${h.file}:${h.line}:${h.category}:${h.match}`);
}

const summary = {
  ok: uniq.length === 0,
  root,
  mode: scanned.mode,
  range: scanned.range,
  hits: uniq.length,
  categories: Object.fromEntries([...uniq.reduce((m, h) => m.set(h.category, (m.get(h.category) || 0) + 1), new Map()).entries()].sort((a,b)=>b[1]-a[1])),
  skipped: skipped.length,
  scanned: {
    trackedFiles: scanned.trackedFiles ?? null,
    commitMessages: scanned.commitMessages ?? null,
    historyObjectsScanned: scanned.historyObjectsScanned ?? null,
  },
  skippedByReason: Object.fromEntries([...skipped.reduce((m, s) => m.set(s.reason, (m.get(s.reason) || 0) + 1), new Map()).entries()].sort((a,b)=>b[1]-a[1])),
};

if (uniq.length === 0) {
  console.log(`OK: no forbidden patterns matched (root=${root}, mode=${scanned.mode}${range ? `, range=${range}` : ''}, skipped=${skipped.length})`);
} else {
  console.log(`FAIL: ${uniq.length} hit(s) (root=${root}, mode=${scanned.mode}${range ? `, range=${range}` : ''}, skipped=${skipped.length})`);
  for (const [cat, n] of Object.entries(summary.categories)) console.log(`  - ${cat}: ${n}`);
}

if (jsonOut) {
  console.log('JSON_SUMMARY=' + JSON.stringify(summary));
}

process.exit(uniq.length === 0 ? 0 : 1);
