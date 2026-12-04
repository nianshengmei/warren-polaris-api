/* verify-ui/check-method-xss.mjs — 方法名不能把标记打进 DOM
 *
 * 跑：node verify-ui/check-method-xss.mjs
 *
 * 背景（1.2.5 复审第 1 条的漏网）：
 *   renderTabs / renderSidebar 用模板字符串写 innerHTML，
 *   `${t.method}` / `${r.method}` 没转义，而 method 来自
 *   `curl -X '<img src=x onerror=…>'`（curl.js 原样收）或别人给的 Postman 备份。
 *   页面在持有 dbxPlugin.invoke 的 iframe 里 —— 等于把读写文件 + 任意 HTTP 交出去。
 *
 * 四道防线各钉一条：方法名净化（core）、导入净化（curl / importer）、
 * 渲染转义（标签页 / 侧栏）、以及旧数据（storage 里已存着坏 method）的自愈。
 */
import { chromium } from 'playwright-core';
import path from 'node:path';
import { ROOT, CHROME } from './_env.mjs';


let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const EVIL = '<img src=x onerror="window.__pwned=1">';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

await page.exposeFunction('hostInvoke', () => ({}));
await page.addInitScript(() => {
  const load = () => { try { return JSON.parse(sessionStorage.getItem('__mem') || '{}'); } catch (e) { return {}; } };
  const mem = new Map(Object.entries(load()));
  if (!mem.has('warren-polaris-api.state.v2')) {
    mem.set('warren-polaris-api.state.v2', {
      tabs: [], activeTab: null, collections: [], envs: [], activeEnv: null, ui: { migratedAt: 1 },
    });
  }
  const flush = () => sessionStorage.setItem('__mem', JSON.stringify(Object.fromEntries(mem)));
  window.__mem = mem;
  window.__memFlush = flush;
  window.dbxPlugin = {
    ready: Promise.resolve(), locale: 'zh-CN', theme: 'dark', context: {},
    invoke: (m, p) => window.hostInvoke(m, p),
    storage: {
      get: async (k) => (mem.has(k) ? mem.get(k) : null),
      set: async (k, v) => { mem.set(k, v); flush(); },
      delete: async (k) => { mem.delete(k); flush(); },
    },
  };
});

await page.goto('file:///' + ROOT + '/ui/index.html', { waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_API, null, { timeout: 15000 });
await page.waitForTimeout(600);

/* ---------- 1. methodColor：只产出合法类名 ---------- */
const cls = await page.evaluate((evil) => {
  const C = window.POLARIS_CORE;
  return {
    evil: C.methodColor(evil),
    normal: C.methodColor('post'),
    ws: C.methodColor('websocket'),
    empty: C.methodColor(''),
    cleanEvil: C.cleanMethod(evil),
    cleanOk: C.cleanMethod('patch'),
  };
}, EVIL);
check('methodColor 里没有引号 / 空格 / 尖括号', /^m-[A-Z]+$/.test(cls.evil), cls.evil);
check('普通方法照常（m-POST）', cls.normal === 'm-POST', cls.normal);
check('WEBSOCKET 照常', cls.ws === 'm-WEBSOCKET', cls.ws);
check('空值兜底 GET', cls.empty === 'm-GET', cls.empty);
check('cleanMethod 拒掉恶意串', cls.cleanEvil === '', cls.cleanEvil);
check('cleanMethod 保留合法方法', cls.cleanOk === 'PATCH', cls.cleanOk);

/* ---------- 2. curl -X 是恶意串 ---------- */
const fromCurl = await page.evaluate((evil) => {
  const r = window.POLARIS_CURL.parseCurl("curl -X '" + evil + "' -d '{\"a\":1}' https://shop.test/x");
  return { method: r.method, hasImg: /<img/i.test(r.method) };
}, EVIL);
check('curl 的 -X 恶意值被净化', fromCurl.method === 'POST' && !fromCurl.hasImg, fromCurl);

/* ---------- 3. 打开一个带恶意 method 的 tab：标签页里不能出现 img ---------- */
await page.evaluate((evil) => {
  window.POLARIS_API.addTab({ method: evil, url: 'https://shop.test/x', name: 'xss 探针' });
}, EVIL);
await page.waitForTimeout(400);
const tabBar = await page.evaluate(() => ({
  imgs: document.querySelectorAll('#tabs img, #tabbar img').length,
  pwned: !!window.__pwned,
  text: (document.querySelector('#tabs .tm, #tabbar .tm') || {}).textContent,
}));
check('标签页里没有 img 元素', tabBar.imgs === 0, tabBar);
check('标签页里 onerror 没被执行', tabBar.pwned === false, tabBar);
check('方法名回落成 GET 并显示为文本', tabBar.text === 'GET', tabBar.text);

/* ---------- 4. 侧栏：同样的恶意值 ---------- */
await page.waitForTimeout(400);
await page.evaluate((evil) => {
  const snap = JSON.parse(JSON.stringify(window.__mem.get('warren-polaris-api.state.v2')));
  snap.collections = [{
    id: 'g1', name: 'xss 组', collapsed: false, path: '', kind: 'http',
    requests: [{ id: 'r1', name: '探针', method: evil, url: 'https://shop.test/x', headers: [], params: [], tag: '' }],
  }];
  window.__mem.set('warren-polaris-api.state.v2', snap);
  window.__memFlush();
}, EVIL);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_API, null, { timeout: 15000 });
await page.waitForTimeout(800);
const side = await page.evaluate(() => ({
  imgs: document.querySelectorAll('#tree .req-item img').length,
  pwned: !!window.__pwned,
  text: (document.querySelector('#tree .req-item .mb') || {}).textContent,
  html: (document.querySelector('#tree .req-item') || {}).innerHTML || '',
}));
check('侧栏里没有 img 元素', side.imgs === 0, side);
check('侧栏里 onerror 没被执行', side.pwned === false, side);
check('恶意串以字面量出现在方法格', side.text === EVIL, side.text);
check('方法格的 class 干净（只有 m- 加字母，注入不进去）', /class="mb m-[A-Z]{1,12}"/.test(side.html), side.html.slice(0, 160));

console.log('\n[页面没报错]');
check('无 pageerror / console.error', errs.length === 0, errs.slice(0, 3));

await browser.close();
console.log(`\n${pass} 项通过，${fail} 项失败`);
process.exit(fail ? 1 : 0);
