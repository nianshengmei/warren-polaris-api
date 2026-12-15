/* verify-ui/check-live-sync.mjs — .http 的改动直接同步到接口页面，不再有二选一
 *
 * 跑：先起 dev-server（HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-live-sync.mjs
 *
 * 用户 2026-12-15 的诉求：单机单用户，同时间只有自己控制，
 * 在 .http 里改完就应该直接同步到接口页面，不要再跳出「加载磁盘版本」。
 * 真 Chrome + 真文件验：
 *   ① 干净 tab：浮层改 URL 保存 → 接口页面直接跟上；
 *   ② 脏 tab：接口页面有草稿时，浮层保存仍然以 .http 为准，草稿被覆盖、脏标记清掉；
 *   ③ 外部改盘（等价于另一处自己改的）：浮层自动采用较新内容，不弹「载入磁盘版本」，
 *      接口页面也跟着同步；
 *   ④ 全程没有冲突栏 / 覆盖或载入按钮 / ⚠ 记号。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const FILE = path.join(WORK, 'live-sync.http');
const MAP = path.join(WORK, 'wpa-workspace.json');
const U0 = 'http://127.0.0.1:8899/api/echo?from=origin';
const U1 = 'http://127.0.0.1:8899/api/echo?from=http';
const U2 = 'http://127.0.0.1:8899/api/echo?from=http2';
const U3 = 'http://127.0.0.1:8899/api/echo?from=outside';

const ORIGINAL = [
  '# 单机同步验收',
  '# @file_id livesync1',
  '',
  '### 同步甲',
  '# @interface_id sync0001',
  'GET ' + U0,
  '',
  '### 同步乙',
  '# @interface_id sync0002',
  'GET http://127.0.0.1:8899/api/echo?from=second',
  ''
].join('\n');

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

/* 侧栏只认映射，跑完恢复原映射 */
const mapBackup = fs.existsSync(MAP) ? fs.readFileSync(MAP, 'utf8') : null;
const map = mapBackup ? JSON.parse(mapBackup) : { version: 1, folders: [], unfiled: [] };
map.unfiled = Array.from(new Set([...(map.unfiled || []), 'live-sync.http']));
fs.writeFileSync(MAP, JSON.stringify(map, null, 2) + '\n', 'utf8');
fs.writeFileSync(FILE, ORIGINAL, 'utf8');

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

const url = () => page.locator('#url').inputValue();
const status = () => page.locator('#statusMsg').textContent();
const state = () => page.evaluate(() => {
  const b = document.querySelector('#docConflict');
  return {
    conflictShown: !!b && b.style.display !== 'none' && !!b.innerHTML,
    conflictText: b ? b.textContent : '',
    pickButtons: document.querySelectorAll('#docConflict [data-act], .pa-fe-cf-btn').length,
    conflictSlot: !!document.querySelector('#paFeConflict'),
    warnTab: document.querySelectorAll('.rtab.active .conflict').length,
    dirtyTab: document.querySelectorAll('.rtab.active .dirty').length,
    editorConflict: window.POLARIS_EDITOR ? (window.POLARIS_EDITOR.state.conflict ?? null) : 'NO_EDITOR'
  };
});
const noChoiceUI = async (label) => {
  const s = await state();
  check(label + '：不出现冲突栏', s.conflictShown === false, s.conflictText);
  check(label + '：没有加载/载入/覆盖按钮', s.pickButtons === 0, s.pickButtons);
  check(label + '：浮层没有冲突条容器', s.conflictSlot === false);
  check(label + '：tab 上没有 ⚠ 记号', s.warnTab === 0);
  check(label + '：编辑器没有 conflict 状态', s.editorConflict === null, s.editorConflict);
};
/* 像人一样在源码 textarea 里改字：走 onInput，自动保存与去重都照常生效 */
const editInEditor = (text) => page.evaluate((t) => {
  const ta = document.querySelector('#paFeText');
  ta.focus();
  ta.value = t;
  ta.dispatchEvent(new Event('input', { bubbles: true }));
}, text);
const saveEditor = async () => {
  await page.evaluate(async () => { await window.POLARIS_EDITOR.save(); });
  await page.waitForTimeout(600);          /* 150ms 合帧刷新 + 扫目录 + 同步 tab */
};
const waitUrl = (u) => page.waitForFunction(
  (x) => { const e = document.querySelector('#url'); return !!e && e.value === x; },
  u, { timeout: 6000 }
).catch(() => {});

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_EDITOR && !!window.POLARIS_DOCS, null, { timeout: 15000 });
await page.waitForTimeout(700);

/* ---------- 1. 侧栏打开这一段，接口页面拿到原始 URL ---------- */
console.log('\n[初始]');
const item = page.locator('#tree .req-item').filter({ hasText: '同步甲' });
check('映射里的文件出现在侧栏', await item.count() >= 1);
await item.first().locator('.rn').click();
await page.waitForTimeout(500);
check('接口页面显示文件里的 URL', (await url()) === U0, await url());
check('标题栏是这一段的名字', (await page.locator('#titleName').textContent()) === '同步甲');

const opened = await page.evaluate(async (p) => {
  await window.POLARIS_EDITOR.openPath(p);
  await new Promise((r) => setTimeout(r, 400));
  return { path: window.POLARIS_EDITOR.state.path, text: window.POLARIS_EDITOR.state.text };
}, FILE);
check('.http 浮层打开了同一个文件', opened.path === FILE && opened.text === ORIGINAL, opened.path);
await noChoiceUI('初始状态');

/* ---------- 2. 干净 tab：浮层改 URL 保存 → 接口页面直接跟上 ---------- */
console.log('\n[干净 tab 直接同步]');
await editInEditor(ORIGINAL.replace(U0, U1));
await saveEditor();
check('文件真的写成了新 URL', fs.readFileSync(FILE, 'utf8').includes(U1));
await waitUrl(U1);
check('接口页面 URL 跟着 .http 变了', (await url()) === U1, await url());
check('状态条说明了同步', /已同步|文件内容已更新/.test((await status()) || ''), await status());
await noChoiceUI('同步之后');

/* ---------- 3. 脏 tab：接口页面有草稿，.http 仍然赢 ---------- */
console.log('\n[脏 tab 以 .http 为准]');
await page.fill('#url', 'http://127.0.0.1:8899/api/echo?draft=1');
await page.waitForTimeout(150);
check('草稿让 tab 变成脏状态', (await state()).dirtyTab === 1, await state());
check('草稿只是内存里的，文件没动', !fs.readFileSync(FILE, 'utf8').includes('draft=1'));

const disk1 = fs.readFileSync(FILE, 'utf8');
await editInEditor(disk1.replace(U1, U2));
await saveEditor();
await waitUrl(U2);
check('接口页面被 .http 覆盖成新 URL（草稿不再留着）', (await url()) === U2, await url());
check('脏标记被清掉', (await state()).dirtyTab === 0, await state());
check('文件里没有草稿内容', !fs.readFileSync(FILE, 'utf8').includes('draft=1'));
await noChoiceUI('脏 tab 同步之后');

/* ---------- 4. 外部改盘：自动采用较新内容，不弹二选一 ---------- */
console.log('\n[外部改盘自动收口]');
const disk2 = fs.readFileSync(FILE, 'utf8');
fs.writeFileSync(FILE, disk2.replace(U2, U3), 'utf8');   /* 模拟同一用户在别处保存了这一版 */
await saveEditor();
const es = await page.evaluate(() => ({
  text: window.POLARIS_EDITOR.state.text,
  dirty: window.POLARIS_EDITOR.state.dirty,
  conflict: window.POLARIS_EDITOR.state.conflict ?? null
}));
check('浮层自动采用磁盘较新内容', es.text.includes(U3) && !es.text.includes(U2), es.text.slice(0, 120));
check('采用后不是脏状态', es.dirty === false, es.dirty);
check('没有 conflict 状态', es.conflict === null, es.conflict);
check('磁盘没被浮层旧内容覆盖', fs.readFileSync(FILE, 'utf8').includes(U3));
await waitUrl(U3);
check('接口页面也同步到较新内容', (await url()) === U3, await url());
await noChoiceUI('外部改盘之后');
check('第二段始终没被动过', fs.readFileSync(FILE, 'utf8').includes('from=second'));

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
fs.rmSync(FILE, { force: true });
if (mapBackup == null) fs.rmSync(MAP, { force: true });
else fs.writeFileSync(MAP, mapBackup, 'utf8');
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
