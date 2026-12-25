/* verify-ui/check-doc.mjs — 一键导出接口文档（.http → Markdown）
 *
 * 跑：先起 dev-server（HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-doc.mjs
 *
 * 真 Chrome + 真文件系统：工作区挂两个真实 .http（一个带 @file_id / @interface_id /
 * @tag / 变量 / JSON 请求体 / 脚本，一个极简），点顶栏「▤ 接口文档」另存为
 * api_{时间}.md，逐项验文档结构；再打桩取消另存为，验一个字节都不写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const MAP = path.join(WORK, 'wpa-workspace.json');
const A = path.join(WORK, 'doc-a.http');
const B = path.join(WORK, 'doc-b.http');
/* dev-server 启动期会把示例文件补登记进映射，所以显式带上它，避免顺序漂移；
 * 它的接口数按真实解析结果动态算，断言不写死。 */
const EXTRA = 'examples.http';

const TXT_A = [
  '# 接口文档验收 A', '# @file_id docf0001', '',
  '@baseUrl = https://api.example.com',
  '@token = demo-token-123', '',
  '{% client.global.set("docPre", "1") %}', '',
  '# @tag 用户中心', '',
  '### 查询用户',
  '# @interface_id docid0001',
  'GET {{baseUrl}}/users?page=1&size=20',
  'Accept: application/json',
  'Authorization: Bearer {{token}}', '',
  '### 创建用户',
  '# @interface_id docid0002',
  'POST {{baseUrl}}/users',
  'Content-Type: application/json', '',
  '{"name":"张三","age":18}',
  '> {% client.test("created", function(){}) %}', '',
  '# @tag 订单', '',
  '### 删除订单',
  'DELETE {{baseUrl}}/orders/9001', ''
].join('\n');
const TXT_B = [
  '# 接口文档验收 B', '',
  '### 健康检查',
  'GET https://status.example.com/healthz', ''
].join('\n');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};
const mdFiles = () => fs.readdirSync(WORK).filter(n => /^api_\d{8}_\d{6}\.md$/.test(n));

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) {
  console.error('dev-server 没起来。先跑：HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs');
  process.exit(2);
}

const mapBackup = fs.existsSync(MAP) ? fs.readFileSync(MAP, 'utf8') : null;
fs.writeFileSync(MAP, JSON.stringify({ version: 1, folders: [], projects: [], unfiled: ['doc-a.http', 'doc-b.http', EXTRA] }, null, 2) + '\n');
fs.writeFileSync(A, TXT_A, 'utf8');
fs.writeFileSync(B, TXT_B, 'utf8');
const beforeMd = new Set(mdFiles());

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_DOC && !!document.querySelector('#exportDocBtn'), null, { timeout: 15000 });
await page.waitForFunction(() => document.querySelectorAll('#tree > .root-zone > .group').length >= 3, null, { timeout: 15000 });
await page.waitForTimeout(400);
const EXTRA_COUNT = await page.evaluate((t) =>
  window.POLARIS_HTTP.parseHttpFile(t, { fileName: 'examples.http' }).requests.length,
  fs.readFileSync(path.join(WORK, EXTRA), 'utf8')).catch(() => 0);
const TOTAL = 4 + EXTRA_COUNT;
const FILES = 3;

/* ---------- 1. 入口与两个已挂载文件 ---------- */
console.log('\n[入口]');
check('顶栏有「▤ 接口文档」按钮', await page.locator('#exportDocBtn').count() === 1);
check('按钮 title 说明 Markdown 与文件名', /api_\{时间\}\.md/.test(await page.locator('#exportDocBtn').getAttribute('title') || ''));
check('侧栏挂上三个 .http 分组', await page.locator('#tree > .root-zone > .group').count() === 3);
check('没有「找不到」的登记项', await page.locator('#tree .miss-item').count() === 0);
check('纯函数导出可用', await page.evaluate(() => typeof window.POLARIS_DOC.formatDoc === 'function'));

/* ---------- 2. 一键导出 ---------- */
console.log('\n[一键导出 Markdown]');
await page.click('#exportDocBtn');
await page.waitForFunction(() => /已导出接口文档/.test((document.querySelector('#statusMsg') || {}).textContent || ''), null, { timeout: 15000 });
const status = String(await page.locator('#statusMsg').textContent());
const m = status.match(/(api_\d{8}_\d{6}\.md)/);
check('状态里给出 api_{时间}.md 文件名', !!m, status);
check('状态里给出接口总数 ' + TOTAL, new RegExp(TOTAL + ' 个接口').test(status), status);
const outPath = m ? path.join(WORK, m[1]) : '';
const md = outPath && fs.existsSync(outPath) ? fs.readFileSync(outPath, 'utf8') : '';
check('文件真的落盘且非空', md.length > 500, md.length);

check('一级标题与生成时间', /^# 接口文档$/m.test(md) && /- 生成时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(md));
check('统计：' + FILES + ' 个文件、' + TOTAL + ' 个接口', new RegExp('- 文件数：' + FILES + ' · 接口数：' + TOTAL).test(md));
check('有目录且按顺序列出三个文件', /^## 目录$/m.test(md) && /- 1\. doc-a（3 个接口）/.test(md) && /- 2\. doc-b（1 个接口）/.test(md) && /- 3\. examples（/.test(md));
check('目录列出 @tag 分组', /  - 用户中心（2）/.test(md) && /  - 订单（1）/.test(md));
check('按文件分节并写出源文件路径', /^## 1\. doc-a$/m.test(md) && /^## 2\. doc-b$/m.test(md) && /> 源文件：`[^\n]*doc-a\.http`/.test(md));
check('写出文件 ID 与文件变量表', /文件 ID `docf0001`/.test(md) && /\| `\{\{baseUrl\}\}` \| https:\/\/api\.example\.com \|/.test(md) && /\| `\{\{token\}\}` \| demo-token-123 \|/.test(md));
check('按 @tag 分节', /^### 分组：用户中心$/m.test(md) && /^### 分组：订单$/m.test(md));
check('接口标题带序号与名字', /^#### 1\. 查询用户$/m.test(md) && /^#### 2\. 创建用户$/m.test(md) && /^#### 3\. 删除订单$/m.test(md) && /^#### 1\. 健康检查$/m.test(md));
check('方法 + URL 原样保留 {{var}}', /\*\*`GET` \{\{baseUrl\}\}\/users\?page=1&size=20\*\*/.test(md) && /\*\*`POST` \{\{baseUrl\}\}\/users\*\*/.test(md) && /\*\*`DELETE` \{\{baseUrl\}\}\/orders\/9001\*\*/.test(md));
check('接口 ID 进元信息表', /\| 接口 ID \| docid0001 \|/.test(md) && /\| 接口 ID \| docid0002 \|/.test(md));
check('请求头进表格', /\*\*请求头\*\*/.test(md) && /\| Accept \| application\/json \|/.test(md) && /\| Authorization \| Bearer \{\{token\}\} \|/.test(md));
check('JSON 请求体进 json 代码块', /\*\*请求体\*\*（json）/.test(md) && /```json\n\{"name":"张三","age":18\}\n```/.test(md));
check('预请求 / 响应脚本带出来', /\*\*预请求脚本\*\*/.test(md) && /client\.global\.set\("docPre", "1"\)/.test(md) && /\*\*响应脚本 \/ 断言\*\*/.test(md) && /client\.test\("created"/.test(md));
check('不编造响应状态 / schema', !/HTTP 200|\*\*响应体\*\*|responses:/i.test(md) && /响应状态与 schema 不在源码中，故不列出/.test(md));
check('结尾汇总', new RegExp('共 ' + FILES + ' 个文件、' + TOTAL + ' 个接口').test(md));
check('没有引入任何 vendor / 外链', !/<script|<link|https?:\/\/cdn|unpkg|jsdelivr/i.test(md));

/* ---------- 3. 取消另存为不写文件 ---------- */
console.log('\n[取消另存为]');
const beforeCancel = new Set(mdFiles());
await page.evaluate(() => {
  window.__docOrigInvoke = window.DBXBridge.invoke;
  window.DBXBridge.invoke = (mo, p, o) => mo === 'http/pickFile'
    ? Promise.resolve({ cancelled: true })
    : window.__docOrigInvoke(mo, p, o);
});
await page.click('#exportDocBtn');
await page.waitForFunction(() => /已取消导出/.test((document.querySelector('#statusMsg') || {}).textContent || ''), null, { timeout: 12000 });
const afterCancel = mdFiles();
check('取消后没有新增 md', afterCancel.length === beforeCancel.size && afterCancel.every(n => beforeCancel.has(n)), { before: [...beforeCancel], after: afterCancel });
await page.evaluate(() => { window.DBXBridge.invoke = window.__docOrigInvoke; });

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
/* 只清自己造的 md 与两个 .http，映射恢复原样 */
for (const n of mdFiles()) if (!beforeMd.has(n)) fs.rmSync(path.join(WORK, n), { force: true });
fs.rmSync(A, { force: true }); fs.rmSync(B, { force: true });
if (mapBackup == null) fs.rmSync(MAP, { force: true }); else fs.writeFileSync(MAP, mapBackup, 'utf8');
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
