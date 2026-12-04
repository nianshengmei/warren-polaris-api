/* verify-ui/check-render.mjs — 渲染层不能把外部文本当 HTML
 *
 * 跑：node verify-ui/check-render.mjs
 *
 * 背景（1.2.5 安全复审第 1 条）：页面挂在持有 window.dbxPlugin.invoke 的 iframe 里
 * （读写文件 + 发任意 HTTP）。而 multipart 的 filename 来自请求体里的
 * Content-Disposition —— 请求体可以来自局域网投稿、Postman 导入、别人给的 .http。
 * 以前 `el(tag, cls, html)` 直接写 innerHTML，一个
 *   filename="<img src=x onerror=...>"
 * 就能拿到完整 sidecar 权限。
 *
 * 这里在真 Chrome 里验证：el / toast 对任何文本都只当文本。
 */
import { chromium } from 'playwright-core';
import path from 'node:path';
import { ROOT, CHROME } from './_env.mjs';


let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const PAYLOAD = '<img src=x onerror="window.__pwned=1">';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

await page.goto('file:///' + ROOT + '/ui/index.html', { waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_CORE, null, { timeout: 15000 });

/* ---------- el：文本就是文本 ---------- */

const r1 = await page.evaluate((payload) => {
  const { el, elH } = window.POLARIS_CORE;
  const a = el('span', 'probe', payload);
  const b = elH('span', 'probe', '<b>ok</b>');
  document.getElementById('root').appendChild(a);
  document.getElementById('root').appendChild(b);
  return {
    text: a.textContent,
    imgs: a.querySelectorAll('img').length,
    childTags: Array.prototype.map.call(a.childNodes, (n) => n.nodeName),
    htmlWorks: b.querySelectorAll('b').length
  };
}, PAYLOAD);

check('el 不创建元素节点（只写 textContent）', r1.childTags.length === 1 && r1.childTags[0] === '#text', r1.childTags);
check('el 里没有 img', r1.imgs === 0, r1.imgs);
check('el 保留了原文字（显示成字面量）', r1.text === PAYLOAD, r1.text);
check('elH 仍能渲染真标记（内联 SVG / 高亮需要）', r1.htmlWorks === 1, r1.htmlWorks);

/* ---------- toast：同理 ---------- */

const r2 = await page.evaluate((payload) => {
  window.POLARIS_CORE.toast(payload);
  const t = document.getElementById('toast');
  return { imgs: t.querySelectorAll('img').length, text: t.textContent };
}, PAYLOAD);

check('toast 不解析 HTML', r2.imgs === 0, r2.imgs);
check('toast 显示原文', r2.text === PAYLOAD, r2.text);

/* ---------- 页面真的没被 XSS 打中 ---------- */

const pwned = await page.evaluate(() => window.__pwned === 1);
check('onerror 没有被执行', !pwned);

/* ---------- multipart 的文件名：解析 → 显示，全程是文本 ---------- */

const r3 = await page.evaluate(() => {
  const H = window.POLARIS_HTTP;
  const body = '--X\r\nContent-Disposition: form-data; name="f"; filename="<img src=x onerror=alert(1)>.txt"\r\n\r\nhi\r\n--X--\r\n';
  /* 解析器只负责取出 filename，这里断言它原样保留（不做「清洗」——
     清洗应该在渲染层，因为文件名本来就可以合法地含 < >） */
  const got = H.parseMultipart ? H.parseMultipart(body, 'X') : null;
  const one = got && got.parts && got.parts[0];
  const fn = one ? one.filename : '(no parseMultipart)';
  const node = window.POLARIS_CORE.el('span', 'mp-file-name', fn);
  return { fn, imgs: node.querySelectorAll('img').length, text: node.textContent };
});

check('multipart 的恶意 filename 渲染后不是元素', r3.imgs === 0, r3.fn);
check('恶意 filename 以字面量显示', /<img/.test(r3.text), r3.text);

check('页面没有 JS 报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
