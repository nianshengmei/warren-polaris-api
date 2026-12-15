/* http-export.js 自测：node tools/export.test.mjs
 * 验「最近 10 条」的取数口径、getResult 两种返回形态、以及 txt 里
 * 请求与响应是不是真的完整（头、体、状态、大小、耗时、来源、二进制标注）。
 */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const E = require('../ui/http-export.js');

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

/* ---------------- 最近 N 条 ---------------- */
const items = [
  { path: 'a.json', savedAt: 1000 },
  { path: 'b.json', savedAt: 4000 },
  { path: 'c.json', savedAt: 2000 },
  { path: 'd.json', savedAt: 3000 },
  { path: 'e.json', savedAt: 4000 },
];

ok('pickRecent 按 savedAt 倒序，默认截 10 条', () => {
  const r = E.pickRecent(items);
  assert.equal(r.length, 5);
  assert.deepEqual(r.map(x => x.path), ['e.json', 'b.json', 'd.json', 'c.json', 'a.json']);
  assert.equal(E.DEFAULT_LIMIT, 10);
});
ok('同一毫秒按 path 倒序，与 listResults 排序口径一致', () => {
  assert.equal(E.pickRecent([{ path: 'x', savedAt: 1 }, { path: 'z', savedAt: 1 }, { path: 'y', savedAt: 1 }], 0)
    .map(x => x.path).join(','), 'z,y,x');
});
ok('limit 生效，0/负数/缺省都不误伤', () => {
  assert.equal(E.pickRecent(items, 2).length, 2);
  assert.equal(E.pickRecent(items, 0).length, 5);
  assert.equal(E.pickRecent(items, -1).length, 5);
  assert.equal(E.pickRecent(items).length, 5);
});
ok('12 条只留最近 10 条，最旧两条被丢掉', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ path: 'p' + i, savedAt: 1000 + i }));
  const r = E.pickRecent(many, 10);
  assert.equal(r.length, 10);
  assert.equal(r[0].path, 'p11');
  assert.equal(r[9].path, 'p2');
  assert.ok(!r.some(x => x.path === 'p0' || x.path === 'p1'));
});
ok('非数组 / 脏数据不抛，缺 savedAt 当 0', () => {
  assert.deepEqual(E.pickRecent(null, 3), []);
  assert.deepEqual(E.pickRecent('nope', 3), []);
  assert.equal(E.pickRecent([null, 7, { path: 'q' }], 3).length, 1);
});

/* ---------------- 文件名 ---------------- */
ok('exportFileName = history_YYYYMMDD_HHMMSS.txt', () => {
  assert.match(E.exportFileName(0), /^history_\d{8}_\d{6}\.txt$/);
  const d = new Date(2026, 11, 15, 9, 8, 7);
  assert.equal(E.exportFileName(d.getTime()), 'history_20261215_090807.txt');
});
ok('同一时间戳得到同一文件名（可复现）', () => {
  assert.equal(E.exportFileName(1765783950000), E.exportFileName(1765783950000));
});
ok('fullTime / shortTime 是本地时间且补零', () => {
  const d = new Date(2026, 0, 2, 3, 4, 5);
  assert.equal(E.fullTime(d.getTime()), '2026-01-02 03:04:05');
  assert.equal(E.shortTime(d.getTime()), '01-02 03:04:05');
  assert.equal(E.shortTime(0), '--');
});

/* ---------------- getResult 两种形态 ---------------- */
const entry = {
  id: 'r1', savedAt: 1765783950000,
  request: {
    name: '获取用户', method: 'post', url: 'https://api.example.com/v1/users',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer abc' },
    body: '{"page":1}', bodyType: 'json', sourceFile: 'demo.http', interfaceId: 'if-1'
  },
  response: {
    status: 200, statusText: 'OK', ok: true, contentType: 'application/json',
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'X-Req-Id': 'r-9' },
    text: '{"ok":true,"data":[1,2]}', size: 23, timeMs: 32, url: 'https://api.example.com/v1/users'
  }
};
const item = { path: '/work/_results/r1.json', savedAt: 1765783950000, method: 'POST', url: entry.request.url, status: 200 };

ok('normalizeEntry 收真 sidecar 的 {path, entry}', () => {
  const n = E.normalizeEntry({ path: item.path, entry });
  assert.equal(n.entry, entry);
  assert.equal(n.item.path, item.path);
});
ok('normalizeEntry 收 dev-server 的裸 entry，并接受外部 item 补 meta', () => {
  const n = E.normalizeEntry(entry, item);
  assert.equal(n.entry, entry);
  assert.equal(n.item.path, item.path);
});
ok('normalizeEntry 拒绝空 / 非快照 / 字符串', () => {
  assert.equal(E.normalizeEntry(null), null);
  assert.equal(E.normalizeEntry('x'), null);
  assert.equal(E.normalizeEntry({ id: 'only' }), null);
  assert.equal(E.normalizeEntry({ entry: null }), null);
});

/* ---------------- 头 ---------------- */
ok('headerLines 收对象并跳过空值', () => {
  assert.deepEqual(E.headerLines({ a: '1', b: '', c: null, d: 0 }), ['a: 1', 'd: 0']);
});
ok('headerLines 收 [k,v] 数组与裸字符串', () => {
  assert.deepEqual(E.headerLines([['A', '1'], ['B', ''], null]), ['A: 1']);
  assert.deepEqual(E.headerLines('X: 1'), ['X: 1']);
  assert.deepEqual(E.headerLines(null), []);
});

/* ---------------- 完整文本 ---------------- */
const txt = E.formatHistoryTxt([{ entry, item }], { at: 1765783950000 });

ok('空列表也产出合法头部，不抛', () => {
  const t = E.formatHistoryTxt([], { at: 1765783950000 });
  assert.match(t, /记录条数: 0/);
  assert.match(t, /没有可导出的记录/);
});
ok('头部有时间与条数，条目用 [i/n] 编号', () => {
  /* 期望按本地时区算，别写死某个时区的字符串（CI 跑在 UTC） */
  assert.match(txt, new RegExp('导出时间: ' + E.fullTime(1765783950000)));
  assert.match(txt, /记录条数: 1/);
  assert.match(txt, /\[1\/1\]/);
});
ok('请求：方法 URL 名 来源文件 接口 ID 结果文件 全在', () => {
  for (const s of ['POST https://api.example.com/v1/users', '接口名称: 获取用户', '来源文件: demo.http',
    '接口 ID : if-1', '结果文件: /work/_results/r1.json', 'Body-Type: json',
    'Content-Type: application/json', 'Authorization: Bearer abc', '{"page":1}']) {
    assert.ok(txt.includes(s), '缺少 ' + s);
  }
});
ok('响应：状态 状态文本 ok 耗时 大小 contentType Final-URL 头 体 全在', () => {
  for (const s of ['--- RESPONSE ---', 'HTTP 200 OK', 'ok=true', 'timeMs=32', 'size=23',
    'Final-URL: https://api.example.com/v1/users', 'X-Req-Id: r-9', '{"ok":true,"data":[1,2]}']) {
    assert.ok(txt.includes(s), '缺少 ' + s);
  }
});
ok('请求段与响应段顺序正确，结尾有汇总', () => {
  assert.ok(txt.indexOf('--- REQUEST ---') < txt.indexOf('--- RESPONSE ---'));
  assert.match(txt, /\(共 1 条，结束\)/);
  assert.ok(txt.endsWith('\n'));
});
ok('二进制响应标注 base64 与字节数，正文照贴不吞', () => {
  const bin = E.formatHistoryTxt([{
    entry: { savedAt: 1, request: { method: 'GET', url: 'https://x/img' }, response: { status: 200, isBase64: true, size: 3, text: 'AQID' } }
  }]);
  assert.match(bin, /响应体为二进制/);
  assert.match(bin, /AQID/);
  assert.match(bin, /原始字节数 3/);
});
ok('空响应体写 (空)，不出现空白段', () => {
  const t = E.formatHistoryTxt([{ entry: { request: { method: 'GET' }, response: { status: 204 } } }]);
  assert.ok(t.includes('(空)'));
  assert.match(t, /HTTP 204/);
});
ok('CRLF 归一成 LF，不出现 \\r', () => {
  const t = E.formatHistoryTxt([{ entry: { request: { body: 'a\r\nb' }, response: { text: 'c\r\nd' } } }]);
  assert.ok(!t.includes('\r'));
  assert.ok(t.includes('a\nb') && t.includes('c\nd'));
});
ok('多条按传入顺序编号，中文不丢', () => {
  const t = E.formatHistoryTxt([
    { entry: { request: { name: '甲', method: 'GET' }, response: { status: 200 } } },
    { entry: { request: { name: '乙', method: 'GET' }, response: { status: 500 } } }
  ]);
  assert.match(t, /\[1\/2\]/);
  assert.match(t, /\[2\/2\]/);
  assert.ok(t.includes('接口名称: 甲') && t.includes('接口名称: 乙'));
  assert.match(t, /记录条数: 2/);
});
ok('脏条目被跳过，仍产出正确条数', () => {
  const t = E.formatHistoryTxt([{ entry }, null, 'x', { entry: { request: {}, response: {} } }]);
  assert.match(t, /记录条数: 2/);
});
ok('formatOne 单条也能直接用', () => {
  const t = E.formatOne({ entry, item }, 0, 1);
  assert.match(t, /\[1\/1\]/);
  assert.ok(t.includes('--- REQUEST ---') && t.includes('--- RESPONSE ---'));
});

console.log('\n' + pass + ' checks passed');
