/* JSON 上色自测（请求体编辑框和响应「原始」视图共用 hlJSON）。运行：node tools/json-hl.test.mjs
 *
 * 这套正则被两处复用：响应体的「原始」视图，以及请求体编辑框（透明 textarea 底下的 <pre>）。
 * 编辑框那层最怕两件事——上色破坏了原文（丢字符 / 少转义把 HTML 注进去）或漏上色，
 * 所以这里既验配色分类，也验「剥掉标签后必须和 esc 过的原文一字不差」。
 */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);

/* json-view.js 是 IIFE 挂 window.POLARIS_JV，加载时只解构 core，不碰 document */
globalThis.window = {};
globalThis.window.POLARIS_CORE = {
  $: () => null, el: () => null, copy: () => {}, bytes: () => '0 B', fmtDate: () => '',
  esc: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
};
require('../ui/json-view.js');
const { hlJSON } = globalThis.window.POLARIS_JV;

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

const strip = s => s.replace(/<[^>]+>/g, '');

ok('hlJSON 已导出', () => assert.equal(typeof hlJSON, 'function'));

ok('键 / 串 / 数字 / 布尔 / null 各归各色', () => {
  const html = hlJSON('{"a":1,"b":"x","c":true,"d":null,"e":-2.5e3}');
  assert.match(html, /<span class="tok-key">&quot;a&quot;<\/span>/);
  assert.match(html, /<span class="tok-str">&quot;x&quot;<\/span>/);
  assert.match(html, /<span class="tok-num">1<\/span>/);
  assert.match(html, /<span class="tok-bool">true<\/span>/);
  assert.match(html, /<span class="tok-null">null<\/span>/);
  assert.match(html, /<span class="tok-num">-2.5e3<\/span>/);
});

ok('冒号留在标签外面（键的冒号不能被一起吃进去）', () => {
  assert.match(hlJSON('{"a":1}'), /<\/span>:</);
});

ok('行内注释 / 中文 / 变量占位符不吞字', () => {
  const src = '{"名字":"张三","t":"{{$datetimeIso}}","u":"http://x.cn/a?b=1&c=2"}';
  assert.equal(strip(hlJSON(src)), globalThis.window.POLARIS_CORE.esc(src));
  assert.match(hlJSON(src), /tok-str/);
});

ok('HTML 被转义，不会把标签注进 <pre>', () => {
  const html = hlJSON('{"x":"<img onerror=alert(1)>"}');
  assert.ok(!/<img/.test(html), '原文的 <img 必须变成 &lt;img');
  assert.match(html, /&lt;img/);
});

ok('非法 JSON 也能上色（还在一行行敲的时候不是合法 JSON）', () => {
  const html = hlJSON('{\n  "a": 1,\n  "b": [1, 2,');
  assert.match(html, /tok-key/);
  assert.match(html, /tok-num/);
});

ok('空串 / 纯空白不出标签', () => {
  assert.equal(hlJSON(''), '');
  assert.equal(hlJSON('   \n  '), '   \n  ');
});

ok('剥掉标签后与原文一致（随机样本对拍）', () => {
  const samples = [
    '{}', '[]', '{"a":{"b":[1,2,{"c":"d"}]}}',
    JSON.stringify({ url: 'https://a.b/c?x=1&y=2', n: 0, t: true, f: false, z: null }),
    JSON.stringify({ s: 'a "quoted" \\ backslash \n newline' }),
    JSON.stringify([1, 2.5, -3, 1e10, '中文', 'emoji 🙂']),
  ];
  for (const s of samples) assert.equal(strip(hlJSON(s)), globalThis.window.POLARIS_CORE.esc(s), s);
});

console.log('\n' + pass + ' 项通过');
