/* verify-ui/check-body-switch.mjs — 切「文件」页不能把请求体吃掉
 *
 * 跑：node verify-ui/check-body-switch.mjs
 *
 * 用户反馈：JSON 里写好了请求体，点了一下「文件」（multipart）再点回「JSON」，
 * 内容就没了。根因是两个视图共用 t.body，空表单切出去时被序列化成
 * `--WarrenBoundary--`，把原文覆盖掉了。
 *
 * 这一组钉死四件事：
 *   1. 切进「文件」：body 原样保留（哪怕表格是空的）；
 *   2. 空表单切回「JSON」/「文本」：原文一个字都不少；
 *   3. 表单真的填了内容再切出去：才用表单内容替换 body（这才是用户想要的转换）；
 *   4. 旧版本留下的坏状态（bodyType=multipart 但 body 不是分段文本）：重载后自愈成「文本」。
 */
import { chromium } from 'playwright-core';
import path from 'node:path';
import { ROOT, CHROME } from './_env.mjs';


let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const JSON_BODY = '{\n  "msgId": "123",\n  "pageNo": 1\n}';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

/* 内存存储桩：这一组只关心 UI 状态，不需要真磁盘。
 * 用 sessionStorage 兜一层 —— addInitScript 每次导航都会重跑，纯内存的 Map
 * 在 reload 后就没了，而「重载自愈」恰好要跨一次 reload。 */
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
    /* http/request 记下入参 —— 这一组要验「切到文件页之后还能照原样发出去」 */
    invoke: (m, p) => {
      if (m === 'http/request') {
        window.__lastReq = p;
        return Promise.resolve({
          ok: true, status: 200, statusText: 'OK', headers: {}, body: '{"ok":1}',
          contentType: 'application/json', size: 7, timeMs: 3,
        });
      }
      if (m === 'http/defaultDirs') return Promise.resolve({ workDir: '', homeDir: '' });
      return window.hostInvoke(m, p);
    },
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

await page.evaluate((body) => {
  window.POLARIS_API.addTab({ method: 'POST', url: 'https://shop.test/msg', bodyType: 'json', body });
}, JSON_BODY);
await page.waitForTimeout(300);
await page.click('#reqSubtabs .subtab[data-rt="body"]');
await page.waitForTimeout(300);

/* Body 区那一排按钮：无 / JSON / 文本 / Form / 文件 */
const clickKind = (label) => page.evaluate((l) => {
  const b = [...document.querySelectorAll('.body-bar .seg button')].find((x) => x.textContent.trim() === l);
  if (!b) return false;
  b.click();
  return true;
}, label);
const tab = () => page.evaluate(() => {
  const t = window.POLARIS_API.getActiveTab();
  return { bodyType: t.bodyType, body: t.body, keep: t.mpKeepBody, parts: (t.mpParts || []).length };
});

console.log('\n[切进「文件」]');
check('按钮点得到', await clickKind('文件'));
await page.waitForTimeout(250);
let s = await tab();
check('bodyType 变成 multipart', s.bodyType === 'multipart', s);
check('原 JSON 一个字没动（还躺在 t.body 里）', s.body === JSON_BODY, s.body);
check('原 body 已寄存到 mpKeepBody', s.keep === JSON_BODY, s.keep);
check('表格是空的（只有一个空行）', s.parts === 1, s.parts);

console.log('\n[空表单切回 JSON]');
check('按钮点得到', await clickKind('JSON'));
await page.waitForTimeout(250);
s = await tab();
check('body 仍是原 JSON，没被写成 --boundary--', s.body === JSON_BODY, s.body);
const taVal = await page.evaluate(() => (document.querySelector('.hl-ta') || {}).value);
check('编辑器里看得见原文', taVal === JSON_BODY, taVal);
check('高亮层也跟着画了原文', await page.evaluate(() => /msgId/.test(document.querySelector('.hl-pre').textContent)));

console.log('\n[再切「文本」往返一次]');
await clickKind('文件');
await page.waitForTimeout(200);
await clickKind('文本');
await page.waitForTimeout(250);
s = await tab();
check('文本视图里还是原 JSON', s.body === JSON_BODY, s.body);
check('文本域 value 一致', (await page.evaluate(() => {
  const ta = document.querySelector('#reqPad textarea.code, .body-bar ~ textarea.code');
  return ta ? ta.value : null;
})) === JSON_BODY);

console.log('\n[表单真填了内容，才替换 body]');
await clickKind('文件');
await page.waitForTimeout(250);
await page.fill('.mp-row input.k', 'audio');
await page.fill('.mp-row input.v', 'hello');
await page.waitForTimeout(200);
check('表格里有内容了', (await tab()).keep !== undefined);
await clickKind('JSON');
await page.waitForTimeout(250);
s = await tab();
check('body 换成 multipart 文本（用户主动转换）', /^--\S+/.test(s.body) && /name="audio"/.test(s.body), s.body);
check('填的值也在里面', s.body.includes('hello'), s.body);
check('原来的 JSON 不再残留（已被替换）', !s.body.includes('msgId'), s.body);

console.log('\n[发送：表格空着时按原 body 发，不硬拼空分段]');
await page.evaluate((body) => {
  window.POLARIS_API.addTab({
    method: 'POST', url: 'https://shop.test/msg',
    bodyType: 'multipart', body, mpKeepBody: body,
    headers: [{ id: 'h1', on: true, k: 'Content-Type', v: 'application/json' }],
  });
}, JSON_BODY);
await page.waitForTimeout(300);
await page.click('#reqSubtabs .subtab[data-rt="body"]');
await page.waitForTimeout(200);
await page.click('#sendBtn');
await page.waitForTimeout(1200);
const sent = await page.evaluate(() => window.__lastReq || null);
check('确实发出去了', !!sent, sent);
check('body 是原来的 JSON', sent && sent.body === JSON_BODY, sent && sent.body);
check('没有把空表单拼成 --boundary--', sent && !/^--\S+--$/.test(String(sent.body || '').trim()), sent && sent.body);

console.log('\n[旧版本留下的坏状态：重载自愈]');
/* 模拟 1.2.5 的产物：bodyType=multipart、表单空、body 是一段 JSON */
await page.waitForTimeout(400);   /* 等上一次 persist（180ms 防抖）落完，免得被它覆盖回去 */
await page.evaluate((body) => {
  window.__mem.set('warren-polaris-api.state.v2', {
    tabs: [{
      id: 'bad1', name: '坏状态', method: 'POST', url: 'https://shop.test/msg',
      bodyType: 'multipart', body,
      mpParts: [{ id: 'p1', on: true, name: '', kind: 'text', v: '', filename: '', contentType: '' }],
      mpBoundary: '', params: [{ id: 'q1', on: true, k: '', v: '' }],
      headers: [{ id: 'h1', on: true, k: '', v: '' }],
      formBody: [{ id: 'f1', on: true, k: '', v: '' }]
    }],
    activeTab: 'bad1', envs: [], activeEnv: null, ui: { migratedAt: 1 },
  });
  window.__memFlush();
}, JSON_BODY);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_API, null, { timeout: 15000 });
await page.waitForTimeout(600);
const healed = await page.evaluate(() => {
  const t = window.POLARIS_API.getActiveTab();
  return { type: t && t.bodyType, body: t && t.body };
});
check('bodyType 自愈成 text（不再假扮空表单）', healed.type === 'text', healed);
check('原文还在，能被看见和修改', healed.body === JSON_BODY, healed.body);

console.log('\n[页面没报错]');
check('无 pageerror / console.error', errs.length === 0, errs.slice(0, 3));

await browser.close();
console.log(`\n${pass} 项通过，${fail} 项失败`);
process.exit(fail ? 1 : 0);
