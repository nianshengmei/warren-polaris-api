/* verify-ui/check-dup-id.mjs — 复制粘贴出来的重复 @interface_id，侧栏该长什么样
 *
 * 跑：node verify-ui/check-dup-id.mjs（不需要 dev-server，走 file:// + storage shim）
 *
 * 背景（用户 2026-12-14 报的）：复制一整段请求会把 `# @interface_id` 一起带过来，
 * 两段就有了同一个身份。侧栏「当前」是拿 activeTab().savedId 与 r.id 比的，
 * 而 r.id 以前直接取 @interface_id —— 于是两条一起亮，点第二条命中的是第一条的 tab。
 *
 * 这里在真 Chrome 里验：
 *   ① 投影层必须让两条 id 不同，解析层要报出重复；
 *   ② 侧栏只有一条 .active；
 *   ③ 点重复的那条时状态条说明原因；
 *   ④ 反向：把 id 改回重复的，断言会亮两条 —— 证明这条用例真能抓住这个 bug。
 */
import { chromium } from 'playwright-core';
import { ROOT, CHROME } from './_env.mjs';

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const KEY = 'warren-polaris-api.state.v2';

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

/* 与 check-method-xss / check-render 同一套 shim：没有真宿主时用 sessionStorage 当 storage */
await page.exposeFunction('hostInvoke', () => ({}));
await page.addInitScript((stateKey) => {
  const load = () => { try { return JSON.parse(sessionStorage.getItem('__mem') || '{}'); } catch (e) { return {}; } };
  const mem = new Map(Object.entries(load()));
  if (!mem.has(stateKey)) {
    mem.set(stateKey, { tabs: [], activeTab: null, collections: [], envs: [], activeEnv: null, ui: { migratedAt: 1 } });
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
}, KEY);

const boot = async () => {
  await page.goto('file:///' + ROOT + '/ui/index.html', { waitUntil: 'load' });
  await page.waitForFunction(() => !!window.POLARIS_API, null, { timeout: 15000 });
  await page.waitForTimeout(500);
};

await boot();

/* ---------- 1. 投影层：同一份「复制粘贴出来的文件」 ---------- */
const built = await page.evaluate((stateKey) => {
  const H = window.POLARIS_HTTP, S = window.POLARIS_STORE;
  const text = [
    '# 复制粘贴出来的文件',
    '',
    '### 清空接口',
    '# @name 清空接口',
    '# @interface_id login001',
    'POST http://localhost:8080/api/card/clear',
    '',
    '### 白名单',
    '# @name 白名单',
    '# @interface_id login001',
    'POST http://localhost:8080/api/card/white',
    ''
  ].join('\n');
  const parsed = H.parseHttpFile(text, { fileName: 'dup.http', path: '/tmp/dup.http' });
  const g = S.toLegacyCollections([{
    name: 'dup', fileName: 'dup.http', path: '/tmp/dup.http', mtime: Date.now(),
    requests: parsed.requests, warnings: parsed.warnings, fileVars: {}
  }], {})[0];

  /* 一条 tab 绑在第一段上，模拟「用户正停在清空接口」 */
  const t0 = g.requests[0];
  const snap = {
    tabs: [{
      id: 'tab1', name: t0.name, savedId: t0.id, method: t0.method, url: t0.url,
      params: [], headers: [], formBody: [], mpParts: [], bodyType: 'none', body: '', dirty: false
    }],
    activeTab: 'tab1', collections: [g], envs: [], activeEnv: null, ui: { migratedAt: 1 }
  };
  window.__mem.set(stateKey, snap);
  window.__memFlush();
  return {
    ids: g.requests.map((r) => r.id),
    names: g.requests.map((r) => r.name),
    warnings: parsed.warnings
  };
}, KEY);

check('两段共用 @interface_id 时投影出来的 id 必须不同', new Set(built.ids).size === 2, built.ids);
check('第一条沿用文件里的身份 login001', built.ids[0] === 'login001', built.ids[0]);
check('第二条退回「路径#行号」', built.ids[1] === '/tmp/dup.http#11', built.ids[1]);
check('解析阶段就报出「重复」，并指到 @interface_id 那一行', built.warnings.some((w) => /第 10 行/.test(w) && /重复/.test(w)), built.warnings);

/* ---------- 2. 侧栏：只能亮一条 ---------- */
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_API, null, { timeout: 15000 });
await page.waitForTimeout(700);

console.log('\n[侧栏]');
const side = await page.evaluate(() => {
  const items = Array.from(document.querySelectorAll('#tree .req-item'));
  return {
    total: items.length,
    names: items.map((n) => (n.querySelector('.rn') || {}).textContent || ''),
    active: items.filter((n) => n.classList.contains('active')).length,
    activeName: (document.querySelector('#tree .req-item.active .rn') || {}).textContent || '',
    marked: items.filter((n) => n.classList.contains('has-dup-id')).length,
    hasMarkText: (document.querySelector('#tree .req-item .dup-mark') || {}).textContent === '!',
    markTitle: (document.querySelector('#tree .req-item .dup-mark') || {}).title || ''
  };
});
check('两段都出现在侧栏', side.total === 2 && side.names.join(',') === '清空接口,白名单', side);
check('只有一条被标成「当前」（修之前这里是 2）', side.active === 1, side.active);
check('标成当前的是 tab 绑定的那一条', side.activeName === '清空接口', side.activeName);
/* 两段互为对方，所以两条都该带记号（各自 title 指向对方） */
check('两条都带常驻记号（互为对方，不会像状态条被下一次操作盖掉）',
  side.marked === 2 && side.hasMarkText === true, side);

/* ---------- 3. 点重复的那条：要说清原因 ---------- */
console.log('\n[点击]');
await page.evaluate(() => document.querySelectorAll('#tree .req-item')[1].click());
await page.waitForTimeout(220);
const st = await page.evaluate(() => {
  const m = document.querySelector('#statusMsg');
  const t = document.querySelector('#toast');
  return {
    status: m ? m.textContent : '',
    toast: t ? t.textContent : '',
    toastShown: !!(t && t.classList.contains('show'))
  };
});
/* 状态条随后会被 openSaved 的「已载入…」覆盖，所以这里认 toast；
 * 状态条同时也有那句更长的说明，只是不保证此刻还在。 */
check('点重复的那条时弹出提示', st.toastShown && /身份重复/.test(st.toast), st);
/* 点的是「白名单」，所以文案里点名的是另一段「清空接口」 */
check('提示里点名对方那一段', /清空接口/.test(st.toast), st.toast);
/* 第一条的记号指向第二条，反之亦然 —— 断言第一条那个的文案 */
check('记号的说明里带对方名字与身份值',
  /「白名单」/.test(side.markTitle) && /login001/.test(side.markTitle), side.markTitle);

/* ---------- 4. 反向：把 id 改回重复，必须亮两条 ---------- */
console.log('\n[反向验证]');
await page.evaluate((stateKey) => {
  const snap = JSON.parse(JSON.stringify(window.__mem.get(stateKey)));
  const g = snap.collections[0];
  g.requests[1].id = 'login001';            /* 退回修复前的样子 */
  /* 点过第二条之后 tabs 多了一条、activeTab 指向它；重建成「停在第一段」 */
  snap.tabs = [snap.tabs[0]];
  snap.tabs[0].savedId = 'login001';
  snap.activeTab = snap.tabs[0].id;
  window.__mem.set(stateKey, snap);
  window.__memFlush();
}, KEY);
await page.reload({ waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_API, null, { timeout: 15000 });
await page.waitForTimeout(700);
const reversed = await page.evaluate(() =>
  Array.from(document.querySelectorAll('#tree .req-item')).filter((n) => n.classList.contains('active')).length);
check('id 撞了就会亮两条 —— 这条用例确实抓得住', reversed === 2, reversed);

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
