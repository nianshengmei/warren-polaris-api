/* mock-routes.js 自测：解析 → 汇总 → 冲突。
 * 运行：node tools/mock-routes.test.mjs
 *
 * 这里不造假 doc，全部用真实解析器产出，保证「解析 → 汇总」这条链路没有缝隙。
 */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const H = require('../ui/http-file.js');
const M = require('../ui/mock-routes.js');

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

function file(path, text) {
  return { path, name: path.split('/').pop(), doc: H.parseHttpFile(text, { fileName: path, mode: 'mock' }) };
}

const users = file('api/user.http.mock', `# @file_id mockUser1
@org = 研发部

### 用户详情
# @interface_id u7x2k9ab
GET /v1/users/{{id}}
Content-Type: application/json

{"id":"{{id}}","org":"{{org}}"}

### 创建用户
POST /v1/users
Content-Type: application/json

{"ok":true}

### 已下线的接口
# @disabled
DELETE /v1/users/{{id}}

{}`);

const orders = file('api/order.http.mock', `### 订单列表
GET /v1/orders

[]`);

const closed = file('api/legacy.http.mock', `# @disabled
### 老接口
GET /v1/legacy

{}`);

ok('扩展名判定', () => {
  assert.ok(M.isMockPath('a.http.mock'));
  assert.ok(M.isMockPath('a.rest.mock'));
  assert.ok(M.isMockPath('A.HTTP.MOCK'));
  assert.ok(!M.isMockPath('a.http'));
  assert.ok(!M.isMockPath('a.mock'));
});

ok('两个文件汇总成一张表', () => {
  const r = M.build([users, orders]);
  assert.equal(r.stats.collections, 2);
  assert.equal(r.stats.routes, 4);
  assert.equal(r.stats.enabled, 3, 'disabled 的那条不算可用');
  assert.equal(r.stats.conflicts, 0);
});

ok('下发的路由带齐 sidecar 需要的字段', () => {
  const r = M.build([users]);
  const one = r.routes.find(x => x.title === '用户详情');
  assert.equal(one.method, 'GET');
  assert.equal(one.path, '/v1/users/{{id}}');
  assert.equal(one.status, 200);
  assert.equal(one.delay, 0);
  assert.equal(one.interfaceId, 'u7x2k9ab');
  assert.equal(one.source, 'user.http.mock');
  assert.equal(one.headers[0].k, 'Content-Type');
  assert.match(one.body, /\{\{id\}\}/);
});

ok('文件级变量原样带下去（sidecar 求值时用）', () => {
  const r = M.build([users]);
  assert.equal(r.routes[0].vars.org, '研发部');
});

ok('disabled 的路由仍然下发，但标记 disabled（这样能回 reason:disabled）', () => {
  const r = M.build([users]);
  const off = r.routes.find(x => x.title === '已下线的接口');
  assert.ok(off, '必须下发，否则 sidecar 只能回 no-route');
  assert.equal(off.disabled, true);
});

ok('collection 级 @disabled：路由仍下发但全部置 disabled', () => {
  const r = M.build([closed]);
  assert.equal(r.routes.length, 1);
  assert.equal(r.routes[0].disabled, true);
  assert.equal(r.collections[0].disabled, true);
  assert.equal(r.stats.enabled, 0);
});

ok('同文件内两条同方法同路径 = 冲突，两边都不下发', () => {
  const bad = file('dup.http.mock', `### 一个
GET /v1/x

{"a":1}

### 另一个
GET /v1/x

{"a":2}`);
  const r = M.build([bad]);
  assert.equal(r.conflicts.length, 1);
  assert.equal(r.conflicts[0].key, 'GET /v1/x');
  assert.equal(r.conflicts[0].items.length, 2);
  assert.equal(r.routes.length, 0, '冲突的两边都不挂');
  assert.equal(r.all.length, 2, '但管理页要能看到它们');
  assert.ok(r.all.every(x => x.conflicting));
});

ok('跨文件同路由也是冲突，且名单里能看出是哪两个文件', () => {
  const a = file('a.http.mock', `### 甲
GET /v1/same

{}`);
  const b = file('b.http.mock', `### 乙
GET /v1/same

{}`);
  const r = M.build([a, b]);
  assert.equal(r.conflicts.length, 1);
  const srcs = r.conflicts[0].items.map(x => x.source).sort();
  assert.deepEqual(srcs, ['a.http.mock', 'b.http.mock']);
  assert.equal(r.routes.length, 0);
});

ok('方法不同不算冲突', () => {
  const a = file('a.http.mock', `### 读
GET /v1/x

{}`);
  const b = file('b.http.mock', `### 写
POST /v1/x

{}`);
  const r = M.build([a, b]);
  assert.equal(r.conflicts.length, 0);
  assert.equal(r.routes.length, 2);
});

ok('路径写法不同但归一后相同 = 冲突（{{baseUrl}} 前缀 / 末尾斜杠 / 查询串）', () => {
  const a = file('a.http.mock', `### 全路径
GET {{baseUrl}}/v1/x/

{}`);
  const b = file('b.http.mock', `### 带查询
GET /v1/x?page=1

{}`);
  const r = M.build([a, b]);
  assert.equal(r.conflicts.length, 1, '这两个其实是同一条路由');
  assert.equal(r.conflicts[0].key, 'GET /v1/x');
});

ok('冲突条目不污染统计：routes 里一个都不出现', () => {
  const a = file('a.http.mock', `### 甲
GET /v1/x

{}`);
  const b = file('b.http.mock', `### 乙
GET /v1/x

{}`);
  const c = file('c.http.mock', `### 丙
GET /v1/y

{}`);
  const r = M.build([a, b, c]);
  assert.equal(r.stats.routes, 3);
  assert.equal(r.stats.conflicts, 1);
  assert.equal(r.stats.enabled, 1, '/v1/y 是唯一能用的');
  assert.deepEqual(r.routes.map(x => x.path), ['/v1/y']);
});

ok('非 .http.mock 文件被忽略', () => {
  const r = M.build([{ path: 'a.http', name: 'a.http', doc: { routes: [{ method: 'GET', url: '/x' }] } }]);
  assert.equal(r.stats.collections, 0);
  assert.equal(r.routes.length, 0);
});

ok('空输入不炸', () => {
  const r = M.build([]);
  assert.deepEqual(r.stats, { collections: 0, routes: 0, enabled: 0, conflicts: 0 });
  assert.deepEqual(M.build(null).routes, []);
});

ok('collection 表信息（管理页要显示）', () => {
  const r = M.build([users, orders, closed]);
  const u = r.collections.find(c => c.name === 'user.http.mock');
  assert.equal(u.total, 3);
  assert.equal(u.enabled, 2);
  assert.equal(u.disabled, false);
  assert.equal(u.fileId, 'mockUser1');
  const c = r.collections.find(c => c.name === 'legacy.http.mock');
  assert.equal(c.disabled, true);
});

console.log('\n' + pass + ' 项通过');
