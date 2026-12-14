/* 局域网共享 P1：身份 → 分享 → 自己 ping 自己（真浏览器 + 真文件 + 真 HTTP）。
 *
 * 跑：先起 dev-server（PORT=8899），再 node verify-ui/check-lan.mjs
 * 依赖：verify-ui/node_modules 里的 playwright-core + 本机 Chrome
 *
 * 为什么不用内存假宿主：这一组要验的正是「身份文件真的落盘且不含明文口令」
 * 「服务真的在监听端口」「token 门禁真的挡人」——假宿主测不出来。
 * dev-server 注入的 mock-host 会把 invoke 落到真实文件系统与真实网络，正好。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME, HERE } from './_env.mjs';

const ID_FILE = path.join(WORK, '.wpa-share', 'identity.json');
const SHARE_ROOT = path.join(WORK, '_shared');
const BASE = 'http://127.0.0.1:8899';
const SPORT = 17950;

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
};

/* 每次从干净状态开始：身份 / 副本 / 上次的分享目录全清掉 */
fs.rmSync(path.join(WORK, '.wpa-share'), { recursive: true, force: true });
fs.rmSync(SHARE_ROOT, { recursive: true, force: true });

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) {
  console.error('dev-server 没起来。先跑：PORT=8899 node dev/dev-server.mjs');
  process.exit(2);
}

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForSelector('#lanBtn', { timeout: 15000 });
/* 元素在 ≠ 事件已绑：#lanBtn 的 onclick 要等 initApi 跑完才挂上。
 * 只等元素会出现「点了没反应」，等着模块就位再点。 */
await page.waitForFunction(() => !!window.POLARIS_LANPAGE && !!window.POLARIS_API, null, { timeout: 15000 });

/* ---------- 打开面板 ---------- */
console.log('\n[面板]');
await page.click('#lanBtn');
await page.waitForSelector('#lanPage.on', { timeout: 4000 });
check('顶栏「共享」能打开面板', true);
check('按钮进入选中态', await page.evaluate(() => document.getElementById('lanBtn').classList.contains('is-on')));
check('没身份时提示先建身份',
  /先建一个本机身份/.test(await page.textContent('#lpBody')));

/* ---------- 建身份 ---------- */
console.log('\n[身份]');
await page.click('.lp-tab[data-tab="me"]');
await page.fill('#lpName', '测试张伟');
await page.fill('#lpNewPass', 'pass-123456');
await page.fill('#lpNewPass2', 'pass-123456');
await page.click('#lpCreate');
await page.waitForFunction(() => {
  const P = window.POLARIS_LANPAGE;
  return !!(P && P.state().me && P.state().key);
}, null, { timeout: 15000 });
check('身份创建后自动解锁', true);

const me = await page.evaluate(() => {
  const s = window.POLARIS_LANPAGE.state();
  return { userId: s.me.userId, fp: s.me.fingerprint, name: s.me.name, hasKey: !!s.key };
});
check('userId 是 uuid', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(me.userId), me.userId);
check('指纹 32 hex', /^[0-9a-f]{32}$/.test(me.fp), me.fp);

/* 身份真的落盘了，且不含明文口令 */
check('身份文件已写到 .wpa-share/identity.json', fs.existsSync(ID_FILE));
const raw = fs.readFileSync(ID_FILE, 'utf8');
check('落盘文件里搜不到明文口令', raw.indexOf('pass-123456') < 0);
check('落盘文件里没有 "pass": "..." 字符串字段', !/"pass"\s*:\s*"/.test(raw));
check('私钥是密文（privEnc 有 iv/ct）', /"privEnc"\s*:\s*\{[^}]*"ct"/.test(raw));
check('存了 verifier 与 salt', /"verifier"/.test(raw) && /"salt"/.test(raw));

/* ---------- 分享 ---------- */
console.log('\n[分享]');
await page.click('.lp-tab[data-tab="share"]');
await page.fill('#lpPort', String(SPORT));
await page.fill('#lpPass', 'test-pass-123');
const fileCount = await page.evaluate(() => document.querySelectorAll('#lpFile option').length);
check('能选到工作区里的 .http 文件', fileCount > 0, fileCount);

await page.click('#lpStart');
await page.waitForFunction(() => {
  const s = window.POLARIS_LANPAGE.state();
  return !!(s.share && s.running);
}, null, { timeout: 20000 });

const st = await page.evaluate(() => {
  const s = window.POLARIS_LANPAGE.state();
  return { shareId: s.share.shareId, token: s.share.token, addr: s.addr, collection: s.share.collection };
});
check('分享开始，拿到 shareId', /^shr_[a-z0-9]{6,12}$/.test(st.shareId), st.shareId);
/* token 会被当作 pending/<id>.req.json 的文件名：base64 的 `/` 会多建一级目录，
   还会被 share.rs 的 safe_id 判成非法（以前约一半的提交因此发不出去）。 */
check('token 是 32 字节十六进制（64 字符）', /^[0-9a-f]{64}$/.test(st.token), st.token.length + ' ' + st.token.slice(0, 12));
check('拿到了监听地址', !!(st.addr && st.addr.port), st.addr);

/* 服务真的在监听 */
const ping = await fetch(`http://127.0.0.1:${SPORT}/_wpa/ping`).then((r) => r.json()).catch(() => null);
check('服务真的在监听（/_wpa/ping 通）', !!ping && ping.app === 'wpa-share', ping && ping.app);
check('ping 里带着这条分享', !!(ping && (ping.shares || []).some((x) => x.shareId === st.shareId)));
check('ping 里不做 collection 内容泄露', !JSON.stringify(ping).includes('###'));

/* token 门禁 */
const noToken = await fetch(`http://127.0.0.1:${SPORT}/_wpa/state?shareId=${st.shareId}`);
check('不带 token 访问 state 被 401 挡下', noToken.status === 401, noToken.status);

const badToken = await fetch(`http://127.0.0.1:${SPORT}/_wpa/state?shareId=${st.shareId}`,
  { headers: { 'X-WPA-Token': 'wrong-token-xxxx' } });
check('错误 token 被 401 挡下', badToken.status === 401, badToken.status);

const okState = await fetch(`http://127.0.0.1:${SPORT}/_wpa/state?shareId=${st.shareId}`,
  { headers: { 'X-WPA-Token': st.token } });
const stateJson = okState.status === 200 ? await okState.json() : null;
check('正确 token 拿到 state', okState.status === 200 && stateJson.seq === 1, okState.status);

/* 版本正文必须是密文 */
const snap = await fetch(`http://127.0.0.1:${SPORT}/_wpa/snapshot?shareId=${st.shareId}&seq=1`,
  { headers: { 'X-WPA-Token': st.token } });
const snapJson = snap.status === 200 ? await snap.json() : null;
check('拿到 v1 快照', !!snapJson && snapJson.seq === 1);
check('快照正文是密文（不含 ### / 请求行）',
  !!snapJson && !JSON.stringify(snapJson.body).includes('###'));
check('快照元数据带签名', !!snapJson && typeof snapJson.meta.sig === 'string' && snapJson.meta.sig.length > 300);

/* 路径穿越必须被挡 */
const evil = await fetch(`http://127.0.0.1:${SPORT}/_wpa/state?shareId=..%2F..%2Fetc`, {
  headers: { 'X-WPA-Token': st.token },
});
check('shareId 里塞 ../ 被 400 挡住', evil.status === 400, evil.status);

/* ---------- 邻居列表（同一身份 ping 自己） ---------- */
console.log('\n[邻居]');
await page.click('.lp-tab[data-tab="near"]');
await page.fill('#lpAddr', `127.0.0.1:${SPORT}`);
await page.click('#lpPing');
await page.waitForFunction(() => {
  const s = window.POLARIS_LANPAGE.state();
  return !!(s.near && s.near.shares);
}, null, { timeout: 10000 });
const near = await page.evaluate(() => window.POLARIS_LANPAGE.state().near);
check('能连上并列出对方的分享', near.shares.length === 1, near.shares.length);
check('列表里显示了 collection 名', !!near.shares[0].collection, near.shares[0].collection);
check('列表里标了权限', near.shares[0].readonly === false);

/* ---------- 接收（同一身份收自己刚起的分享）----------
 * 这一段是为 1.2.6 加的：doReceive 里曾引用只在 doPing 里存在的 `a`，
 * 一进来就 ReferenceError，被外层 catch 吞成「收不到」——整套接收功能等于坏的。
 * 所以这里必须真的走一遍 ping → 接收 → 落副本。 */
console.log('\n[接收]');
await page.click('#lpBody [data-recv="0"]');
await page.waitForSelector('.modal input', { timeout: 5000 });
await page.fill('.modal input', 'test-pass-123');
await page.click('.modal [data-act="ok"]');
await page.waitForFunction(() => {
  const s = window.POLARIS_LANPAGE.state();
  return !!(s.copies && s.copies.length);
}, null, { timeout: 25000 });
const cp = await page.evaluate(() => window.POLARIS_LANPAGE.state().copies[0]);
check('接收成功，副本记下来了', !!cp && !!cp.title, cp && cp.title);
check('副本里存了所有者公钥（下次拉取才能验签）', !!cp && !!cp.ownerJwk, cp && Object.keys(cp));
check('副本里存了指纹', !!cp && !!cp.ownerFp, cp && cp.ownerFp);
check('接收没有报「收不到」这类错', !/收不到|ReferenceError/.test(await page.textContent('#lpBody')));

/* ---------- 停止分享 ---------- */
console.log('\n[停止]');
/* 分享运行中面板每 ~900ms 重绘一次（轮询 inbox 后重画），Playwright 的
   「等元素可见、稳定、再点」会一直被判定成 unstable / detached。
   这里直接派发 click：绕过稳定性检查，等价于用户手指点得准。 */
await page.click('.lp-tab[data-tab="share"]');
await page.evaluate(() => { const n = document.querySelector('#lpStop'); if (n) n.click(); });
await page.waitForFunction(() => !window.POLARIS_LANPAGE.state().running, null, { timeout: 8000 });
check('停止后 running=false', true);

const gone = await fetch(`http://127.0.0.1:${SPORT}/_wpa/state?shareId=${st.shareId}`,
  { headers: { 'X-WPA-Token': st.token } }).then((r) => r.status).catch(() => 0);
check('停止后端口不再响应或明确报错', gone === 0 || gone === 410 || gone === 404, gone);

/* ---------- 收尾 ---------- */
await page.screenshot({ path: path.join(HERE, '_shot-lan.png') });
const realErrs = errs.filter((e) => !/favicon|ERR_CONNECTION_REFUSED/.test(e));
check('控制台没有意外报错', realErrs.length === 0, realErrs.slice(0, 3));

await browser.close();
console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
