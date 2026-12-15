/* verify-ui/check-ensure-ids.mjs — 缺身份的段自动补齐，且 ▶ 运行也落身份/历史
 *
 * 跑：先起 dev-server（HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-ensure-ids.mjs
 *
 * 用户 2026-12-14 的现象：.http 里「刷新」段没有 # @interface_id，而「白名单」有。
 * 根因是身份行只在表单「发送」成功时落（POLARIS_HISTORY.record），
 * 浮层 ▶ 只走 runRaw，出了结果也不落身份、不记历史；保存收口又只管「重复」不管「缺失」。
 *
 * 这里验两条修复：
 *   ① 保存时给缺身份的段（和文件头）补齐，其它行一字不动、光标不跳、幂等；
 *   ② 点 ▶ 跑一次，文件里出现身份行且 _history/<collection>/<id>.jsonl 多一行。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const FILE = path.join(WORK, 'ensure-ids.http');
const RUNFILE = path.join(WORK, 'run-id.http');
const HIST = path.join(WORK, '_history');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) {
  console.error('dev-server 没起来。先跑：HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs');
  process.exit(2);
}

/* 模拟截图里的丰屏卡片2：没有 @file_id，三段里只有「白名单」有身份 */
const ORIGINAL = [
  '# 丰屏卡片2',
  '',
  '### 清空接口',
  'POST http://127.0.0.1:8899/api/echo',
  'Content-Type: application/json',
  '',
  '{"a":1}',
  '',
  '### 刷新',
  'POST http://127.0.0.1:8899/api/closePopUp',
  'Content-Type: application/json',
  '',
  '{"b":2}',
  '',
  '### 白名单',
  '# @interface_id wb166d49  接口身份，用于关联调用历史',
  'POST http://127.0.0.1:8899/api/setWhiteUser',
  ''
].join('\n');

const RUN_ORIGINAL = [
  '# 只点过 ▶ 的文件',
  '',
  '### 刷新',
  'GET http://127.0.0.1:8899/api/echo',
  ''
].join('\n');

fs.writeFileSync(FILE, ORIGINAL, 'utf8');
fs.writeFileSync(RUNFILE, RUN_ORIGINAL, 'utf8');
/* 清掉上一次跑留下的历史，避免行数断言被旧数据污染 */
fs.rmSync(path.join(HIST, 'ensure-ids'), { recursive: true, force: true });
fs.rmSync(path.join(HIST, 'run-id'), { recursive: true, force: true });

const idsOf = (t) => [...t.matchAll(/^[ \t]*#\s*@interface[_-]id[ \t]+([^\s]+)/gim)].map((m) => m[1]);
const clean = (t) => t.split('\n').filter((l) => !/^[ \t]*#\s*@(file|interface)[_-]id\b/i.test(l)).join('\n');

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_EDITOR && !!window.POLARIS_IDENTITY.ensureIds, null, { timeout: 15000 });

/* ---------- 1. 打开：读盘不能替用户动文件 ---------- */
console.log('\n[打开]');
const opened = await page.evaluate(async (p) => {
  await window.POLARIS_EDITOR.openPath(p);
  await new Promise((r) => setTimeout(r, 500));
  return { text: window.POLARIS_EDITOR.state.text, path: window.POLARIS_EDITOR.state.path };
}, FILE);
check('打开文件后读盘内容一字不改', opened.text === ORIGINAL && opened.path === FILE, { same: opened.text === ORIGINAL });
check('打开时还没有 @file_id（确实缺身份）', !/@file_id/i.test(fs.readFileSync(FILE, 'utf8')));

/* ---------- 2. 保存：给缺身份的段补齐 ---------- */
console.log('\n[保存补齐]');
const before = await page.evaluate(() => {
  const ta = document.querySelector('.pa-fe-textarea') || document.querySelector('textarea');
  /* 光标放在最后一段附近，验证插入行之后它不跳 */
  const S = window.POLARIS_EDITOR.state;
  const at = S.text.indexOf('POST http://127.0.0.1:8899/api/setWhiteUser');
  if (ta) { ta.focus(); ta.setSelectionRange(at, at); }
  return { caret: at, tail: S.text.slice(at, at + 24) };
});
await page.evaluate(async () => { await window.POLARIS_EDITOR.save(); await new Promise((r) => setTimeout(r, 500)); });
const onDisk = fs.readFileSync(FILE, 'utf8');
const ids = idsOf(onDisk);

check('三段都有了 @interface_id', ids.length === 3, ids);
check('三段身份互不相同', new Set(ids).size === 3, ids);
check('原有的 wb166d49 保持不动', ids[2] === 'wb166d49', ids[2]);
check('文件头补上了 @file_id', /^[ \t]*#\s*@file_id\b/im.test(onDisk));
check('除插入的身份行外，其它行一字不动', clean(onDisk) === clean(ORIGINAL), {
  disk: clean(onDisk).slice(0, 80), orig: clean(ORIGINAL).slice(0, 80)
});
const editor = await page.evaluate(() => ({
  text: window.POLARIS_EDITOR.state.text,
  dirty: window.POLARIS_EDITOR.state.dirty,
  caret: (document.querySelector('.pa-fe-textarea') || document.querySelector('textarea') || {}).selectionStart,
  tail: (() => {
    const S = window.POLARIS_EDITOR.state, ta = document.querySelector('.pa-fe-textarea') || document.querySelector('textarea');
    const c = ta ? ta.selectionStart : 0;
    return S.text.slice(c, c + 24);
  })(),
  status: (document.querySelector('#statusMsg') || {}).textContent || ''
}));
check('编辑器文本与磁盘一致', editor.text === onDisk, { editor: editor.text.length, disk: onDisk.length });
check('保存后不是脏状态', editor.dirty === false, editor.dirty);
check('光标仍停在同一处内容上（插入行没把它甩飞）', editor.tail === before.tail, { before: before.tail, after: editor.tail });
check('状态条说明补了几个请求', /补上 @interface_id/.test(editor.status), editor.status);
const parsed = await page.evaluate((t) => {
  const p = window.POLARIS_HTTP.parseHttpFile(t, { fileName: 'ensure-ids.http', path: 'x' });
  return { ids: p.requests.map((r) => r.interfaceId), warnings: p.warnings };
}, onDisk);
check('解析结果三段身份齐全且无重复告警', parsed.ids.length === 3 && new Set(parsed.ids).size === 3 && parsed.warnings.length === 0, parsed);

/* ---------- 3. 幂等 ---------- */
console.log('\n[幂等]');
await page.evaluate(async () => { await window.POLARIS_EDITOR.save(); await new Promise((r) => setTimeout(r, 400)); });
check('再保存一次文件不再变化', fs.readFileSync(FILE, 'utf8') === onDisk);

/* ---------- 4. ▶ 运行：真正落身份与历史 ---------- */
console.log('\n[▶ 运行]');
await page.evaluate(async (p) => {
  await window.POLARIS_EDITOR.openPath(p);
  await new Promise((r) => setTimeout(r, 500));
}, RUNFILE);
check('运行前这个文件确实没有身份行', idsOf(fs.readFileSync(RUNFILE, 'utf8')).length === 0);

const clicked = await page.evaluate(() => {
  const b = document.querySelector('.pa-fe-run');
  if (!b) return false;
  b.click();
  return true;
});
check('▶ 按钮可点', clicked);
await page.waitForTimeout(2200);

const runDisk = fs.readFileSync(RUNFILE, 'utf8');
const runIds = idsOf(runDisk);
check('点过 ▶ 后文件里出现了 @interface_id', runIds.length === 1, runIds);
check('同时补上了 @file_id', /^[ \t]*#\s*@file_id\b/im.test(runDisk));
check('编辑器文本跟上了磁盘', (await page.evaluate(() => window.POLARIS_EDITOR.state.text)) === runDisk);

const histDir = path.join(HIST, 'run-id');
const jf = runIds.length ? path.join(histDir, runIds[0] + '.jsonl') : '';
check('历史 jsonl 已落盘', !!jf && fs.existsSync(jf), jf);
const lines1 = jf && fs.existsSync(jf) ? fs.readFileSync(jf, 'utf8').trim().split('\n').filter(Boolean) : [];
check('第一次运行记了 1 条', lines1.length === 1, lines1.length);
check('历史行里的 interfaceId 与文件一致', lines1.length > 0 && JSON.parse(lines1[0]).interfaceId === runIds[0], lines1[0]);

await page.evaluate(() => { const b = document.querySelector('.pa-fe-run'); if (b) b.click(); });
await page.waitForTimeout(2200);
const lines2 = jf && fs.existsSync(jf) ? fs.readFileSync(jf, 'utf8').trim().split('\n').filter(Boolean) : [];
check('第二次运行追加到第 2 条', lines2.length === 2, lines2.length);
check('身份没被换掉（仍按同一个 id 归档）', idsOf(fs.readFileSync(RUNFILE, 'utf8'))[0] === runIds[0]);

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
fs.rmSync(FILE, { force: true });
fs.rmSync(RUNFILE, { force: true });
fs.rmSync(path.join(HIST, 'run-id'), { recursive: true, force: true });
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
