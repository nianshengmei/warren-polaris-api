/* 局域网共享：解锁这条路的真浏览器验收（1.2.4 回归）。
 *
 * 为什么单独一个脚本：宿主的 iframe 是 sandbox="allow-scripts"（无 allow-modals），
 * 原生 window.prompt / confirm 被静默吞掉 —— 表现就是「点『解锁』毫无反应」。
 * 这里盯死三件事：
 *   1. 点解锁必须弹出 DOM 模态框（不是原生 prompt）
 *   2. 口令框是 type=password，口令错要报「口令不对」，对了才变「已解锁」
 *   3. 取消（Esc）要让 await 的流程回到 null，不能把按钮永远挂住
 *
 * 跑：先起 dev-server（PORT=8899），再 node verify-ui/check-unlock.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME, HERE } from './_env.mjs';

const ID_FILE = path.join(WORK, '.wpa-share', 'identity.json');
const BASE = 'http://127.0.0.1:8899';

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
};

fs.rmSync(path.join(WORK, '.wpa-share'), { recursive: true, force: true });

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) { console.error('dev-server 没起来。先跑：PORT=8899 node dev/dev-server.mjs'); process.exit(2); }

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();

/* 任何原生弹窗出现 = 修复被回退。记下来并立即关掉，免得测试挂住。 */
const nativeDialogs = [];
page.on('dialog', async (d) => { nativeDialogs.push(d.type() + ':' + d.message()); await d.dismiss(); });
const errs = [];
page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));

const openMe = async () => {
  /* 顶栏按钮的 onclick 是 app.js 初始化时才挂上的（DOMContentLoaded 之后约 0.2s），
     加载刚完就点会打在空气上 —— 等它真的挂上再点，否则测试自己会偶发失败。 */
  await page.waitForFunction(() => {
    const b = document.getElementById('lanBtn');
    return !!b && typeof b.onclick === 'function';
  }, { timeout: 15000 });
  await page.click('#lanBtn');
  await page.waitForSelector('#lanPage.on', { timeout: 4000 });
  await page.click('.lp-tab[data-tab="me"]');
  await page.waitForSelector('#lpBody', { timeout: 3000 });
};
const bodyText = () => page.textContent('#lpBody');

console.log('\n[建身份]');
await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#lanBtn', { timeout: 15000 });
await openMe();

/* 导入入口只在「还没有身份」这张卡上，所以趁现在测：多行框 + Enter 留在框里 + Esc 取消 */
console.log('\n[导入：多行框 + Enter 换行]');
await page.click('#lpImport');
await page.waitForSelector('#modalBg.open', { timeout: 3000 });
check('导入用 textarea（整段 JSON 要能换行）', !!(await page.$('#modalBg textarea')));
await page.click('#modalBg textarea');
await page.keyboard.press('Enter');
await page.waitForTimeout(150);
check('多行框里 Enter 不会提交', !!(await page.$('#modalBg.open')));
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('#modalBg.open'), { timeout: 3000 });
check('Esc 取消导入后仍是「没有身份」', /还没有本机身份/.test(await bodyText()));

await page.fill('#lpName', 'unlocker');
await page.fill('#lpNewPass', 'pass123456');
await page.fill('#lpNewPass2', 'pass123456');
await page.click('#lpCreate');
await page.waitForFunction(() => /已解锁/.test(document.querySelector('#lpBody').textContent), { timeout: 15000 });
check('身份建好即解锁', /已解锁/.test(await bodyText()));

console.log('\n[刷新后应回到已锁定]');
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('#lanBtn', { timeout: 15000 });
await openMe();
const locked = await bodyText();
check('刷新后显示已锁定', /已锁定/.test(locked));
check('锁定态给出解锁按钮', !!(await page.$('#lpUnlock')));
check('身份文件已落盘', fs.existsSync(ID_FILE));
check('身份文件不含明文口令', !/pass123456/.test(fs.readFileSync(ID_FILE, 'utf8')));

console.log('\n[点解锁]');
await page.click('#lpUnlock');
let opened = true;
try { await page.waitForSelector('#modalBg.open', { timeout: 3000 }); } catch (e) { opened = false; }
check('点解锁弹出模态框（不是原生 prompt）', opened);
check('没有触发原生弹窗', nativeDialogs.length === 0, nativeDialogs);
if (opened) {
  const type = await page.getAttribute('#modalBg input', 'type');
  check('口令框是 password', type === 'password', type);
  const focused = await page.evaluate(() => document.activeElement && document.activeElement.id === '' && document.activeElement.tagName);
  check('焦点已落进口令框', focused === 'INPUT', focused);

  /* 先输错：必须报「口令不对」且仍锁着 */
  await page.fill('#modalBg input', 'wrong-pass');
  await page.click('#modalBg [data-act="ok"]');
  await page.waitForFunction(() => /口令不对/.test(document.querySelector('#lpBody').textContent), { timeout: 15000 });
  const wrong = await bodyText();
  check('口令错报「口令不对」', /口令不对/.test(wrong));
  check('口令错不解锁', !!(await page.$('#lpUnlock')));

  /* 再输对 */
  await page.click('#lpUnlock');
  await page.waitForSelector('#modalBg.open', { timeout: 3000 });
  await page.fill('#modalBg input', 'pass123456');
  await page.click('#modalBg [data-act="ok"]');
  await page.waitForFunction(() => /已解锁/.test(document.querySelector('#lpBody').textContent), { timeout: 15000 });
  check('口令对了就解锁', /已解锁/.test(await bodyText()));
  check('模态框已关掉', !(await page.$('#modalBg.open')));
}

console.log('\n[取消要能回到 null]');
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForSelector('#lanBtn', { timeout: 15000 });
await openMe();
await page.click('#lpUnlock');
await page.waitForSelector('#modalBg.open', { timeout: 3000 });
await page.keyboard.press('Escape');
await page.waitForFunction(() => !document.querySelector('#modalBg.open'), { timeout: 3000 });
check('Esc 关掉模态框', !(await page.$('#modalBg.open')));
check('取消后仍锁着（不会误判成解锁）', !!(await page.$('#lpUnlock')));

check('全过程没有原生弹窗', nativeDialogs.length === 0, nativeDialogs);
check('没有未捕获异常', errs.length === 0, errs);

await page.screenshot({ path: path.join(HERE, 'unlock-after.png') });
await browser.close();
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
