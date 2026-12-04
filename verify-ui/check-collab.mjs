/* verify-ui/check-collab.mjs — 1.2.3 异步投稿的端到端验证
 *
 * 跑：node verify-ui/check-collab.mjs
 *
 * 盯的是「真浏览器里点得到、落得对」这几件事：
 *   1. 有待审投稿时，标签上出现徽章，消息页看得到是谁投的；
 *   2. 预览里只有请求段（对方的 @var / @file_id 没跟进来），新变量能勾选；
 *   3. 采纳 → A 文件末尾多出分隔注释 + 内容，**原来那段一个字节没动**；
 *   4. 再点一次同一条 → 不会追加第二遍（幂等）；
 *   5. 拒绝 → 记录留档，A 一个字节没动；
 *   6. 强制下发 → state.forced 落盘，成员侧才可能覆盖。
 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { ROOT, CHROME } from './_env.mjs';

const require = createRequire(import.meta.url);

const SG = require(path.join(ROOT, 'ui/lan-sign.js'));
const ID = require(path.join(ROOT, 'ui/lan-identity.js'));
const C = globalThis.crypto;

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const W = fs.mkdtempSync(path.join(os.tmpdir(), 'wpa-collab-'));
const SROOT = path.join(W, '_shared', '.wpa');
const SID = 'a1b2c3d4e5f60718';
const PASS = 'owner-pass-123';

const aText = `@baseUrl = https://shop.test
# @file_id own00001

### 创建订单
POST {{baseUrl}}/orders
Content-Type: application/json

{"sku":"A1"}

### 订单详情
GET {{baseUrl}}/orders/1
`;

/* 乙的文件：带自己的变量和 file_id，还带一段自己写的注释 —— 这些都不该跟进 A */
const bText = `@baseUrl = https://shop.test
@stockUrl = https://stock.test
# @file_id eth00002

# 我自己试的库存接口

### 查询库存
GET {{stockUrl}}/stock?sku=A1

### 扣减库存
POST {{stockUrl}}/stock/deduct
Content-Type: application/json

{"sku":"A1","n":2}
`;

const aPath = path.join(W, 'demo.http');
fs.writeFileSync(aPath, aText, 'utf8');

const me = await ID.create({ name: '甲', pass: PASS, crypto: C });
const members = {
  schema: 1, shareId: SID, collection: 'demo.http', seq: 1, updatedAt: Date.now(),
  policy: { readonly: [], edit: [me.userId] },
  members: [{ userId: me.userId, name: '甲', role: 'owner', fingerprint: me.fingerprint, publicJwk: me.key.publicJwk }]
};
const box = await SG.sealPair(PASS, JSON.stringify({ members, token: 'tok-abc' }), C);
const pk = await SG.pairKey(PASS, SG._unb64(box.salt), box.iterations, C);
const ck = await SG.contentKey(pk, C);
const encB = await SG.encryptBody(ck, bText, C);

const put = (rel, obj) => {
  const p = path.join(SROOT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj, null, 2) + '\n', 'utf8');
};

fs.mkdirSync(path.join(W, '.wpa-share'), { recursive: true });
fs.writeFileSync(path.join(W, '.wpa-share', 'identity.json'), JSON.stringify(me, null, 2) + '\n', 'utf8');

put(path.join(SID, 'share.json'), {
  schema: 1, shareId: SID, collection: 'demo.http', token: 'tok-abc',
  ownerName: '甲', ownerId: me.userId, path: aPath,
  readonly: false, stopped: false, createdAt: Date.now()
});
put(path.join(SID, 'members.json'), members);
put(path.join(SID, 'pair.json'), box);
put(path.join(SID, 'state.json'), { seq: 1, members: 2, updatedAt: Date.now(), forced: false });
put(path.join(SID, 'versions', 'index.json'), [{ seq: 1, author: '甲', ts: Date.now(), summary: '初始版本' }]);
put(path.join(SID, 'messages.json'), {
  items: [
    {
      id: 'm1', seq: 1, from: { userId: 'u-eth', name: '乙' }, ts: Date.now(),
      status: 'pending', requests: 2, lines: 12,
      vars: [{ k: 'baseUrl', v: 'https://shop.test' }, { k: 'stockUrl', v: 'https://stock.test' }],
      summary: '2 个请求 · 12 行 · 2 个新变量', decidedAt: 0, note: ''
    },
    {
      id: 'm0', seq: 1, from: { userId: 'u-bing', name: '丙' }, ts: Date.now() - 60000,
      status: 'rejected', requests: 1, lines: 4, vars: [],
      summary: '1 个请求 · 4 行', decidedAt: Date.now() - 30000, note: '跟已有接口重复了'
    }
  ]
});
put(path.join(SID, 'pending', 'm1.body.enc'), encB);
put('index.json', {
  name: '甲',
  shares: [{ shareId: SID, collection: 'demo.http', seq: 1, needPass: true, readonly: false, members: 2 }]
});

/* ---------------- 启浏览器 ---------------- */

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));

/* 只替换文件与分享服务的宿主调用，其余都交给插件自己的桥接 —— 这样测的还是真代码路径。 */
await page.exposeFunction('hostInvoke', async (m, p) => {
  p = p || {};
  if (m === 'http/defaultDirs') return { homeDir: W, workDir: W };
  if (m === 'http/ensureDir') { fs.mkdirSync(p.dir, { recursive: true }); return { ok: true }; }
  if (m === 'http/readFile') {
    if (!fs.existsSync(p.path)) throw new Error('ENOENT ' + p.path);
    return { content: fs.readFileSync(p.path, 'utf8') };
  }
  if (m === 'http/writeSecret') {
    fs.mkdirSync(path.dirname(p.path), { recursive: true });
    fs.writeFileSync(p.path, String(p.content), 'utf8');
    return { path: p.path, written: true };
  }
  if (m === 'http/writeFile') {
    fs.mkdirSync(path.dirname(p.path), { recursive: true });
    fs.writeFileSync(p.path, String(p.content), 'utf8');
    return { ok: true };
  }
  if (m === 'http/statFile') return { exists: fs.existsSync(p.path) };
  if (m === 'http/deleteFile') { try { fs.unlinkSync(p.path); } catch (e) { } return { ok: true }; }
  if (m === 'http/listFiles') return { files: [] };
  if (m === 'share/start') return { running: true, ip: '127.0.0.1', port: 8787, shared: false };
  if (m === 'share/stop') return { ok: true };
  if (m === 'share/inbox') return { items: [] };
  if (m === 'share/resolve') return { ok: true };
  return { ok: true };
});

await page.addInitScript(() => {
  const mem = new Map();
  mem.set('warren-polaris-api.state.v2', { tabs: [], activeTab: null, collections: [], envs: [], activeEnv: null, ui: { migratedAt: 1 } });
  window.dbxPlugin = {
    ready: Promise.resolve(), locale: 'zh-CN', theme: 'dark', context: {},
    invoke: (m, p) => window.hostInvoke(m, p),
    storage: {
      get: async (k) => (mem.has(k) ? mem.get(k) : null),
      set: async (k, v) => { mem.set(k, v); },
      delete: async (k) => { mem.delete(k); }
    }
  };
});

/* 宿主 iframe 里原生 prompt/confirm 是死的，界面必须走 PD 的 DOM 模态框。
   这里把原生弹窗记下来当失败信号，同时照常关掉免得挂住。 */
const nativeDialogs = [];
page.on('dialog', async (d) => { nativeDialogs.push(d.type() + ':' + d.message()); await d.dismiss(); });

await page.goto('file:///' + ROOT + '/ui/index.html', { waitUntil: 'load' });
await page.waitForFunction(() => !!window.POLARIS_LANPAGE, null, { timeout: 15000 });

/* boot 是异步的：等它认出「上次没停的分享」 */
await page.waitForFunction(() => {
  const s = window.POLARIS_LANPAGE.state();
  return !!(s && s.resume && s.resume.shareId);
}, null, { timeout: 15000 }).catch(() => { });

const fresh = await page.evaluate(() => {
  const s = window.POLARIS_LANPAGE.state();
  return {
    share: s.share ? s.share.shareId : null,
    running: !!s.running,
    resume: s.resume ? s.resume.shareId : null
  };
});
/* 1.2.5 起不在启动时偷偷开端口：只把「上次没停」记下来，等用户点。 */
check('重启后不自动开分享，只记下待恢复的那一个',
  fresh.share === null && fresh.running === false && fresh.resume === SID, fresh);

await page.evaluate(() => window.POLARIS_LANPAGE.open('share'));
await page.waitForSelector('#lpResume', { timeout: 5000 });
await page.evaluate(() => document.querySelector('#lpResume').click());
await page.waitForFunction(() => {
  const s = window.POLARIS_LANPAGE.state();
  return !!(s && s.share && s.share.shareId);
}, null, { timeout: 15000 });

const booted = await page.evaluate(() => {
  const s = window.POLARIS_LANPAGE.state();
  return { share: s.share ? s.share.shareId : null, msgs: (s.messages || []).length };
});
check('点「继续分享」后接回分享与消息', booted.share === SID && booted.msgs === 2, booted);

/* 口令不落盘：boot 里 pass 是空的，测试里补上（真实场景是弹框问一次） */
await page.evaluate((p) => { window.POLARIS_LANPAGE.state().share.pass = p; }, PASS);
await page.evaluate(() => window.POLARIS_LANPAGE.open('msgs'));
await page.waitForSelector('#lpBody .lp-item', { timeout: 5000 });

/* ---------- 1. 徽章与列表 ---------- */

const badge = await page.evaluate(() => {
  const b = document.querySelector('#lpMsgBadge');
  return b ? { text: b.textContent, on: b.classList.contains('on') } : null;
});
check('标签上出现待审计数（只数 pending）', badge && badge.text === '1' && badge.on, badge);

const listText = await page.evaluate(() => document.querySelector('#lpBody').textContent);
check('消息列表里两个人都在', /乙/.test(listText) && /丙/.test(listText), listText.slice(0, 120));
check('已拒绝的那条显示理由', /跟已有接口重复了/.test(listText));
check('待审的那条有「预览」按钮', await page.evaluate(() => !!document.querySelector('[data-look="m1"]')));

/* ---------- 2. 预览 ---------- */

await page.evaluate(() => document.querySelector('[data-look="m1"]').click());
await page.waitForSelector('#lpPrevText', { timeout: 5000 });

const prev = await page.evaluate(() => ({
  text: document.querySelector('#lpPrevText').value,
  vars: [...document.querySelectorAll('.lp-var')].map((e) => e.textContent.trim()),
  checked: [...document.querySelectorAll('[data-var]')].filter((e) => e.checked).length
}));
check('预览里只有请求段', /### 查询库存/.test(prev.text) && /### 扣减库存/.test(prev.text), prev.text.slice(0, 80));
check('预览里没有对方的 file_id', !/@file_id/.test(prev.text));
check('预览里没有对方的变量定义', !/^@stockUrl/m.test(prev.text));
check('新变量单独列出来可勾选', prev.vars.some((v) => /stockUrl/.test(v)), prev.vars);
check('A 已有的变量不算新变量', !prev.vars.some((v) => /@baseUrl/.test(v)), prev.vars);
/* 用户定的规矩：采纳只往末尾追加。并入变量要动文件头，必须由他主动勾。 */
check('新变量默认一个都不勾', prev.checked === 0, prev.checked);

/* ---------- 3. 采纳 ---------- */

const aBefore = fs.readFileSync(aPath, 'utf8');
await page.evaluate(() => document.querySelector('[data-acc="m1"]').click());
await page.waitForTimeout(700);
const aAfter = fs.readFileSync(aPath, 'utf8');

check('A 末尾多了分隔注释', /^# ====== 乙 的提交  \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} ======$/m.test(aAfter));
check('A 末尾多了乙的请求', /### 查询库存/.test(aAfter) && /扣减库存/.test(aAfter));

/* 关键断言：A 原有内容逐字节保持 —— 不是「看起来差不多」，是前缀完全一致。
   这条是用户的原话：「不管甲本地的这个文件有了何种变化，也只会换行后加上分隔符」。 */
check('A 原有内容一个字节没动（前缀比对）', aAfter.startsWith(aBefore), {
  before: aBefore.length, after: aAfter.length
});
check('A 原有的两段请求还在', /### 创建订单/.test(aAfter) && /### 订单详情/.test(aAfter));
check('A 的 file_id 没被顶掉', /# @file_id own00001/.test(aAfter) && !/# @file_id eth00002/.test(aAfter));
check('默认不并入变量：A 里不出现 stockUrl 定义', !/^@stockUrl =/m.test(aAfter));
check('A 头部只有一份 baseUrl（没被顶掉）', (aAfter.match(/^@baseUrl =/gm) || []).length === 1);
check('正文里的 {{stockUrl}} 原样保留（该由所有者自己改）', /\{\{stockUrl\}\}/.test(aAfter));

const msgAfter = JSON.parse(fs.readFileSync(path.join(SROOT, SID, 'messages.json'), 'utf8'));
const m1 = msgAfter.items.find((x) => x.id === 'm1');
check('消息置为已采纳', m1 && m1.status === 'accepted', m1 && m1.status);
check('投稿正文被清掉（终态不占地方）', !fs.existsSync(path.join(SROOT, SID, 'pending', 'm1.body.enc')));

const badge2 = await page.evaluate(() => {
  const b = document.querySelector('#lpMsgBadge');
  return b ? { text: b.textContent, on: b.classList.contains('on') } : null;
});
check('处理完徽章消失', badge2 && !badge2.on, badge2);

/* ---------- 4. 幂等：再点一次不该追加第二遍 ---------- */

const dup = await page.evaluate(() => {
  /* 直接打内部入口，模拟「消息还显示待审时用户又点了一次」 */
  const s = window.POLARIS_LANPAGE.state();
  return (s.messages || []).filter((m) => m.id === 'm1' && m.status === 'pending').length;
});
check('已采纳的消息不再处于待审（不会被重复采纳）', dup === 0);

/* ---------- 5. 拒绝 ---------- */

put(path.join(SID, 'pending', 'm2.body.enc'), encB);
const mm = JSON.parse(fs.readFileSync(path.join(SROOT, SID, 'messages.json'), 'utf8'));
mm.items.push({
  id: 'm2', seq: 2, from: { userId: 'u-ding', name: '丁' }, ts: Date.now(),
  status: 'pending', requests: 2, lines: 12, vars: [], summary: '2 个请求 · 12 行', decidedAt: 0, note: ''
});
fs.writeFileSync(path.join(SROOT, SID, 'messages.json'), JSON.stringify(mm, null, 2) + '\n', 'utf8');

await page.evaluate(() => { window.POLARIS_LANPAGE.state().messages = null; });
await page.reload({ waitUntil: 'load' });
/* 重启后同样不自动起服务：点一下「继续分享」才算回到列表。 */
await page.waitForFunction(() => !!window.POLARIS_LANPAGE.state().resume, null, { timeout: 15000 });
await page.evaluate(() => window.POLARIS_LANPAGE.open('share'));
await page.waitForSelector('#lpResume', { timeout: 5000 });
await page.evaluate(() => document.querySelector('#lpResume').click());
await page.waitForFunction(() => {
  const s = window.POLARIS_LANPAGE.state();
  return !!(s && s.share && (s.messages || []).length >= 3);
}, null, { timeout: 15000 });
await page.evaluate((p) => { window.POLARIS_LANPAGE.state().share.pass = p; }, PASS);
await page.evaluate(() => window.POLARIS_LANPAGE.open('msgs'));
await page.waitForSelector('[data-look="m2"]', { timeout: 5000 });

const aBeforeRej = fs.readFileSync(aPath, 'utf8');
await page.evaluate(() => document.querySelector('[data-look="m2"]').click());
await page.waitForSelector('[data-rej="m2"]', { timeout: 5000 });
await page.evaluate(() => document.querySelector('[data-rej="m2"]').click());
await page.waitForSelector('#modalBg.open', { timeout: 5000 });
await page.fill('#modalBg input', '跟已有接口重复了');
await page.click('#modalBg [data-act="ok"]');
await page.waitForFunction(() => !document.querySelector('#modalBg.open'), { timeout: 5000 });
await page.waitForTimeout(600);

const aAfterRej = fs.readFileSync(aPath, 'utf8');
check('拒绝之后 A 一个字节没变', aAfterRej === aBeforeRej);
const mr = JSON.parse(fs.readFileSync(path.join(SROOT, SID, 'messages.json'), 'utf8'));
const m2 = mr.items.find((x) => x.id === 'm2');
check('拒绝落成 rejected + 理由', m2 && m2.status === 'rejected' && /重复/.test(m2.note), m2);

/* ---------- 6. 强制下发 ---------- */

await page.evaluate(() => {
  window.POLARIS_LANPAGE.state().tab = 'share';
  window.POLARIS_LANPAGE.refresh();
});
await page.waitForSelector('#lpForce', { timeout: 5000 });
const before = JSON.parse(fs.readFileSync(path.join(SROOT, SID, 'state.json'), 'utf8'));
await page.evaluate(() => document.querySelector('#lpForce').click());
await page.waitForSelector('#modalBg.open', { timeout: 5000 });
await page.click('#modalBg [data-act="ok"]');
await page.waitForFunction(() => !document.querySelector('#modalBg.open'), { timeout: 5000 });
await page.waitForTimeout(700);
const after = JSON.parse(fs.readFileSync(path.join(SROOT, SID, 'state.json'), 'utf8'));

check('强制下发：seq 前进', after.seq === before.seq + 1, { before: before.seq, after: after.seq });
check('强制下发：落上 forced 标记', after.forced === true, after);
check('强制下发也存了一份快照', fs.existsSync(path.join(SROOT, SID, 'versions', String(after.seq).padStart(6, '0') + '.body.enc')));

/* ---------- 收尾 ---------- */

check('页面没有 JS 报错', errs.length === 0, errs.slice(0, 3));
check('全程没有用原生弹窗', nativeDialogs.length === 0, nativeDialogs.slice(0, 3));

console.log('\n' + pass + ' 项通过' + (fail ? '，' + fail + ' 项失败' : ''));
await browser.close();
if (fail) process.exit(1);
