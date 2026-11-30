/* 教程内容自测。运行：node tools/mock-tutorial.test.mjs
 *
 * 核心一条：教程里的示例必须能被真实解析器解析。
 * 「教错了比没教程更糟」，所以这条断言放在测试里，改语法忘了改文案会直接红。
 */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const H = require('../ui/http-file.js');
const T = require('../ui/mock-tutorial.js');

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

ok('两个场景都有步骤', () => {
  assert.ok(T.file.length >= 4);
  assert.ok(T.panel.length >= 3);
  assert.deepEqual(T.forMode('panel'), T.panel);
  assert.deepEqual(T.forMode('mock'), T.file);
  assert.deepEqual(T.forMode(undefined), T.file);
});

ok('每步都有 id / title / html', () => {
  T.file.concat(T.panel).forEach(s => {
    assert.ok(s.id && s.title && s.html, '缺字段: ' + JSON.stringify(s && s.id));
  });
});

ok('id 不重复', () => {
  const ids = T.file.concat(T.panel).map(s => s.id);
  assert.equal(new Set(ids).size, ids.length);
});

ok('可插入的示例都能被 mock 解析器解析出至少一条路由', () => {
  const insertable = T.file.concat(T.panel).filter(s => s.code && s.insert !== false);
  assert.ok(insertable.length >= 4, '至少要有 4 段能一键插入的示例');
  insertable.forEach(s => {
    const doc = H.parseHttpFile(s.code, { mode: 'mock' });
    assert.equal(doc.mode, 'mock');
    assert.ok(doc.routes.length > 0, '示例「' + s.title + '」解析不出路由');
  });
});

ok('可插入的示例没有致命 warning', () => {
  const insertable = T.file.concat(T.panel).filter(s => s.code && s.insert !== false);
  insertable.forEach(s => {
    const doc = H.parseHttpFile(s.code, { mode: 'mock' });
    const bad = doc.warnings.filter(w => /不合法|无法作为路由|在任何路由之外/.test(w));
    assert.deepEqual(bad, [], '示例「' + s.title + '」有问题: ' + bad.join('; '));
  });
});

ok('状态码 / 延迟 示例确实带上了指令', () => {
  const step = T.file.find(s => s.id === 'directives');
  const doc = H.parseHttpFile(step.code, { mode: 'mock' });
  assert.equal(doc.routes[0].status, 201);
  assert.equal(doc.routes[0].delay, 800);
});

ok('路径参数示例确实能抓到 id', () => {
  const step = T.file.find(s => s.id === 'params');
  const doc = H.parseHttpFile(step.code, { mode: 'mock' });
  assert.deepEqual(doc.routes[0].params, ['id']);
  assert.match(doc.routes[0].body, /\{\{id\}\}/);
});

ok('三层开关示例：collection 与接口都标了 disabled', () => {
  const step = T.file.find(s => s.id === 'switches');
  const doc = H.parseHttpFile(step.code, { mode: 'mock' });
  assert.equal(doc.disabled, true, '文件头 @disabled 要能关整个 collection');
  assert.equal(doc.routes[0].disabled, true);
});

ok('示意性示例标了 insert:false（避免被插进文件里）', () => {
  const exportStep = T.file.find(s => s.id === 'export');
  const reasonStep = T.panel.find(s => s.id === 'reason');
  assert.equal(exportStep.insert, false);
  assert.equal(reasonStep.insert, false);
});

ok('allCode 只返回有 code 的步骤', () => {
  const all = T.allCode();
  assert.ok(all.length >= 5);
  assert.ok(all.every(x => x.code.length > 0));
});

console.log('\n' + pass + ' 项通过');
