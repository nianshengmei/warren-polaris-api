/* .http.mock 解析自测（mock 模式）。运行：node tools/mock-parse.test.mjs
 *
 * 重点验证三件容易错的事：
 *   1. mock 模式下「空行之后是响应体」，不能被当成请求体/脚本/外部文件解析
 *   2. 三个指令的两个作用域（文件头 @disabled = 关整个 collection，段内 = 关这条）
 *   3. 路径归一化：完整 URL / {{baseUrl}} / 查询串 / 末尾斜杠 都要归成同一条路由
 */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const H = require('../ui/http-file.js');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sample = `# @file_id mock0001
# 用户服务 mock —— 一个 .http.mock 就是一个 collection
# 每个 ### 段是一条 mock 路由；分隔线下面写的是「返回什么」

@defaultName = 张三

### 用户详情
# @interface_id u7x2k9ab
# @status 200
# @delay 120
# 路径里的 {{id}} 是路径参数，会回填到响应体
GET /v1/users/{{id}}
Content-Type: application/json

{"code":0,"data":{"id":"{{id}}","name":"{{defaultName}}"}}

### 创建用户
# @interface_id p3m8n2cd
# @status 201
POST /v1/users
Content-Type: application/json

{"code":0,"data":{"id":"{{$guid}}"}}

### 订单列表（暂时没实现，先关掉）
# @interface_id o9k1z4ef
# @disabled
GET /v1/users/{{id}}/orders
Content-Type: application/json

{"code":0,"data":[]}
`;

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

const m = H.parseHttpFile(sample, { fileName: 'user.http.mock', mode: 'mock' });

ok('识别为 mock 模式，route 与 request 同一数组', () => {
  assert.equal(m.mode, 'mock');
  assert.equal(m.routes, m.requests);
  assert.equal(m.routes.length, 3);
});

ok('文件身份与变量照常解析（与 .http 同一套）', () => {
  assert.equal(m.fileId, 'mock0001');
  assert.equal(m.fileVars.defaultName, '张三');
});

ok('段标题 / 方法 / 路径', () => {
  assert.deepEqual(m.routes.map(r => [r.title, r.method, r.path]), [
    ['用户详情', 'GET', '/v1/users/{{id}}'],
    ['创建用户', 'POST', '/v1/users'],
    ['订单列表（暂时没实现，先关掉）', 'GET', '/v1/users/{{id}}/orders'],
  ]);
});

ok('@status / @delay 默认值与显式值', () => {
  assert.equal(m.routes[0].status, 200);
  assert.equal(m.routes[0].delay, 120);
  assert.equal(m.routes[1].status, 201);
  assert.equal(m.routes[1].delay, 0, '没写 @delay 时是 0，不是 -1');
});

ok('段内 @disabled 只关那一条', () => {
  assert.equal(m.routes[0].disabled, false);
  assert.equal(m.routes[1].disabled, false);
  assert.equal(m.routes[2].disabled, true);
});

ok('空行之后是响应体，且原样保留', () => {
  assert.match(m.routes[0].body, /"name":"\{\{defaultName\}\}"/);
  assert.match(m.routes[1].body, /\{\{\$guid\}\}/, '内置变量原样留在 body，发送时再求值');
});

ok('响应体内容里的 # 指令字样不会误判（只在行首整行匹配才算指令）', () => {
  const t = `### a
GET /a

{"note":"# @status 500 不是指令，只是字符串"}`;
  const r = H.parseHttpFile(t, { mode: 'mock' });
  assert.equal(r.routes[0].status, 200, '不能被 body 里的字样改掉');
});

ok('路径参数 {{id}} 提取', () => {
  assert.deepEqual(m.routes[0].params, ['id']);
});

ok('Content-Type 决定 bodyType，不解析 multipart', () => {
  assert.equal(m.routes[0].bodyType, 'json');
  const mp = H.parseHttpFile(`### 回放一个 multipart 响应
GET /mp
Content-Type: multipart/form-data; boundary=X

--X
Content-Disposition: form-data; name="a"

1
--X--`, { mode: 'mock' });
  assert.equal(mp.routes[0].bodyType, 'text');
  assert.match(mp.routes[0].body, /^--X/, '原始字节原样返回，不被拆成 parts');
  assert.equal(mp.routes[0].multipart, undefined);
});

ok('collection 级 @disabled（首段之前）', () => {
  const t = `# @disabled
### a
GET /a

{}`;
  const r = H.parseHttpFile(t, { mode: 'mock' });
  assert.equal(r.disabled, true);
  assert.equal(r.routes[0].disabled, false, 'collection 开关不污染单条路由');
});

ok('段内 @disabled 写在 ### 之后、请求行之前（文档示例的写法）', () => {
  const t = `### a
# @disabled
GET /a

{}`;
  assert.equal(H.parseHttpFile(t, { mode: 'mock' }).routes[0].disabled, true);
});

ok('@disabled 写在请求行之后也算段内', () => {
  const t = `### a
GET /a
# @disabled

{}`;
  assert.equal(H.parseHttpFile(t, { mode: 'mock' }).routes[0].disabled, true);
});

ok('@status 非法值降级为 200 并给 warning', () => {
  const r = H.parseHttpFile(`### a
# @status abc
GET /a

{}`, { mode: 'mock' });
  assert.equal(r.routes[0].status, 200);
  assert.ok(r.warnings.some(w => w.includes('@status')));
});

ok('@status 越界（999）同样降级', () => {
  const r = H.parseHttpFile(`### a
# @status 999
GET /a

{}`, { mode: 'mock' });
  assert.equal(r.routes[0].status, 200);
});

ok('@delay 超上限截断到 30000 并给 warning', () => {
  const r = H.parseHttpFile(`### a
# @delay 999999
GET /a

{}`, { mode: 'mock' });
  assert.equal(r.routes[0].delay, H.MOCK_DELAY_MAX);
  assert.ok(r.warnings.some(w => w.includes('上限')));
});

ok('@delay 负数降级为 0', () => {
  const r = H.parseHttpFile(`### a
# @delay -5
GET /a

{}`, { mode: 'mock' });
  assert.equal(r.routes[0].delay, 0);
});

ok('路径归一化：完整 URL / {{baseUrl}} / 查询串 / 末尾斜杠', () => {
  assert.equal(H.mockPathOf('https://api.x.com:8080/v1/users?page=2'), '/v1/users');
  assert.equal(H.mockPathOf('{{baseUrl}}/v1/users'), '/v1/users');
  assert.equal(H.mockPathOf('/v1/users/'), '/v1/users');
  assert.equal(H.mockPathOf('/'), '/');
  assert.equal(H.mockPathOf('v1/users'), '/v1/users');
  assert.equal(H.mockPathOf('/v1/users#frag'), '/v1/users');
});

ok('同一条路由的不同写法产同一个 routeKey', () => {
  const a = H.mockRouteKey('GET', '{{baseUrl}}/v1/users/');
  const b = H.mockRouteKey('get', '/v1/users');
  assert.equal(a, b);
  assert.equal(a, 'GET /v1/users');
});

ok('方法不同即不同路由', () => {
  assert.notEqual(H.mockRouteKey('GET', '/a'), H.mockRouteKey('POST', '/a'));
});

ok(':id 是 {{id}} 的等价写法', () => {
  assert.equal(H.mockPathOf('/v1/users/:id'), '/v1/users/:id');
  assert.deepEqual(H.mockParamsOf('/v1/users/:id'), ['id']);
  assert.deepEqual(H.mockParamsOf('/u/{{uid}}/o/:oid'), ['uid', 'oid']);
});

ok('mock 模式下 {% %} 不被当脚本（响应体可能是任意文本）', () => {
  const r = H.parseHttpFile(`### a
GET /a

{% this is just text %}` , { mode: 'mock' });
  assert.match(r.routes[0].body, /\{% this is just text %\}/);
  assert.equal(r.routes[0].postScript, '', '不能被当成响应脚本');
});

ok('mock 模式下 < 路径 不被当外部文件引用', () => {
  const r = H.parseHttpFile(`### a
GET /a

< ./resp.json`, { mode: 'mock' });
  assert.equal(r.routes[0].bodyFromFile, null);
  assert.match(r.routes[0].body, /resp\.json/);
});

ok('mock 模式下不提示「URL 为相对地址」', () => {
  const r = H.parseHttpFile(`### a
GET /a

{}`, { mode: 'mock' });
  assert.ok(!r.warnings.some(w => w.includes('相对地址')));
});

ok('空文件给一条可操作的 warning', () => {
  const r = H.parseHttpFile('# 什么都没写\n', { mode: 'mock' });
  assert.equal(r.routes.length, 0);
  assert.ok(r.warnings.some(w => w.includes('还没有任何路由')));
});

ok('路径不以 / 开头时给出提示（但归一化后仍可用）', () => {
  const r = H.parseHttpFile(`### a
GET v1/users

{}`, { mode: 'mock' });
  assert.equal(r.routes[0].path, '/v1/users');
});

ok('http 模式完全不受影响：同一段文字还是请求，不是路由', () => {
  const r = H.parseHttpFile(`### a
# @status 201
GET /a

{}`);
  assert.equal(r.mode, undefined);
  assert.equal(r.routes, undefined);
  assert.equal(r.requests[0].status, undefined, 'http 模式下 @status 只是普通注释');
  assert.ok(r.warnings.some(w => w.includes('相对地址')));
});

/* 「＋ 新建 mock」写出来的模板必须当场就是合法 mock：
 * 这是用户第一次看到的文件，解析不了等于「一建就坏」，比没有入口更糟。
 * 所以不复制一份模板来测 —— 直接从 app.js 里抠出 mockTemplate 执行。 */
ok('新建 mock 的模板能被解析成一条能访问的路由', () => {
  const src = fs.readFileSync(path.join(root, 'ui/app.js'), 'utf8');
  const m = src.match(/function mockTemplate\(\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(m, 'app.js 里找不到 mockTemplate');
  const make = new Function('mockFileId', m[1]);
  const text = make(() => 'testid0001');
  assert.ok(/^# @file_id testid0001/.test(text), '模板第一行要是 @file_id');

  const r = H.parseHttpFile(text, { fileName: 'mock.http.mock', mode: 'mock' });
  assert.equal(r.mode, 'mock');
  assert.equal((r.warnings || []).length, 0, '模板不该有任何告警：' + JSON.stringify(r.warnings));
  assert.equal(r.routes.length, 1, '模板要有一条示例路由');
  const rt = r.routes[0];
  assert.equal(rt.method, 'GET');
  assert.equal(rt.path, '/ping');
  assert.equal(rt.status, 200);
  assert.equal(rt.disabled, false);
  assert.ok(rt.interfaceId, '示例路由要带 interfaceId，访问日志按它归档');
  assert.ok(/\{\{\$datetimeIso\}\}/.test(rt.body), '示例体要保留动态变量，让用户看到回填');
});

console.log('\n' + pass + ' 项通过');
