/* verify-ui/check-editor-split.mjs — 把 .http 面板拉高，响应区跟着变矮（不是被盖住）
 *
 * 跑：先起 dev-server（HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-editor-split.mjs
 *
 * 用户 2026-12-14 的诉求：拉大上面的 .http 之后，下面的响应区要跟着变小，
 * 而不是被浮层盖住 —— 否则每次都得把 .http 再拉回去才找得到响应结果。
 *
 * 验的是几何关系，不是某个函数被调用过：
 *   ① 浮层底边 = 响应区上沿（一像素都不重叠）；
 *   ② 拖下把手 dy → 请求区 +dy、响应区 -dy，两者之和不变（总高没被顶出去）；
 *   ③ 拉到底也不会把响应区压成 0（留 MIN_RES 的可视高度）；
 *   ④ 双击复位回默认高度；
 *   ⑤ 收起浮层后拖分隔条，重新展开时浮层仍贴着响应区上沿（两个把手同一套规则）；
 *   ⑥ 切左右分栏时把手藏起来（没有上下可拉的量）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const FILE = path.join(WORK, 'split-drag.http');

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

fs.writeFileSync(FILE, [
  '# 分割条用例',
  '# @file_id splitfile1',
  '',
  '### 甲',
  '# @name 甲',
  '# @interface_id split001',
  'GET http://127.0.0.1:8899/api/echo',
  '',
  '### 乙',
  '# @name 乙',
  '# @interface_id split002',
  'GET http://127.0.0.1:8899/api/echo',
  ''
].join('\n'), 'utf8');

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_EDITOR && !!window.POLARIS_LAYOUT, null, { timeout: 15000 });
await page.waitForTimeout(400);

/* 几何快照：全部取整，比较时留 2px 的舍入余量 */
const geo = () => page.evaluate(() => {
  const r = (s) => {
    const e = document.querySelector(s);
    if (!e) return null;
    const b = e.getBoundingClientRect();
    return { top: Math.round(b.top), bottom: Math.round(b.bottom), h: Math.round(b.height) };
  };
  const L = window.POLARIS_LAYOUT;
  return {
    work: r('.work'), split: r('#split'), req: r('.req-region'), res: r('.res-region'),
    div: r('#divider'), pane: r('#fileEditorPane'), grip: r('#paFeGrip'),
    apiReqH: L.reqH(), box: L.box(),
    gripHidden: (() => { const g = document.querySelector('#paFeGrip'); return !g || g.classList.contains('off'); })()
  };
});

async function dragGrip(dy) {
  const gb = await page.locator('#paFeGrip').boundingBox();
  if (!gb) throw new Error('#paFeGrip 不可见，拿不到可拖的位置');
  const x = gb.x + gb.width / 2, y = gb.y + gb.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 14 });
  await page.mouse.up();
  await page.waitForTimeout(240);
}

/* ---------- 1. 打开文件：浮层贴住响应区上沿 ---------- */
console.log('\n[初始]');
const opened = await page.evaluate((p) => window.POLARIS_EDITOR.openPath(p), FILE);
await page.waitForTimeout(700);
const g0 = await geo();

check('文件在编辑器里打开', opened !== false, opened);
check('浮层有高度（不是收起状态）', !!g0.pane && g0.pane.h > 120, g0.pane);
check('浮层底边 = 响应区上沿（1px 都不重叠）',
  Math.abs(g0.pane.bottom - g0.res.top) <= 2, { paneBottom: g0.pane.bottom, resTop: g0.res.top });
check('三个区域高度之和 = split 总高（没有东西被顶出视野）',
  Math.abs((g0.req.h + g0.div.h + g0.res.h) - g0.split.h) <= 2,
  { sum: g0.req.h + g0.div.h + g0.res.h, split: g0.split.h });
check('把手可拖（没有藏起来）', !g0.gripHidden, g0.grip);

/* ---------- 2. 往下拖 120：请求区变高、响应区变矮 ---------- */
console.log('\n[向下拖 120]');
const want = 120;
await dragGrip(want);
const g1 = await geo();

const dReq = g1.req.h - g0.req.h;
const dRes = g1.res.h - g0.res.h;
check('请求区变高约 120', Math.abs(dReq - want) <= 6, { dReq, before: g0.req.h, after: g1.req.h });
check('响应区跟着变矮约 120（不是被盖住）', Math.abs(dRes + want) <= 6, { dRes, before: g0.res.h, after: g1.res.h });
check('两者一增一减、总量不变', Math.abs(dReq + dRes) <= 2, { dReq, dRes });
check('浮层底边仍然贴在响应区上沿（拉完还能看见结果）',
  Math.abs(g1.pane.bottom - g1.res.top) <= 2, { paneBottom: g1.pane.bottom, resTop: g1.res.top });
check('浮层自己确实变高了', g1.pane.h - g0.pane.h >= want - 6, { before: g0.pane.h, after: g1.pane.h });
check('响应区底边没有跑出工作区', g1.res.bottom <= g1.work.bottom + 1, { res: g1.res, work: g1.work });

/* ---------- 3. 一直拖到底：响应区留得住最小高度 ---------- */
console.log('\n[拖到底]');
await dragGrip(4000);
const g2 = await geo();
check('请求区停在夹取上限', Math.abs(g2.apiReqH - g2.box.max) <= 2, { reqH: g2.apiReqH, max: g2.box.max });
check('拉到底响应区仍有至少 MIN_RES 可视高度（不会压成 0）', g2.res.h >= 112, { resH: g2.res.h });
check('拉到底也没有盖住响应区', Math.abs(g2.pane.bottom - g2.res.top) <= 2,
  { paneBottom: g2.pane.bottom, resTop: g2.res.top });
check('拉到底 total 还是 split 的高', Math.abs((g2.req.h + g2.div.h + g2.res.h) - g2.split.h) <= 2,
  { sum: g2.req.h + g2.div.h + g2.res.h, split: g2.split.h });

/* ---------- 4. 双击复位 ---------- */
console.log('\n[双击复位]');
const gb = await page.locator('#paFeGrip').boundingBox();
await page.mouse.dblclick(gb.x + gb.width / 2, gb.y + gb.height / 2);
await page.waitForTimeout(320);
const g3 = await geo();
check('复位回 240', Math.abs(g3.apiReqH - 240) <= 2, g3.apiReqH);
check('复位后响应区回到初始高度', Math.abs(g3.res.h - g0.res.h) <= 3, { now: g3.res.h, init: g0.res.h });
check('复位后浮层仍贴着响应区上沿', Math.abs(g3.pane.bottom - g3.res.top) <= 2,
  { paneBottom: g3.pane.bottom, resTop: g3.res.top });

/* ---------- 5. 收起浮层后拖分隔条：两个把手同一套规则 ---------- */
console.log('\n[分隔条]');
await page.evaluate(() => window.POLARIS_EDITOR.collapse());
await page.waitForTimeout(500);
const dv = await page.locator('#divider').boundingBox();
await page.mouse.move(dv.x + dv.width / 2, dv.y + dv.height / 2);
await page.mouse.down();
await page.mouse.move(dv.x + dv.width / 2, dv.y + dv.height / 2 + 80, { steps: 10 });
await page.mouse.up();
await page.waitForTimeout(300);
const g4 = await geo();
check('拖分隔条也把请求区抬高约 80', Math.abs((g4.req.h - g3.req.h) - 80) <= 6, { d: g4.req.h - g3.req.h });
await page.evaluate(() => window.POLARIS_EDITOR.expand());
await page.waitForTimeout(600);
const g5 = await geo();
check('重新展开后浮层贴住新的响应区上沿（没留着旧位置）',
  Math.abs(g5.pane.bottom - g5.res.top) <= 2, { paneBottom: g5.pane.bottom, resTop: g5.res.top });
check('重新展开后浮层顶边仍在地址栏之上、高度随请求区一起长',
  Math.abs((g5.pane.h - g3.pane.h) - (g5.req.h - g3.req.h)) <= 3,
  { paneDelta: g5.pane.h - g3.pane.h, reqDelta: g5.req.h - g3.req.h });

/* ---------- 6. 左右分栏：把手藏起来 ---------- */
console.log('\n[左右分栏]');
await page.click('#layoutBtn');
await page.waitForTimeout(500);
const g6 = await geo();
check('切到左右分栏后把手隐藏', g6.gripHidden, g6.grip);
check('左右分栏下浮层不压响应区（横向排列）', g6.pane.right === undefined || g6.pane.bottom <= g6.work.bottom + 1,
  { pane: g6.pane, work: g6.work });
await page.click('#layoutBtn');
await page.waitForTimeout(400);

/* ---------- 7. 反向：把浮层做成「盖住」响应区，几何断言必须报出来 ---------- */
console.log('\n[反向验证]');
const bad = await page.evaluate(() => {
  const pane = document.querySelector('#fileEditorPane');
  if (!pane) return null;
  const rt = Math.round(document.querySelector('.res-region').getBoundingClientRect().top);
  pane.style.bottom = '0px';                    /* 旧做法：吃掉 bottom，请求区高度不变 */
  const pb = Math.round(pane.getBoundingClientRect().bottom);
  return { overlap: pb - rt, paneBottom: pb, resTop: rt };
});
check('旧做法（只吃 bottom）会盖住响应区，上面的几何断言抓得住', !!bad && bad.overlap > 40, bad);
await page.evaluate(() => {
  const pane = document.querySelector('#fileEditorPane');
  if (pane) pane.style.bottom = '';
  window.POLARIS_LAYOUT.setReqH(240, false);
});

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
fs.rmSync(FILE, { force: true });
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
