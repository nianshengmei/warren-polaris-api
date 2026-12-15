/* verify-ui/check-export.mjs — 导出最近 10 次调用：多选 + 强制选地址 + 完整请求响应
 *
 * 跑：先起 dev-server（PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-export.mjs
 *
 * 真 Chrome + 真文件系统：往 _results/ 里放 12 份完整快照（比现有结果都新），
 * 验面板只列最近 10 条，勾选其中 2 条后另存为 history_{时间}.txt，
 * 文本里请求与响应一个字段都不少；取消另存为不写文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const RESULTS = path.join(WORK, '_results');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const txtFiles = () => fs.readdirSync(WORK).filter(n => /^history_\d{8}_\d{6}\.txt$/.test(n));

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) {
  console.error('dev-server 没起来。先跑：PORT=8899 node dev/dev-server.mjs');
  process.exit(2);
}

/* 12 份完整快照，savedAt 全部晚于现有结果，所以「最近 10 条」必然来自这一批。 */
fs.mkdirSync(RESULTS, { recursive: true });
const beforeTxt = new Set(txtFiles());
const base = Date.now();
const made = [];
for (let i = 0; i < 12; i++) {
  const name = 'exp-' + base + '-' + i + '.json';
  const entry = {
    id: 'exp-' + i, savedAt: base + i * 1000,
    request: {
      name: '导出用例 ' + i, method: i % 2 ? 'POST' : 'GET',
      url: 'https://example.test/api/' + i,
      headers: { 'Content-Type': 'application/json', 'X-Case': 'c' + i },
      body: '{"case":' + i + '}', bodyType: 'json',
      sourceFile: 'export-case.http', interfaceId: 'exp-id-' + i
    },
    response: {
      status: i % 3 === 0 ? 500 : 200, statusText: i % 3 === 0 ? 'Internal Server Error' : 'OK',
      ok: i % 3 !== 0, contentType: 'application/json',
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Resp': 'r' + i },
      text: '{"case":' + i + ',"ok":true}', size: 20 + i, timeMs: 10 + i,
      url: 'https://example.test/api/' + i
    }
  };
  const fp = path.join(RESULTS, name);
  fs.writeFileSync(fp, JSON.stringify(entry, null, 2), 'utf8');
  made.push(fp);
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_EXPORT && !!document.querySelector('#exportHistoryBtn'), null, { timeout: 15000 });
await page.waitForTimeout(500);

/* ---------- 1. 面板只列最近 10 条，默认全选 ---------- */
console.log('\n[最近 10 条]');
await page.click('#exportHistoryBtn');
await page.waitForSelector('.exp-row');
const rows = page.locator('.exp-row');
check('弹出导出面板', await page.locator('.modal.export-modal').count() === 1);
check('标题与说明就位', /导出调用历史/.test(await page.locator('.modal.export-modal h3').textContent()));
check('只列 10 条', await rows.count() === 10, await rows.count());
check('默认全部勾上', await page.locator('.exp-row input:checked').count() === 10);
check('计数显示 10 / 10', /已选 10 \/ 10 条/.test(await page.locator('.exp-count').textContent()));
check('导出按钮可用', await page.locator('.export-modal .btn.primary').isEnabled());
const firstUrl = await rows.nth(0).locator('.exp-url').textContent();
const lastUrl = await rows.nth(9).locator('.exp-url').textContent();
check('最新一条排最上', firstUrl === 'https://example.test/api/11', firstUrl);
check('第 10 条是倒数第 10 新', lastUrl === 'https://example.test/api/2', lastUrl);
const urls = await page.locator('.exp-url').allTextContents();
check('最旧两条不在列表里', !urls.includes('https://example.test/api/1') && !urls.includes('https://example.test/api/0'), urls);
check('第一行方法/状态正确', (await rows.nth(0).locator('.exp-method').textContent()) === 'POST' &&
  (await rows.nth(0).locator('.exp-st').textContent()) === '200');

/* ---------- 2. 多选：清空 / 全选 / 只勾 2 条 ---------- */
console.log('\n[多选]');
await page.locator('.export-modal .exp-mini').nth(1).click();     // 清空
check('清空后 0 条', /已选 0 \/ 10 条/.test(await page.locator('.exp-count').textContent()));
check('清空后导出按钮禁用', await page.locator('.export-modal .btn.primary').isDisabled());
check('清空后行变灰', await page.locator('.exp-row.off').count() === 10);
await page.locator('.export-modal .exp-mini').nth(0).click();     // 全选
check('全选后 10 条', /已选 10 \/ 10 条/.test(await page.locator('.exp-count').textContent()));
await page.locator('.export-modal .exp-mini').nth(1).click();
await rows.nth(0).locator('input').check();
await rows.nth(3).locator('input').check();
check('只勾 2 条', /已选 2 \/ 10 条/.test(await page.locator('.exp-count').textContent()));

/* ---------- 3. 导出：另存为 + 完整请求响应 ---------- */
console.log('\n[导出]');
await page.locator('.export-modal .btn.primary').click();
await page.waitForFunction(() => /已导出 2 条到/.test((document.querySelector('#statusMsg') || {}).textContent || ''), null, { timeout: 12000 });
const st = await page.locator('#statusMsg').textContent();
const m = String(st).match(/(history_\d{8}_\d{6}\.txt)/);
check('文件名是 history_{时间}.txt', !!m, st);
const outPath = m ? path.join(WORK, m[1]) : '';
check('文件真的写到了选中的地址', !!outPath && fs.existsSync(outPath));
const out = outPath && fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
check('头部写明 2 条', /记录条数: 2/.test(out));
check('两条编号 [1/2] [2/2]', /\[1\/2\]/.test(out) && /\[2\/2\]/.test(out));
check('只导出勾中的两条', out.includes('接口名称: 导出用例 11') && out.includes('接口名称: 导出用例 8'));
check('没勾中的不出现', !out.includes('接口名称: 导出用例 10') && !out.includes('接口名称: 导出用例 0'));
for (const s of ['--- REQUEST ---', 'POST https://example.test/api/11', 'X-Case: c11',
  'Body-Type: json', '{"case":11}', '来源文件: export-case.http', '接口 ID : exp-id-11']) {
  check('请求含 ' + s, out.includes(s));
}
for (const s of ['--- RESPONSE ---', 'HTTP 200 OK', 'ok=true', 'timeMs=21', 'size=31',
  'X-Resp: r11', 'Final-URL: https://example.test/api/11', '{"case":11,"ok":true}']) {
  check('响应含 ' + s, out.includes(s));
}
check('第一条是 11，第二条是 8', out.indexOf('接口名称: 导出用例 11') < out.indexOf('接口名称: 导出用例 8'));
check('结尾有汇总', /\(共 2 条，结束\)/.test(out));
check('导出后面板已关闭', await page.locator('.modal.export-modal').count() === 0);

/* ---------- 4. 强制选地址：取消就不写 ---------- */
console.log('\n[取消另存为]');
const beforeCancel = new Set(txtFiles());
await page.evaluate(() => {
  window.__exportOrigInvoke = window.DBXBridge.invoke;
  window.DBXBridge.invoke = (m, p, o) => m === 'http/pickFile'
    ? Promise.resolve({ cancelled: true })
    : window.__exportOrigInvoke(m, p, o);
});
await page.click('#exportHistoryBtn');
await page.waitForSelector('.exp-row');
await page.locator('.export-modal .btn.primary').click();
await page.waitForFunction(() => /已取消导出/.test((document.querySelector('#statusMsg') || {}).textContent || ''), null, { timeout: 12000 });
const afterCancel = txtFiles();
check('取消后没有新增 txt', afterCancel.length === beforeCancel.size &&
  afterCancel.every(n => beforeCancel.has(n)), { before: [...beforeCancel], after: afterCancel });
check('取消后面板仍在', await page.locator('.modal.export-modal').count() === 1);
await page.locator('.export-modal .btn.ghost').click();
await page.evaluate(() => { window.DBXBridge.invoke = window.__exportOrigInvoke; });

/* ---------- 5. 全选 10 条也只写 10 段 ---------- */
console.log('\n[全选 10 条]');
await page.click('#exportHistoryBtn');
await page.waitForSelector('.exp-row');
await page.locator('.export-modal .btn.primary').click();
await page.waitForFunction(() => /已导出 10 条到/.test((document.querySelector('#statusMsg') || {}).textContent || ''), null, { timeout: 12000 });
const m2 = String(await page.locator('#statusMsg').textContent()).match(/(history_\d{8}_\d{6}\.txt)/);
const all10 = m2 && fs.existsSync(path.join(WORK, m2[1])) ? fs.readFileSync(path.join(WORK, m2[1]), 'utf8') : '';
check('全选导出 10 条', /记录条数: 10/.test(all10) && /\[10\/10\]/.test(all10));
check('最旧两条仍被截掉', !/接口名称: 导出用例 [01]\n/.test(all10));
check('结尾汇总 10 条', /\(共 10 条，结束\)/.test(all10));

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
/* 只清自己造的文件，dev-workspace 里原有的结果与 txt 一个都不动 */
for (const f of made) fs.rmSync(f, { force: true });
for (const n of txtFiles()) if (!beforeTxt.has(n)) fs.rmSync(path.join(WORK, n), { force: true });
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
