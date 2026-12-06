#!/usr/bin/env node
// Self-test: runs ui-diff against a local test page edited nine ways and checks each verdict,
// report text and image-token cost. Cross-platform (Windows, macOS, Linux).
//
//   node scripts/selftest/selftest.mjs        exit 0 = all scenarios passed
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'ui-diff.mjs');
const original = fs.readFileSync(path.join(here, 'page.html'), 'utf8');
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-diff-selftest-'));
const page = path.join(work, 'page.html');
const url = pathToFileURL(page).href;
const env = { ...process.env, UI_DIFF_DIR: path.join(work, 'shots') };

const BTN = ['/*AFTER*/', '#target .btn{background:#059669;padding:12px 26px;border-radius:999px}'];
const BANNER = ['<header>', '<div style="background:#fde68a;padding:14px 40px">Free first booking this week</div><header>'];

// [name, expected exit, replacements, extra args, { maxTokens, expect }]
const scenarios = [
  ['no-edit', 0, [], [], {}],
  ['small-edits', 1, [BTN, ['<h2>Tutoring</h2>', '<h2>Tutoring &amp; exam prep</h2>'], ['>Sign in<', '>Log in<']], [],
    { maxTokens: 300, expect: /background-color #1d4ed8 -> #059669/ }],
  ['layout-shift', 1, [BANNER], [], { maxTokens: 200, expect: /added: div "Free first booking/ }],
  ['element-scoped', 1, [BTN], ['--selector', '#target'], { expect: /border-radius/ }],
  // Design-token tweak: per-channel delta 7/4/7, invisible to loose pixel tolerances.
  ['subtle-colour', 1, [['background:#1d4ed8', 'background:#2452df']], [], { expect: /x3: background-color #1d4ed8 -> #2452df/ }],
  ['below-fold', 1, [['Contact support', 'Contact us']], [], { expect: /"Contact support" -> "Contact us"/ }],
  // A real edit inside content that also moved must still be reported.
  ['shift-plus-edit', 1, [BANNER, ['Contact support', 'Contact us']], [], { maxTokens: 200, expect: /"Contact support" -> "Contact us"/ }],
  // Backdrop that stretches when padding grows: pixels change everywhere, the DOM explains it.
  ['backdrop-stretch', 1, [['.hero{padding:60px 40px;', '.hero{padding:72px 40px;']], [], { maxTokens: 400, expect: /padding 60px 40px -> 72px 40px/ }],
  // Pixels change with no DOM change at all (canvas redrawn): must be unexplained and shown.
  ['canvas-no-dom', 1, [['fillStyle="#ef4444"', 'fillStyle="#3b82f6"']], [], { expect: /U1\. .*canvas#cv/ }],
];

const run = (args, cwd = work) => spawnSync(process.execPath, [cli, ...args], { env, cwd, encoding: 'utf8', timeout: 180_000 });
let failures = 0;
let passed = 0;
for (const [name, want, edits, extra, { maxTokens, expect }] of scenarios) {
  fs.writeFileSync(page, original);
  const base = run(['baseline', url, '--name', name, ...extra]);
  if (base.status !== 0) { failures++; console.log(`FAIL ${name}: baseline exited ${base.status}\n${base.stderr || base.stdout}`); continue; }
  let edited = original;
  for (const [from, to] of edits) {
    if (!edited.includes(from)) throw new Error(`scenario ${name}: anchor not found: ${from}`);
    edited = edited.split(from).join(to);
  }
  fs.writeFileSync(page, edited);
  const r = run(['check', url, '--name', name, ...extra]);
  const out = `${r.stdout}${r.stderr}`;
  const tokens = Number(out.match(/≈ (\d+) image tokens/)?.[1] ?? 0);
  const why = [];
  if (r.status !== want) why.push(`exit ${r.status}, expected ${want}`);
  if (!out.match(want === 0 ? /^✓ no visual change/m : /^✗ /m)) why.push('verdict line missing');
  if (maxTokens && tokens > maxTokens) why.push(`${tokens} image tokens > ${maxTokens}`);
  if (expect && !expect.test(out)) why.push(`missing ${expect}`);
  if (why.length) { failures++; console.log(`FAIL ${name}: ${why.join('; ')}\n${out}`); }
  else { passed++; console.log(`PASS ${name}${tokens ? ` (${tokens} image tokens)` : ''}`); }
}

// Scenario: check inherits width from baseline without repeating --width.
{
  fs.writeFileSync(page, original);
  const b = run(['baseline', url, '--name', 'inherit-flags', '--width', '390']);
  const c = b.status === 0 ? run(['check', url, '--name', 'inherit-flags']) : b;
  const out = `${c.stdout}${c.stderr}`;
  const bWidth = Number(b.stdout.match(/baseline saved \((\d+)x/)?.[1] ?? 0);
  if (b.status === 0 && c.status === 0 && bWidth > 0 && bWidth < 1280 && out.includes(`✓ no visual change (${bWidth}x`)) { passed++; console.log('PASS inherit-flags'); }
  else { failures++; console.log(`FAIL inherit-flags: b=${b.status} c=${c.status} bWidth=${bWidth}\n${b.stdout}\n${out}`); }
}

// Scenario: unknown key in .ui-diff.json fails loudly with exit 2.
{
  const badDir = path.join(work, 'bad-cfg');
  fs.mkdirSync(badDir, { recursive: true });
  fs.writeFileSync(path.join(badDir, '.ui-diff.json'), JSON.stringify({ nonexistentOption: true }));
  const r = run(['baseline', url, '--name', 'bad-cfg'], badDir);
  const out = `${r.stdout}${r.stderr}`;
  if (r.status === 2 && /unknown key\(s\) in \.ui-diff\.json: nonexistentOption/.test(out)) { passed++; console.log('PASS reject-unknown-config'); }
  else { failures++; console.log(`FAIL reject-unknown-config: status=${r.status}\n${out}`); }
}

// Scenarios using localStorage dark mode over HTTP (file:// origins disallow localStorage).
let mode = 'before';
let ignoreTheme = false;
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><script>
    if (!${ignoreTheme} && localStorage.getItem('theme') === 'dark') document.documentElement.classList.add('dark');
  </script><style>
    body{margin:0;padding:32px;background:#fdf8f0;color:#111;font-family:system-ui}
    html.dark body{background:#0f172a;color:#f8fafc}
    html.dark .box{background:${mode === 'before' ? '#1e293b' : '#059669'};padding:20px}
    .box{background:#e2e8f0;padding:20px}
  </style></head><body><div class="box">Theme test</div></body></html>`);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const httpUrl = `http://127.0.0.1:${server.address().port}/`;
const runAsync = (args, cwd = work) => new Promise((resolve) => {
  const child = spawn(process.execPath, [cli, ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.on('close', (status) => resolve({ status, stdout, stderr }));
});

try {
  // themeStorage activates localStorage dark mode and detects dark-only CSS change.
  const cfgDir = path.join(work, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(path.join(cfgDir, '.ui-diff.json'), JSON.stringify({ themeStorage: { dark: { theme: 'dark' } } }));
  const b = await runAsync(['baseline', httpUrl, '--name', 'theme-storage-dark', '--theme', 'dark'], cfgDir);
  mode = 'after';
  const c = b.status === 0 ? await runAsync(['check', httpUrl, '--name', 'theme-storage-dark'], cfgDir) : b;
  const out = `${c.stdout}${c.stderr}`;
  if (b.status === 0 && c.status === 1 && /#1e293b -> #059669/.test(out)) { passed++; console.log('PASS theme-storage-dark'); }
  else { failures++; console.log(`FAIL theme-storage-dark: b=${b.status} c=${c.status}\n${b.stdout}${b.stderr}\n${out}`); }

  // Fails loudly with exit 2 when themeStorage.dark does not activate html.dark.
  ignoreTheme = true;
  const bad = await runAsync(['baseline', httpUrl, '--name', 'dark-storage-guard', '--theme', 'dark'], cfgDir);
  const badOut = `${bad.stdout}${bad.stderr}`;
  if (bad.status === 2 && /did not activate dark mode/.test(badOut)) { passed++; console.log('PASS dark-storage-guard'); }
  else { failures++; console.log(`FAIL dark-storage-guard: status=${bad.status}\n${badOut}`); }
} finally {
  server.close();
}

fs.rmSync(work, { recursive: true, force: true });
console.log(failures ? `${failures} scenario(s) failed` : `all ${passed} scenarios passed`);
process.exit(failures ? 1 : 0);
