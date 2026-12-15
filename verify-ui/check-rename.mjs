/* verify-ui/check-rename.mjs — 接口名有常驻入口，且四个入口改的都是同一个名字
 *
 * 跑：先起 dev-server（PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-rename.mjs
 *
 * 用户 2026-12-15 的现象：请求区最上面没有改接口名字的地方。
 * 以前只有侧栏 ✎ 会改 .http 里那一段的 ### 标题；双击 tab 只改内存里的 t.name，
 * 下一次按 mtime 刷新就被文件里的 ### 覆盖回去 —— 两处改名行为不一致。
 *
 * 这里在真 Chrome + 真文件系统里验：
 *   ① 顶部标题栏显示当前接口名与来源，点 ✎ 行内编辑；
 *   ② 提交后 .http 的 ###、tab、侧栏、标题栏四处同步；别的段一行不动；
 *   ③ 双击 tab、侧栏 ✎ 也走同一条链路，标题栏跟着变；
 *   ④ Esc / 空名 / 同名不落盘；
 *   ⑤ 未保存的新 tab 只改 tab 名，不动任何文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const FILE = path.join(WORK, 'rename.http');
const MAP = path.join(WORK, 'wpa-workspace.json');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const until = async (fn, ms = 5000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 100)); }
  return false;
};
/* dev-server 的原子写是「先删目标再 rename tmp」，中间有一小段文件不存在的窗口；
 * 轮询读到就当空串重试，别把它当成用例失败。 */
const disk = () => { try { return fs.readFileSync(FILE, 'utf8'); } catch (e) { return ''; } };

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) {
  console.error('dev-server 没起来。先跑：PORT=8899 node dev/dev-server.mjs');
  process.exit(2);
}

const ORIGINAL = [
  '# 改名验收',
  '',
  '### 清空接口',
  '# @interface_id clr00001  接口身份，用于关联调用历史',
  'POST http://127.0.0.1:8899/api/echo',
  'Content-Type: application/json',
  '',
  '{"a":1}',
  '',
  '### 白名单',
  '# @interface_id wht00001  接口身份，用于关联调用历史',
  'GET http://127.0.0.1:8899/api/echo',
  ''
].join('\n');
/* 侧栏只认映射，光把文件放进目录不会出现。跑完恢复原映射。 */
const mapBackup = fs.existsSync(MAP) ? fs.readFileSync(MAP, 'utf8') : null;
const map = mapBackup ? JSON.parse(mapBackup) : { version: 1, folders: [], unfiled: [] };
map.unfiled = Array.from(new Set([...(map.unfiled || []), 'rename.http']));
fs.writeFileSync(MAP, JSON.stringify(map, null, 2) + '\n', 'utf8');
fs.writeFileSync(FILE, ORIGINAL, 'utf8');

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

const title = () => page.locator('#titleName').textContent();
const hint = () => page.locator('#titleHint').textContent();
const tabNames = () => page.locator('.rtab .tn').allTextContents();
const sideNames = () => page.locator('#tree .req-item .rn').allTextContents();
const askRename = async (name) => {
  await page.fill('#modalBg .modal input', name);
  await page.click('#modalBg .modal [data-act="ok"]');
};
const titleRename = async (name, key = 'Enter') => {
  await page.click('#titleEdit');
  await page.fill('#titleInput', name);
  await page.keyboard.press(key);
};
/* 文件先落盘，之后才 patchGroup → 同步标题栏；别拿「文件已写」当「UI 已刷新」 */
const waitTitle = (name) => page.waitForFunction(
  (n) => { const e = document.querySelector('#titleName'); return !!e && e.textContent === n; },
  name, { timeout: 6000 }
).catch(() => {});

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_EDITOR && !!document.querySelector('#titleEdit'), null, { timeout: 15000 });
await page.waitForTimeout(700);

/* ---------- 1. 顶部标题栏 ---------- */
console.log('\n[标题栏]');
check('标题栏常驻且带说明', await page.locator('#titlebar .tb-cap').textContent() === '接口');
check('初始显示未命名请求', (await title()) === '未命名请求', await title());
check('小按钮就在标题旁边', await page.locator('#titlebar #titleName + #titleEdit').count() === 1);
check('未保存时提示写入时机', /未保存/.test(await hint()), await hint());

const item = page.locator('#tree .req-item').filter({ hasText: '清空接口' });
check('映射里的文件出现在侧栏', await item.count() >= 1);
await item.first().locator('.rn').click();
await page.waitForTimeout(500);
check('点侧栏后标题栏跟着换', (await title()) === '清空接口', await title());
check('标题栏显示来源文件', /来自 rename\.http/.test(await hint()), await hint());

/* ---------- 2. 点 ✎ 改名：四处同步 ---------- */
console.log('\n[✎ 改名]');
await titleRename('清空卡片');
const wrote = await until(() => disk().includes('### 清空卡片'));
check('改名写回了 .http 的 ### 标题', wrote);
await waitTitle('清空卡片');
const after = disk();
check('旧标题不再出现', !after.includes('### 清空接口'));
check('第二段标题仍在', after.includes('### 白名单'));
const second = (t) => t.slice(t.indexOf('### 白名单'));
check('别的段一行不动', second(after) === second(ORIGINAL), {
  after: second(after).slice(0, 90), orig: second(ORIGINAL).slice(0, 90)
});
check('身份行没被洗掉', after.includes('# @interface_id clr00001'));
check('标题栏同步', (await title()) === '清空卡片', await title());
check('tab 同步', (await tabNames()).includes('清空卡片'), await tabNames());
check('侧栏同步', (await sideNames()).includes('清空卡片'), await sideNames());
check('状态条说明改名', /已重命名/.test((await page.locator('#statusMsg').textContent()) || ''));

/* ---------- 3. 其它入口走同一条链路 ---------- */
console.log('\n[统一链路]');
await page.locator('.rtab.active .tn').dblclick();
await askRename('双击 tab 的名字');
check('双击 tab 也落盘', await until(() => disk().includes('### 双击 tab 的名字')));
await waitTitle('双击 tab 的名字');
check('双击 tab 后标题栏同步', (await title()) === '双击 tab 的名字', await title());
check('双击 tab 后侧栏同步', (await sideNames()).includes('双击 tab 的名字'), await sideNames());

const side = page.locator('#tree .req-item').filter({ hasText: '双击 tab 的名字' });
/* .rr 是 hover 才显形的按钮，直接 DOM 点击（与 check-lan 同一套做法） */
await side.first().locator('.rr').evaluate(el => el.click());
await askRename('侧栏改名');
check('侧栏 ✎ 落盘', await until(() => disk().includes('### 侧栏改名')));
await waitTitle('侧栏改名');
check('侧栏 ✎ 后标题栏同步', (await title()) === '侧栏改名', await title());
check('侧栏 ✎ 后 tab 同步', (await tabNames()).includes('侧栏改名'), await tabNames());

/* ---------- 4. 取消 / 空名 / 同名不落盘 ---------- */
console.log('\n[不落盘]');
const beforeCancel = disk();
await titleRename('不该落盘', 'Escape');
await page.waitForTimeout(400);
check('Esc 取消不改文件', disk() === beforeCancel);
check('Esc 取消不改标题', (await title()) === '侧栏改名', await title());
check('Esc 后输入框已收起', await page.locator('#titleInput').count() === 0);

await titleRename('');
await page.waitForTimeout(400);
check('空名不改文件', disk() === beforeCancel);
check('空名不改标题', (await title()) === '侧栏改名', await title());

await titleRename('侧栏改名');
await page.waitForTimeout(400);
check('同名不改文件', disk() === beforeCancel);

/* ---------- 5. 未保存的新 tab ---------- */
console.log('\n[未保存 tab]');
await page.click('.tab-add');
await page.click('#tabAddMenu .tabadd-item:first-child');
await page.waitForTimeout(300);
check('新 tab 标题栏提示未保存', /未保存/.test(await hint()), await hint());
const beforeNew = disk();
await titleRename('新接口名');
await page.waitForTimeout(400);
check('未保存 tab 改名不动文件', disk() === beforeNew);
check('未保存 tab 改名后标题栏更新', (await title()) === '新接口名', await title());
check('未保存 tab 改名后 tab 更新', (await tabNames()).includes('新接口名'), await tabNames());

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
/* 恢复映射时顺手摘掉这次加的那条：中途崩过一次的话 backup 里可能已经带着它 */
if (mapBackup != null) {
  const back = JSON.parse(mapBackup);
  back.unfiled = (back.unfiled || []).filter(x => x !== 'rename.http');
  fs.writeFileSync(MAP, JSON.stringify(back, null, 2) + '\n', 'utf8');
} else fs.rmSync(MAP, { force: true });
fs.rmSync(FILE, { force: true });
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
