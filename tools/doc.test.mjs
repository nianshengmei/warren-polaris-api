/* http-doc.js 自测：node tools/doc.test.mjs
 * 验 Markdown 接口文档的结构（分组 / 方法 / URL / 头 / 体 / 变量 / 脚本）、
 * 转义与围栏安全性、坏数据容错，以及「不编造源码里没有的响应信息」。
 */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = require('../ui/http-doc.js');
const H = require('../ui/http-file.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

const req = (o) => Object.assign({
  id: 'http-1', name: '查询订单', method: 'GET', url: 'https://api.example.com/orders?page=1',
  headers: [{ k: 'Accept', v: 'application/json' }], body: '', bodyType: 'none', tag: ''
}, o || {});
const file = (o) => Object.assign({ name: 'orders.http', path: '/w/orders.http', fileId: 'f001',
  fileVars: { baseUrl: 'https://api.example.com' },
  variables: { baseUrl: 'https://api.example.com', token: 'demo-token-123' },
  requests: [], warnings: [] }, o || {});

/* ---------------- 文件名 / 时间 ---------------- */
ok('docFileName 是 api_{本地时间}.md', () => {
  const at = new Date(2026, 11, 25, 10, 28, 9).getTime();
  assert.equal(D.docFileName(at), 'api_20261225_102809.md');
  assert.match(D.docFileName(), /^api_\d{8}_\d{6}\.md$/);
});
ok('fullTime 与 stamp 用同一套本地时间口径', () => {
  const at = new Date(2026, 11, 25, 10, 28, 9).getTime();
  assert.equal(D.fullTime(at), '2026-12-25 10:28:09');
  assert.equal(D.stamp(at), '20261225_102809');
});

/* ---------------- 表格 / 围栏安全 ---------------- */
ok('cell 转义竖线与换行，保留 {{var}}', () => {
  assert.equal(D.cell('a|b'), 'a\\|b');
  assert.equal(D.cell('a\r\nb'), 'a<br>b');
  assert.equal(D.cell('{{baseUrl}}/x'), '{{baseUrl}}/x');
  assert.equal(D.cell(null), '');
});
ok('fence 自适应加长围栏，正文里的 ``` 不会截断代码块', () => {
  const f = D.fence('line1\n```\nline3', 'json');
  assert.ok(f.startsWith('````json\n'));
  assert.ok(f.endsWith('\n````'));
  assert.ok(f.includes('line1\n```\nline3'));
  assert.equal(D.fence('{"a":1}\n', 'json'), '```json\n{"a":1}\n```');
  assert.equal(D.fence('x', ''), '```\nx\n```');
});
ok('headerRows 收三种形态并过滤空项', () => {
  assert.deepEqual(D.headerRows([{ k: 'A', v: '1' }]), [{ k: 'A', v: '1' }]);
  assert.deepEqual(D.headerRows([['B', '2']]), [{ k: 'B', v: '2' }]);
  assert.deepEqual(D.headerRows({ C: '3' }), [{ k: 'C', v: '3' }]);
  assert.deepEqual(D.headerRows([null, { k: '', v: '' }]), []);
  assert.deepEqual(D.headerRows(null), []);
});
ok('langOf 按 Content-Type / bodyType 选代码语言', () => {
  assert.equal(D.langOf({ bodyType: 'json' }, []), 'json');
  assert.equal(D.langOf({}, [{ k: 'Content-Type', v: 'application/xml' }]), 'xml');
  assert.equal(D.langOf({ bodyType: 'text' }, []), '');
});

/* ---------------- 输入收口 ---------------- */
ok('normalizeFile 收裸解析结果与 {name,parsed} 包裹形态', () => {
  const a = D.normalizeFile(file({ requests: [req()] }));
  assert.equal(a.name, 'orders.http');
  assert.equal(a.requests.length, 1);
  const b = D.normalizeFile({ name: 'wrapped.http', path: '/w/wrapped.http', parsed: { fileId: 'x', requests: [req()] } });
  assert.equal(b.name, 'wrapped.http');
  assert.equal(b.fileId, 'x');
  assert.deepEqual(b.fileVars, {});
  assert.equal(b.requests.length, 1);
});
ok('坏数据被忽略而不是抛异常', () => {
  assert.equal(D.normalizeFile(null), null);
  assert.deepEqual(D.normalizeFiles([null, 42, 'x', { requests: 'oops' }]).length, 1);
  assert.equal(D.normalizeFile({ requests: [null, req()] }).requests.length, 1);
});
ok('countRequests 汇总文件数', () => {
  assert.equal(D.countRequests(D.normalizeFiles([file({ requests: [req(), req()] }), file({ name: 'b.http', requests: [req()] })])), 3);
});
ok('groupRequests 按 @tag 首次出现顺序分组，空标签单独一组', () => {
  const g = D.groupRequests([req({ tag: '用户中心' }), req({ tag: '' }), req({ tag: '用户中心' }), req({ tag: '订单' })]);
  assert.deepEqual(g.map(x => x.name), ['用户中心', '', '订单']);
  assert.deepEqual(g.map(x => x.requests.length), [2, 1, 1]);
});

/* ---------------- 单接口 / 单文件 ---------------- */
ok('formatRequest 写齐方法、URL、头、体与接口 ID', () => {
  const s = D.formatRequest(req({
    interfaceId: 'a1b2c3d4', method: 'POST', bodyType: 'json',
    headers: [{ k: 'Content-Type', v: 'application/json' }],
    body: '{"sku":"A-1001","qty":2}', line: 12
  }), 1);
  assert.match(s, /^#### 1\. 查询订单/);
  assert.match(s, /\*\*`POST` https:\/\/api\.example\.com\/orders\?page=1\*\*/);
  assert.match(s, /\| 接口 ID \| a1b2c3d4 \|/);
  assert.match(s, /\| 源码行号 \| 12 \|/);
  assert.match(s, /\| Content-Type \| application\/json \|/);
  assert.match(s, /```json\n\{"sku":"A-1001","qty":2\}\n```/);
});
ok('formatRequest 带出预请求/响应脚本，不执行也不解释', () => {
  const s = D.formatRequest(req({ preScript: 'client.global.set("a",1)', postScript: 'client.test("ok",()=>{})' }), 2);
  assert.match(s, /\*\*预请求脚本\*\*/);
  assert.match(s, /```javascript\nclient\.global\.set\("a",1\)\n```/);
  assert.match(s, /\*\*响应脚本 \/ 断言\*\*/);
  assert.match(s, /client\.test\("ok"/);
});
ok('formatFile 有目录头、变量表、分组标题与解析提醒', () => {
  const s = D.formatFile(file({
    requests: [req({ tag: '用户中心' }), req({ name: '健康检查', tag: '用户中心' })],
    warnings: ['第 3 行的 @file_id 位于第一个 ### 之后，已忽略']
  }), 1);
  assert.match(s, /^## 1\. orders\.http/);
  assert.match(s, /> 源文件：`\/w\/orders\.http` · 文件 ID `f001`/);
  assert.match(s, /\| `\{\{baseUrl\}\}` \| https:\/\/api\.example\.com \|/);
  assert.match(s, /\| `\{\{token\}\}` \| demo-token-123 \|/);
  assert.match(s, /^### 分组：用户中心$/m);
  assert.match(s, /#### 2\. 健康检查/);
  assert.match(s, /\*\*解析提醒\*\*/);
});
ok('空文件写「没有解析出请求」占位而不是留白', () => {
  assert.match(D.formatFile(file(), 1), /_该文件没有解析出请求。_/);
});

/* ---------------- 整篇 ---------------- */
ok('formatDoc 头部统计、目录与结尾说明齐全', () => {
  const s = D.formatDoc([file({ requests: [req({ tag: '用户中心' }), req()] })], { at: new Date(2026, 11, 25, 10, 28, 9).getTime() });
  assert.match(s, /^# 接口文档/);
  assert.match(s, /- 生成时间：2026-12-25 10:28:09/);
  assert.match(s, /- 文件数：1 · 接口数：2/);
  assert.match(s, /^## 目录$/m);
  assert.match(s, /- 1\. orders\.http（2 个接口）/);
  assert.match(s, /  - 用户中心（1）/);
  assert.ok(s.endsWith('\n'));
  assert.match(s, /共 1 个文件、2 个接口/);
});
ok('toc=false 关目录但正文仍在', () => {
  const s = D.formatDoc([file({ requests: [req()] })], { toc: false });
  assert.ok(!s.includes('## 目录'));
  assert.match(s, /## 1\. orders\.http/);
});
ok('title 可覆盖，多文件按输入顺序编号', () => {
  const s = D.formatDoc([file({ requests: [req()] }), file({ name: 'b.http', requests: [req()] })], { title: '订单服务 API' });
  assert.match(s, /^# 订单服务 API/);
  assert.match(s, /## 1\. orders\.http/);
  assert.match(s, /## 2\. b\.http/);
  assert.match(s, /- 文件数：2 · 接口数：2/);
});
ok('空工作区给出说明而不是空白文档', () => {
  const s = D.formatDoc([]);
  assert.match(s, /_工作区里没有已挂载的 \.http 文件。_/);
  assert.match(s, /- 文件数：0 · 接口数：0/);
});
ok('不编造源码里没有的响应状态 / schema', () => {
  const s = D.formatDoc([file({ requests: [req()] })]);
  assert.ok(!/HTTP 200|\*\*响应体\*\*|\*\*响应示例\*\*|responses:/i.test(s));
  assert.match(s, /响应状态与 schema 不在源码中，故不列出/);
});

/* ---------------- 真 .http 集成 ---------------- */
ok('真实 fixture 解析结果能导成完整文档', () => {
  const text = fs.readFileSync(path.join(root, 'tools/fixtures/with-ids.http'), 'utf8');
  const p = H.parseHttpFile(text, { fileName: 'with-ids.http' });
  const s = D.formatDoc([{ name: 'with-ids.http', path: '/w/with-ids.http', parsed: p }]);
  assert.match(s, /## 1\. with-ids\.http/);
  assert.equal(D.countRequests([{ name: 'with-ids.http', parsed: p }]), p.requests.length);
  p.requests.forEach(r => {
    assert.ok(s.includes(String(r.method).toUpperCase()), '缺少方法 ' + r.method);
    assert.ok(s.includes(D.cell(r.url)), '缺少 URL ' + r.url);
  });
  if (p.fileId) assert.match(s, /文件 ID `7f3a9c21`/);
  if (p.requests.some(r => r.interfaceId)) assert.match(s, /\| 接口 ID \|/);
});
ok('手写风格 fixture 的变量与 JSON 请求体都进文档', () => {
  const text = fs.readFileSync(path.join(root, 'tools/fixtures/handwritten.http'), 'utf8');
  const p = H.parseHttpFile(text, { fileName: 'handwritten.http' });
  const s = D.formatDoc([{ name: 'handwritten.http', parsed: p }]);
  assert.match(s, /\| `\{\{baseUrl\}\}` \| https:\/\/api\.example\.com \|/);
  assert.match(s, /```json/);
  assert.match(s, /"sku": "A-1001"/);
  assert.match(s, /\*\*`POST`/);
});

console.log('\n' + pass + ' 项通过');
