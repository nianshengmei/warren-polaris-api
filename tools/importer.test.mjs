/* importer.js 自测：Postman / OpenAPI / Swagger → .http 结构。运行：node tools/importer.test.mjs */
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
const I = require('../ui/importer.js');
const H = require('../ui/http-file.js');

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

/* ---------------- Postman Collection v2.1 ---------------- */
const pm = {
  info: { _postman_id: 'x', name: '订单服务', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  variable: [{ key: 'baseUrl', value: 'https://api.shop.test' }, { key: 'token', value: 'T-1' }],
  auth: { type: 'bearer', bearer: [{ key: 'token', value: '{{token}}' }] },
  item: [
    {
      name: '订单',
      item: [
        {
          name: '创建订单',
          request: {
            method: 'POST',
            header: [
              { key: 'Content-Type', value: 'application/json' },
              { key: 'X-Trace', value: 'off', disabled: true }
            ],
            body: { mode: 'raw', raw: '{"sku":"A1","n":2}', options: { raw: { language: 'json' } } },
            url: { raw: '{{baseUrl}}/orders', host: ['{{baseUrl}}'], path: ['orders'] }
          },
          event: [{ listen: 'test', script: { exec: ['pm.test("ok", function(){});'] } }]
        },
        {
          name: '订单详情',
          request: { method: 'GET', header: [], url: '{{baseUrl}}/orders/1' }
        }
      ]
    },
    {
      name: '上传附件',
      request: {
        method: 'POST',
        header: [],
        body: {
          mode: 'formdata',
          formdata: [
            { key: 'note', value: 'hello', type: 'text' },
            { key: 'file', type: 'file', src: 'C:\\tmp\\a.png' }
          ]
        },
        url: '{{baseUrl}}/upload'
      }
    }
  ]
};

const r1 = I.importText(JSON.stringify(pm));
ok('识别 Postman v2.1', () => {
  assert.equal(r1.ok, true);
  assert.equal(r1.kind, 'postman');
  assert.match(r1.label, /2\.1/);
});
ok('Postman 变量进文件头', () => {
  assert.equal(r1.fileVars.baseUrl, 'https://api.shop.test');
  assert.equal(r1.fileVars.token, 'T-1');
});
ok('folder 递归平铺 + 标题', () => {
  assert.equal(r1.requests.length, 3);
  assert.equal(r1.requests[0].title, '创建订单');
  assert.equal(r1.requests[1].title, '订单详情');
  assert.equal(r1.requests[2].title, '上传附件');
});
ok('collection 名当 tag', () => {
  assert.deepEqual(r1.tags, ['订单服务']);
  assert.equal(r1.requests[0].tag, '订单服务');
});
ok('collection 级 auth 继承成 Authorization 头', () => {
  const auth = r1.requests[0].headers.find((h) => h.k === 'Authorization');
  assert.equal(auth.v, 'Bearer {{token}}');
});
ok('禁用头丢弃并告警', () => {
  assert.equal(r1.requests[0].headers.some((h) => h.k === 'X-Trace'), false);
  assert.ok(r1.warnings.some((w) => /X-Trace|1 个被禁用的请求头/.test(w)));
});
ok('raw json body 补 Content-Type', () => {
  assert.equal(r1.requests[0].body, '{"sku":"A1","n":2}');
  assert.equal(r1.requests[0].bodyType, 'json');
  assert.ok(r1.requests[0].headers.some((h) => h.k === 'Content-Type' && /json/.test(h.v)));
});
ok('测试脚本保留但标注不执行', () => {
  assert.match(r1.requests[0].postScript, /pm\.test/);
  assert.ok(r1.warnings.some((w) => /不执行脚本/.test(w)));
});
ok('formdata 拆成 multipart 分段', () => {
  const body = r1.requests[2].body;
  assert.equal(r1.requests[2].bodyType, 'multipart');
  assert.match(body, /name="note"/);
  assert.match(body, /< C:\\tmp\\a\.png/);
  assert.ok(r1.warnings.some((w) => /文件字段/.test(w)));
});
ok('stats 统计', () => {
  assert.equal(r1.stats.requests, 3);
  assert.equal(r1.stats.tags, 1);
  assert.ok(r1.stats.bodyCount >= 2);
});

/* url 对象拆散字段也能拼回来 */
ok('url 对象 host/path/query 拼接', () => {
  const r = I.importText({
    info: { name: 'S', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [{ name: 'q', request: { method: 'GET', url: { host: ['api.test'], path: ['v1', 'list'], query: [{ key: 'page', value: '2' }, { key: 'x', value: '1', disabled: true }] } } }]
  });
  assert.equal(r.requests[0].url, 'api.test/v1/list?page=2');
});
ok('apikey in query 拼到 URL', () => {
  const r = I.importText({
    info: { name: 'S', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: [{ name: 'q', request: { method: 'GET', url: 'https://a.test/x', auth: { type: 'apikey', apikey: [{ key: 'key', value: 'api_key' }, { key: 'value', value: 'v1' }, { key: 'in', value: 'query' }] } } }]
  });
  assert.equal(r.requests[0].url, 'https://a.test/x?api_key=v1');
});

/* ---------------- Postman 数据转储（多集合） ---------------- */
const dump = {
  info: { _postman_id: 'd', name: 'dump', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
  collections: [
    { info: { name: '集合甲', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: 'a1', request: { method: 'GET', url: 'https://a/1' } }] },
    { info: { name: '集合乙', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [{ name: 'b1', request: { method: 'GET', url: 'https://b/1' } }] }
  ]
};
ok('数据转储 = 多集合，按名字打 tag', () => {
  const r = I.importText(JSON.stringify(dump));
  assert.equal(r.kind, 'postman-dump');
  assert.equal(r.requests.length, 2);
  assert.deepEqual(r.tags, ['集合甲', '集合乙']);
  assert.equal(r.requests[0].tag, '集合甲');
  assert.equal(r.requests[1].tag, '集合乙');
});

/* ---------------- OpenAPI 3 ---------------- */
const oa = {
  openapi: '3.0.1',
  info: { title: '用户中心', version: '1.0.0' },
  servers: [{ url: 'https://api.user.test/v1' }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
    schemas: {
      User: { type: 'object', properties: { id: { type: 'integer', example: 7 }, name: { type: 'string', example: '张三' }, tags: { type: 'array', items: { type: 'string' } } } }
    }
  },
  paths: {
    '/users/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', example: 42 } }],
      get: { tags: ['user'], summary: '取用户', parameters: [{ name: 'withTags', in: 'query', schema: { type: 'boolean', default: true } }] },
      put: { tags: ['user'], summary: '改用户', requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/User' } } } } }
    },
    '/health': { get: { summary: '健康检查', security: [] } }
  }
};
const r2 = I.importText(JSON.stringify(oa));
ok('识别 OpenAPI 3', () => {
  assert.equal(r2.kind, 'openapi3');
  assert.equal(r2.name, '用户中心');
});
ok('servers[0] 变 baseUrl 变量', () => {
  assert.equal(r2.fileVars.baseUrl, 'https://api.user.test/v1');
  assert.match(r2.requests[0].url, /^\{\{baseUrl\}\}\/users\/\{\{id\}\}/);
});
ok('路径参数转 {{id}} 并给默认值', () => {
  assert.equal(r2.fileVars.id, '42');
});
ok('query 参数转 {{var}} 并给默认值', () => {
  assert.match(r2.requests[0].url, /withTags=\{\{withTags\}\}/);
  assert.equal(r2.fileVars.withTags, 'true');
});
ok('operation.tags[0] 当 tag', () => {
  assert.equal(r2.requests[0].tag, 'user');
});
ok('securitySchemes 填 Bearer 头', () => {
  assert.ok(r2.requests[0].headers.some((h) => h.k === 'Authorization' && /Bearer \{\{token\}\}/.test(h.v)));
  assert.equal(r2.fileVars.token, '');
});
ok('operation.security=[] 的接口不填认证', () => {
  const health = r2.requests.find((r) => /health/.test(r.url));
  assert.ok(health);
  assert.equal(health.headers.some((h) => h.k === 'Authorization'), false);
});
ok('$ref schema 生成示例体', () => {
  const put = r2.requests.find((r) => r.method === 'PUT');
  const b = JSON.parse(put.body);
  assert.equal(b.id, 7);
  assert.equal(b.name, '张三');
  assert.deepEqual(b.tags, ['string']);
  assert.equal(put.bodyType, 'json');
});

/* 没有 tags 时退到路径首段 */
ok('无 tag 时用路径首段', () => {
  const r = I.importText({
    openapi: '3.0.0',
    info: { title: 'X' },
    paths: { '/pets/{pid}': { get: { summary: 'pet' } } }
  });
  assert.equal(r.requests[0].tag, '/pets');
});

/* ---------------- Swagger 2.0 ---------------- */
const sw = {
  swagger: '2.0',
  info: { title: '老接口', version: '1' },
  host: 'legacy.test',
  basePath: '/api',
  schemes: ['https'],
  securityDefinitions: { key: { type: 'apiKey', name: 'X-Key', in: 'header' } },
  consumes: ['application/json'],
  paths: {
    '/items': {
      post: {
        tags: ['item'],
        summary: '新增',
        parameters: [
          { name: 'trace', in: 'header', type: 'string', default: 't-1' },
          { name: 'body', in: 'body', schema: { type: 'object', properties: { sku: { type: 'string', example: 'S1' } } } }
        ]
      }
    }
  }
};
const r3 = I.importText(JSON.stringify(sw));
ok('识别 Swagger 2.0', () => {
  assert.equal(r3.kind, 'swagger2');
  assert.equal(r3.fileVars.baseUrl, 'https://legacy.test/api');
  assert.equal(r3.requests[0].url, '{{baseUrl}}/items');
});
ok('Swagger body 参数 → JSON 体', () => {
  assert.equal(JSON.parse(r3.requests[0].body).sku, 'S1');
  assert.equal(r3.requests[0].bodyType, 'json');
});
ok('Swagger header 参数占位', () => {
  assert.ok(r3.requests[0].headers.some((h) => h.k === 'trace' && h.v === '{{trace}}'));
  assert.equal(r3.fileVars.trace, 't-1');
});

/* ---------------- 错误分支 ---------------- */
ok('Apifox 原生格式给出改导出的指引', () => {
  const r = I.importText(JSON.stringify({ apiCollection: [{ name: 'x' }] }));
  assert.equal(r.ok, false);
  assert.equal(r.code, 'NEED_POSTMAN');
  assert.match(r.hint, /Postman|OpenAPI/);
});
ok('Insomnia 同样给指引', () => {
  const r = I.importText(JSON.stringify({ _type: 'export', resources: [] }));
  assert.equal(r.code, 'NEED_POSTMAN');
});
ok('不是 JSON', () => {
  const r = I.importText('<html>nope</html>');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'UNKNOWN');
});
ok('空集合', () => {
  const r = I.importText({ info: { name: 'E', schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' }, item: [] });
  assert.equal(r.code, 'EMPTY');
});
ok('tagMode=none 不打标签', () => {
  const r = I.importText(JSON.stringify(pm), { tagMode: 'none' });
  assert.deepEqual(r.tags, []);
  assert.equal(r.requests[0].tag, '');
});

/* ---------------- 落成 .http 并回读 ---------------- */
ok('toHttpText 产出可回读的 .http（tag 往返）', () => {
  const text = I.toHttpText(r2);
  assert.match(text, /^# 由 OpenAPI/m);
  assert.match(text, /@baseUrl = https:\/\/api\.user\.test\/v1/);
  const back = H.parseHttpFile(text, { fileName: 'x.http' });
  assert.equal(back.requests.length, r2.requests.length);
  assert.equal(back.requests[0].tag, 'user');
  assert.match(back.requests[0].url, /\{\{baseUrl\}\}\/users\/\{\{id\}\}/);
  assert.deepEqual(back.warnings, []);
});
ok('多集合写进一个文件，tag 各归各', () => {
  const text = I.toHttpText(I.importText(JSON.stringify(dump)));
  const back = H.parseHttpFile(text, { fileName: 'x.http' });
  assert.deepEqual(back.requests.map((r) => r.tag), ['集合甲', '集合乙']);
});

/* ---------------- tag 语法本身 ---------------- */
ok('@tag 支持中文与空格，限长 60', () => {
  const t = H.parseHttpFile('### a\n# @tag 用户 中心\nGET https://x/1\n', {});
  assert.equal(t.requests[0].tag, '用户 中心');
  const long = H.parseHttpFile('### a\n# @tag ' + 'x'.repeat(100) + '\nGET https://x/1\n', {});
  assert.equal(long.requests[0].tag.length, 60);
});
ok('@tag 是集合级作用域：写一次管到下一个 @tag', () => {
  const t = H.parseHttpFile('# @tag 订单\n### a\nGET https://x/1\n### b\nGET https://x/2\n', {});
  assert.deepEqual(t.requests.map((r) => r.tag), ['订单', '订单'], '后面的段落要继承');
});
ok('@tag 不带名字 = 作用域到此结束', () => {
  const t = H.parseHttpFile('# @tag 订单\n### a\nGET https://x/1\n# @tag\n### b\nGET https://x/2\n', {});
  assert.deepEqual(t.requests.map((r) => r.tag), ['订单', '']);
});
ok('@tag 只向下生效，不回头改上一条', () => {
  /* 两条 ### 之间的 @tag 是「下一段的头」，不能把上一条的标签一起改掉 */
  const t = H.parseHttpFile('### a\n# @tag 甲\nGET https://x/1\n\n# @tag 乙\n### b\nGET https://x/2\n', {});
  assert.deepEqual(t.requests.map((r) => r.tag), ['甲', '乙']);
});
ok('序列化把 @tag 写在 ### 之后第一行', () => {
  const s = H.serializeRequest({ title: 'abc', tag: '甲', method: 'GET', url: 'https://x', headers: [] }, {});
  assert.equal(s.split('\n')[1], '# @tag 甲');
});
ok('serializeRequests 每个集合只写一个分界头', () => {
  const s = H.serializeRequests([
    { title: 'a1', method: 'GET', url: 'https://x/1', headers: [], tag: '甲' },
    { title: 'a2', method: 'GET', url: 'https://x/2', headers: [], tag: '甲' },
    { title: 'b1', method: 'GET', url: 'https://x/3', headers: [], tag: '乙' }
  ], {});
  assert.equal((s.match(/^# @tag /gm) || []).length, 2, '两个集合两行标签，不是三条');
  assert.match(s, /^# ═+ 甲 ═+$/m, '标签上方要有集合分界头');
  assert.equal(s.split('\n')[0].charAt(0), '#', '文件以分界头开始');
});
ok('追加时接着文件末尾的集合写，不重复分界头', () => {
  const s = H.serializeRequests([{ title: 'a2', method: 'GET', url: 'https://x/2', headers: [], tag: '甲' }], { activeTag: '甲' });
  assert.ok(s.indexOf('# @tag') < 0, '同一个集合续写不再插标签');
});
ok('没有 tag 不写多余行', () => {
  const s = H.serializeRequest({ title: 'abc', method: 'GET', url: 'https://x', headers: [] }, {});
  assert.equal(s.split('\n')[1], 'GET https://x');
});

console.log('\n' + pass + ' 项通过');
