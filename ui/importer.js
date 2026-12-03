/* importer.js — 外部接口描述文件 → .http 结构（Postman Collection / OpenAPI 3 / Swagger 2）。
 *
 * 纯函数，无 DOM / 无宿主依赖；IIFE 挂 window.POLARIS_IMPORT，Node 可直接 require 做单测。
 *
 * 设计约束（与 http-file.js 保持一致）：
 *   1. 只产出「结构」，不拼文件文本 —— 最终由 POLARIS_HTTP.serializeCollection() 落成 .http；
 *   2. 不静默丢弃：所有降级都进 warnings，预览里逐条可见；
 *   3. 不做任何执行：脚本（Postman 的 event / pre-request / test）只搬进脚本块，插件本来就不执行。
 *
 * 一个文件可以装多个 collection：每条请求记着自己来自哪个集合（tag = collection 名），
 * 落成文件时由 serializeRequests 按集合分组，一个集合只写一个分界头 + 一行 `# @tag`，
 * 后续请求继承 —— 备份文件里 20 个集合不会变成 20 条请求头顶 20 行标签。
 * 颜色由名字在 UI 侧稳定派生，不落盘 —— 换个机器、换个人打开，同一个 tag 还是同一个颜色。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;

  var MAX_DEPTH = 6;        /* $ref 递归上限，防止自引用 schema 打转 */
  var MAX_REQ = 2000;       /* 单次导入上限，防止误选大文件把 UI 卡死 */

  function str(v) { return v == null ? '' : String(v); }
  function isObj(v) { return v != null && typeof v === 'object' && !Array.isArray(v); }
  function isArr(v) { return Array.isArray(v); }
  function trim(s) { return str(s).replace(/^\s+|\s+$/g, ''); }

  /* tag 名：允许中文与空格，但压掉控制字符、限长，避免把文件写坏 */
  function tagName(v) {
    var s = trim(str(v)).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ');
    return s.slice(0, 60);
  }

  /* 请求标题：压成一行的短名，长度上限与侧栏一致 */
  function reqTitle(v, fallback) {
    var s = trim(str(v)).replace(/[\r\n\t]+/g, ' ');
    return (s || fallback || '').slice(0, 80);
  }

  /* ---------- 识别 ---------- */

  function parseLoose(text) {
    var t = str(text).replace(/^\uFEFF/, '').replace(/^\s+/, '');
    if (!t) return { ok: false };
    if (t.charAt(0) !== '{' && t.charAt(0) !== '[') return { ok: false };
    try { return { ok: true, value: JSON.parse(t) }; }
    catch (e) {
      /* Postman 导出偶尔带 BOM 或不合法换行，再试一次去尾逗号 */
      try { return { ok: true, value: JSON.parse(t.replace(/,\s*([}\]])/g, '$1')) }; }
      catch (e2) { return { ok: false, error: String((e2 && e2.message) || e2) }; }
    }
  }

  /* 看得出是 Postman 的 schema / 结构 */
  function looksPostman(v) {
    if (!isObj(v)) return false;
    if (isObj(v.info) && /getpostman\.com\/json\/collection/i.test(str(v.info.schema))) return true;
    if (isObj(v.info) && isArr(v.item)) return true;
    return false;
  }

  /* 识别：text 或已解析的对象都能吃。返回 { kind, label, name, warnings } */
  function detect(src) {
    var v = typeof src === 'string' ? parseLoose(src) : { ok: true, value: src };
    if (!v.ok) {
      return { kind: 'unknown', label: '无法识别', reason: v.error ? 'JSON 解析失败：' + v.error : '文件不是 JSON' };
    }
    var o = v.value;

    /* Postman Data Dump：一次导出多个 collection */
    if (isObj(o) && isArr(o.collections) && o.collections.some(looksPostman)) {
      return { kind: 'postman-dump', label: 'Postman 数据转储（多集合）', name: 'postman-export' };
    }
    /* 多个 collection 直接排成数组 */
    if (isArr(o) && o.length && looksPostman(o[0])) {
      return { kind: 'postman-dump', label: 'Postman 集合数组（多集合）', name: 'postman-export' };
    }
    if (looksPostman(o)) {
      var ver = /v2\.1/.test(str(o.info.schema)) ? '2.1' : (/v2\.0/.test(str(o.info.schema)) ? '2.0' : '');
      return { kind: 'postman', label: 'Postman Collection' + (ver ? ' v' + ver : ''), name: trim(o.info.name) };
    }
    if (/^3(\.\d+)*$/.test(str(o.openapi))) {
      return { kind: 'openapi3', label: 'OpenAPI ' + str(o.openapi), name: trim(isObj(o.info) ? o.info.title : '') };
    }
    if (str(o.swagger) === '2.0') {
      return { kind: 'swagger2', label: 'Swagger 2.0', name: trim(isObj(o.info) ? o.info.title : '') };
    }
    /* Apifox 原生导出：结构像 OpenAPI 但字段是私有扩展，直接提示改导出格式更省事 */
    if (isObj(o) && (o.apiCollection || o.apifoxProject || o.$schema === 'apifox')) {
      return { kind: 'apifox-raw', label: 'Apifox 原生格式', reason: 'apifox' };
    }
    /* Insomnia 导出 */
    if (isObj(o) && str(o._type) === 'export' && isArr(o.resources)) {
      return { kind: 'insomnia', label: 'Insomnia 导出', reason: 'insomnia' };
    }
    return { kind: 'unknown', label: '无法识别', reason: 'unknown' };
  }

  /* ---------- Postman ---------- */

  function pmAuthHeader(auth, warnings, where) {
    if (!isObj(auth)) return null;
    var type = str(auth.type).toLowerCase();
    /* v2.1 的 auth 参数是 [{key,value}] 数组，v1/部分工具导出的是对象，两种都认 */
    function get(key) {
      var bag = auth[type];
      if (isArr(bag)) {
        for (var i = 0; i < bag.length; i++) if (str(bag[i].key) === key) return str(bag[i].value);
        return '';
      }
      if (isObj(bag)) return str(bag[key]);
      return '';
    }
    if (type === 'noauth') return null;
    if (type === 'bearer') {
      var tk = get('token');
      return { k: 'Authorization', v: 'Bearer ' + (tk || '{{token}}') };
    }
    if (type === 'basic') {
      var u = get('username'), p = get('password');
      /* .http 没有 base64 语法，留明文占位让人自己换；不假装能算出来 */
      return { k: 'Authorization', v: 'Basic {{basicAuth}}' + (u || p ? '' : '') };
    }
    if (type === 'apikey') {
      var kn = get('key'), kv = get('value'), kin = get('in') || 'header';
      if (kin === 'query') return { k: '__query__', v: (kn || 'key') + '=' + (kv || '') };
      return { k: kn || 'X-API-Key', v: kv };
    }
    warnings.push(where + '：认证类型 ' + (type || '未填') + ' 无法等价成 .http 请求头，已跳过（请手工补）');
    return null;
  }

  function pmUrl(u) {
    if (typeof u === 'string') return trim(u);
    if (!isObj(u)) return '';
    if (str(u.raw)) return trim(u.raw);
    var host = isArr(u.host) ? u.host.join('.') : str(u.host);
    var path = isArr(u.path) ? u.path.join('/') : str(u.path);
    var url = host + (path ? '/' + path.replace(/^\//, '') : '');
    if (isArr(u.query) && u.query.length) {
      var qs = u.query.filter(function (q) { return q && !q.disabled && str(q.key) !== ''; })
        .map(function (q) { return encodeURIComponent(str(q.key)) + '=' + str(q.value); });
      if (qs.length) url += '?' + qs.join('&');
    }
    return url;
  }

  function pmBody(body, warnings, where) {
    var out = { body: '', bodyType: 'none', headers: [] };
    if (!isObj(body)) return out;
    var mode = str(body.mode).toLowerCase();
    if (mode === 'raw') {
      var raw = str(body.raw);
      var lang = isObj(body.options) && isObj(body.options.raw) ? str(body.options.raw.language).toLowerCase() : '';
      out.body = raw;
      if (lang === 'json' || (!lang && /^[\s]*[[{]/.test(raw))) {
        out.bodyType = 'json';
        out.headers.push({ k: 'Content-Type', v: 'application/json' });
      } else if (lang === 'xml') {
        out.bodyType = 'text';
        out.headers.push({ k: 'Content-Type', v: 'application/xml' });
      } else {
        out.bodyType = raw ? 'text' : 'none';
      }
      return out;
    }
    if (mode === 'urlencoded') {
      var pairs = (isArr(body.urlencoded) ? body.urlencoded : [])
        .filter(function (p) { return p && !p.disabled && str(p.key) !== ''; })
        .map(function (p) { return encodeURIComponent(str(p.key)) + '=' + str(p.value); });
      out.body = pairs.join('&');
      out.bodyType = 'text';
      out.headers.push({ k: 'Content-Type', v: 'application/x-www-form-urlencoded' });
      return out;
    }
    if (mode === 'formdata') {
      var parts = isArr(body.formdata) ? body.formdata : [];
      var files = 0;
      var bnd = 'WpaImportBoundary';
      var lines = [];
      parts.forEach(function (p) {
        if (!p || p.disabled || str(p.key) === '') return;
        if (str(p.type) === 'file') {
          files++;
          /* Postman 导出的文件字段只有本机绝对路径，换台机器就失效 —— 用 < 路径 表示，
           * 本机能跑就跑，跑不了会在发送时报「文件不存在」，比静默发个空段诚实。 */
          var src = isArr(p.src) ? str(p.src[0]) : str(p.src);
          lines.push('--' + bnd);
          lines.push('Content-Disposition: form-data; name="' + str(p.key) + '"; filename="' + (src.split(/[\\/]/).pop() || 'file') + '"');
          lines.push('Content-Type: application/octet-stream');
          lines.push('');
          lines.push('< ' + (src || './' + str(p.key)));
        } else {
          lines.push('--' + bnd);
          lines.push('Content-Disposition: form-data; name="' + str(p.key) + '"');
          lines.push('');
          lines.push(str(p.value));
        }
      });
      lines.push('--' + bnd + '--');
      out.body = lines.join('\n');
      out.bodyType = 'multipart';
      out.headers.push({ k: 'Content-Type', v: 'multipart/form-data; boundary=' + bnd });
      if (files) warnings.push(where + '：有 ' + files + ' 个文件字段，已写成 `< 本地绝对路径`，换机器后需重新指定');
      return out;
    }
    if (mode === 'graphql') {
      var g = isObj(body.graphql) ? body.graphql : {};
      out.body = JSON.stringify({ query: str(g.query), variables: (function () {
        try { return JSON.parse(str(g.variables || '{}')); } catch (e) { return {}; }
      })() }, null, 2);
      out.bodyType = 'json';
      out.headers.push({ k: 'Content-Type', v: 'application/json' });
      warnings.push(where + '：GraphQL 已降级成 {query, variables} 的 raw JSON，原来的 graphql 字段没了');
      return out;
    }
    if (mode === 'file') {
      var fsrc = isObj(body.file) ? str(body.file.src) : '';
      if (fsrc) {
        out.bodyFromFile = fsrc;
        out.bodyType = /\.json$/i.test(fsrc) ? 'json' : 'file';
      }
      return out;
    }
    return out;
  }

  function pmScripts(events, warnings, where) {
    var pre = '', post = '';
    (isArr(events) ? events : []).forEach(function (ev) {
      if (!isObj(ev) || !isObj(ev.script)) return;
      var code = isArr(ev.script.exec) ? ev.script.exec.join('\n') : str(ev.script.exec);
      if (!trim(code)) return;
      if (str(ev.listen) === 'prerequest') pre = code;
      else if (str(ev.listen) === 'test') post = code;
    });
    if (pre) warnings.push(where + '：预请求脚本已原样保留，但插件不执行脚本');
    if (post) warnings.push(where + '：测试脚本已原样保留，但插件不执行脚本');
    return { pre: pre, post: post };
  }

  /* 递归展开 item 树。folderPath 只用于 warning 里的定位，.tag 用 collection 名 */
  function pmWalk(items, ctx, out) {
    (isArr(items) ? items : []).forEach(function (it) {
      if (!isObj(it)) return;
      if (isArr(it.item)) {
        pmWalk(it.item, ctx, out);
        return;
      }
      if (!isObj(it.request)) return;
      if (out.length >= MAX_REQ) return;
      var r = it.request;
      /* Postman 备份里 method 是外部字符串：只认已知 HTTP 方法，其余回落 GET。
       * 这个值会写进 .http，最后进到方法标签（innerHTML）与 class 属性里。 */
      var method = str(r.method || 'GET').trim().toUpperCase();
      if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE', 'CONNECT', 'WEBSOCKET'].indexOf(method) < 0) method = 'GET';
      var url = pmUrl(r.url);
      var title = reqTitle(it.name, method + ' ' + url);
      var where = '「' + title + '」';

      var headers = [];
      var skipped = 0;
      (isArr(r.header) ? r.header : []).forEach(function (h) {
        if (!isObj(h)) return;
        if (h.disabled) { skipped++; return; }
        if (str(h.key) === '') return;
        headers.push({ k: str(h.key), v: str(h.value) });
      });
      if (skipped) ctx.warnings.push(where + '：' + skipped + ' 个被禁用的请求头在 .http 里没有等价语法，已丢弃');

      var auth = pmAuthHeader(isObj(r.auth) ? r.auth : ctx.auth, ctx.warnings, where);
      var queryPair = null;
      if (auth && auth.k === '__query__') {
        queryPair = auth.v;
        auth = null;
        if (queryPair) url += (url.indexOf('?') >= 0 ? '&' : '?') + queryPair;
      } else if (auth) {
        var has = headers.some(function (h) { return h.k.toLowerCase() === auth.k.toLowerCase(); });
        if (!has) headers.push(auth);
      }

      var b = pmBody(r.body, ctx.warnings, where);
      b.headers.forEach(function (h) {
        var has = headers.some(function (x) { return x.k.toLowerCase() === h.k.toLowerCase(); });
        if (!has) headers.push(h);
      });

      var sc = pmScripts(it.event, ctx.warnings, where);

      out.push({
        title: title,
        method: method,
        url: url,
        headers: headers,
        body: b.body || '',
        bodyType: b.bodyType || 'none',
        bodyFromFile: b.bodyFromFile || null,
        preScript: sc.pre || null,
        postScript: sc.post || null,
        tag: ctx.tag
      });
    });
  }

  function fromPostman(o, warnings) {
    var name = trim(isObj(o.info) ? o.info.name : '') || 'postman';
    var fileVars = {};
    (isArr(o.variable) ? o.variable : []).forEach(function (v) {
      if (isObj(v) && str(v.key)) fileVars[str(v.key)] = str(v.value);
    });
    var ctx = { tag: tagName(name), warnings: warnings, auth: isObj(o.auth) ? o.auth : null };
    var requests = [];
    pmWalk(o.item, ctx, requests);
    return { name: name, fileVars: fileVars, requests: requests };
  }

  function fromPostmanDump(o, warnings) {
    var list = isArr(o) ? o : (isArr(o.collections) ? o.collections : []);
    var requests = [];
    var fileVars = {};
    var names = [];
    list.forEach(function (c) {
      if (!looksPostman(c)) return;
      var one = fromPostman(c, warnings);
      names.push(one.name);
      Object.keys(one.fileVars).forEach(function (k) {
        /* 同名变量跨集合冲突：先到先得，冲突时把值合成 tag 前缀，避免静默覆盖 */
        if (fileVars[k] == null) fileVars[k] = one.fileVars[k];
        else if (fileVars[k] !== one.fileVars[k]) warnings.push('变量 @' + k + ' 在多个集合里值不同，保留第一个（' + fileVars[k] + '）');
      });
      requests = requests.concat(one.requests);
    });
    return {
      name: names.length === 1 ? names[0] : ('merged-' + names.length + '-collections'),
      fileVars: fileVars,
      requests: requests
    };
  }

  /* ---------- OpenAPI / Swagger ---------- */

  /* $ref 解引用：#/components/schemas/X、#/definitions/X、#/parameters/X */
  function deref(spec, schema, depth) {
    if (!isObj(schema) || depth > MAX_DEPTH) return schema;
    var ref = str(schema.$ref);
    if (!ref) return schema;
    if (ref.charAt(0) !== '#') return schema;
    var parts = ref.replace(/^#\//, '').split('/');
    var cur = spec;
    for (var i = 0; i < parts.length; i++) {
      var key = decodeURIComponent(parts[i]).replace(/~1/g, '/').replace(/~0/g, '~');
      if (cur == null) return schema;
      cur = cur[key];
    }
    return isObj(cur) ? cur : schema;
  }

  /* 从 schema 造一个能直接发的示例体。优先 example > default > enum[0] > 按 type 兜底。 */
  function sampleOf(spec, schema, depth, seen) {
    depth = depth || 0;
    seen = seen || {};
    if (depth > MAX_DEPTH) return null;
    var s = deref(spec, schema, depth);
    if (!isObj(s)) return null;
    if (s.example !== undefined) return s.example;
    if (s.default !== undefined) return s.default;
    /* allOf 合并成对象，取所有 properties */
    if (isArr(s.allOf)) {
      var merged = {};
      var okMerge = true;
      s.allOf.forEach(function (sub) {
        var v = sampleOf(spec, sub, depth + 1, seen);
        if (isObj(v)) Object.keys(v).forEach(function (k) { merged[k] = v[k]; });
        else if (v !== null) okMerge = false;
      });
      return okMerge ? merged : merged;
    }
    if (isArr(s.oneOf) && s.oneOf.length) return sampleOf(spec, s.oneOf[0], depth + 1, seen);
    if (isArr(s.anyOf) && s.anyOf.length) return sampleOf(spec, s.anyOf[0], depth + 1, seen);
    if (isArr(s.enum) && s.enum.length) return s.enum[0];

    var t = str(s.type);
    if (!t && isObj(s.properties)) t = 'object';
    if (!t && s.items) t = 'array';
    if (t === 'object') {
      var out = {};
      var props = isObj(s.properties) ? s.properties : {};
      Object.keys(props).forEach(function (k) {
        var v = sampleOf(spec, props[k], depth + 1, seen);
        if (v !== null) out[k] = v;
      });
      if (isObj(s.additionalProperties)) {
        var av = sampleOf(spec, s.additionalProperties, depth + 1, seen);
        if (av !== null && !Object.keys(out).length) out.key = av;
      }
      return out;
    }
    if (t === 'array') {
      var item = sampleOf(spec, s.items, depth + 1, seen);
      return item === null ? [] : [item];
    }
    if (t === 'integer' || t === 'number') return t === 'integer' ? 0 : 0.0;
    if (t === 'boolean') return false;
    if (t === 'string') {
      var f = str(s.format);
      if (f === 'date-time') return '2026-01-01T00:00:00Z';
      if (f === 'date') return '2026-01-01';
      if (f === 'uuid') return '00000000-0000-4000-8000-000000000000';
      if (f === 'email') return 'user@example.com';
      if (f === 'uri') return 'https://example.com';
      return 'string';
    }
    /* 无 type 的裸 schema：给空对象比给 null 安全 */
    if (isObj(s.properties)) return {};
    return null;
  }

  /* 参数里的示例：schema.example > example > schema.default > 按 type 兜底 */
  function paramValue(spec, p) {
    if (p && p.example !== undefined) return p.example;
    var s = p && isObj(p.schema) ? deref(spec, p.schema, 0) : null;
    if (isObj(s)) {
      if (s.example !== undefined) return s.example;
      if (s.default !== undefined) return s.default;
      if (isArr(s.enum) && s.enum.length) return s.enum[0];
    }
    if (p && p.default !== undefined) return p.default;
    var v = sampleOf(spec, s || { type: 'string' }, 0, {});
    return v === null ? 'string' : v;
  }

  function scalarText(v) {
    if (v == null) return '';
    if (typeof v === 'object') { try { return JSON.stringify(v); } catch (e) { return ''; } }
    return String(v);
  }

  /* OpenAPI 3 与 Swagger 2 的主体差异集中在这一个函数里 */
  function fromOpenApi(spec, warnings) {
    var isSw = str(spec.swagger) === '2.0';
    var info = isObj(spec.info) ? spec.info : {};
    var name = trim(info.title) || 'openapi';
    var fileVars = {};
    var warningsList = warnings;

    var baseUrl = '';
    if (isSw) {
      var scheme = isArr(spec.schemes) && spec.schemes.length ? str(spec.schemes[0]) : 'https';
      var host = str(spec.host);
      var bp = str(spec.basePath);
      if (host) baseUrl = scheme + '://' + host + (bp && bp !== '/' ? bp : '');
      else if (bp) baseUrl = bp;
    } else {
      var servers = isArr(spec.servers) ? spec.servers : [];
      if (servers.length) {
        baseUrl = str(servers[0].url);
        /* 服务器 URL 里的变量：{region}.api.com → {{region}}，并在文件头给默认值 */
        var sv = isObj(servers[0].variables) ? servers[0].variables : {};
        baseUrl = baseUrl.replace(/\{([^}]+)\}/g, function (_, k) {
          var d = isObj(sv[k]) && sv[k].default != null ? str(sv[k].default) : '';
          fileVars[k] = d;
          return '{{' + k + '}}';
        });
        if (servers.length > 1) warningsList.push('接口有 ' + servers.length + ' 个 server，只用了第一个：' + baseUrl);
      }
    }
    if (baseUrl) fileVars.baseUrl = baseUrl;

    /* 路径参数 → {{var}}，值取 example/default；同名参数在不同路径里值不同就只留第一个 */
    var pathVars = {};
    var requests = [];
    var paths = isObj(spec.paths) ? spec.paths : {};
    var globalSecurity = isArr(spec.security) ? spec.security : [];

    /* 认证：取第一个 securityScheme 造一个占位头 */
    var authHeader = null;
    var schemes = {};
    if (isSw) schemes = isObj(spec.securityDefinitions) ? spec.securityDefinitions : {};
    else schemes = isObj(spec.components) && isObj(spec.components.securitySchemes) ? spec.components.securitySchemes : {};
    var schemeNames = Object.keys(schemes);
    if (schemeNames.length) {
      var sn = schemeNames[0];
      var sc = schemes[sn];
      if (isObj(sc)) {
        if (str(sc.type) === 'http' && /bearer/i.test(str(sc.scheme))) {
          authHeader = { k: 'Authorization', v: 'Bearer {{token}}' };
          fileVars.token = fileVars.token || '';
        } else if (str(sc.type) === 'http' && /basic/i.test(str(sc.scheme))) {
          authHeader = { k: 'Authorization', v: 'Basic {{basicAuth}}' };
          fileVars.basicAuth = fileVars.basicAuth || '';
        } else if (str(sc.type) === 'apiKey') {
          var where = str(sc.in) === 'query' ? '__query__' : 'header';
          authHeader = { k: where === 'query' ? '__query__' : (str(sc.name) || 'X-API-Key'), v: '{{apiKey}}' };
          fileVars.apiKey = fileVars.apiKey || '';
        } else if (str(sc.type) === 'oauth2') {
          authHeader = { k: 'Authorization', v: 'Bearer {{accessToken}}' };
          fileVars.accessToken = fileVars.accessToken || '';
          warningsList.push('认证是 OAuth2，只写了 `Authorization: Bearer {{accessToken}}` 占位，token 需自己取');
        }
        if (schemeNames.length > 1) warningsList.push('接口定义了 ' + schemeNames.length + ' 种认证，只自动填了第一种（' + sn + '）');
      }
    }

    /* 参数收集：path 级与 operation 级都要收全（query/header 也可能写在 path 级）；
     * $ref 形式的参数（#/components/parameters/X）先解引用。 */
    function walkParams(list, bag) {
      (isArr(list) ? list : []).forEach(function (p) {
        var resolved = deref(spec, p, 0);
        if (isObj(resolved)) bag.push(resolved);
      });
    }

    Object.keys(paths).forEach(function (rawPath) {
      var item = paths[rawPath];
      if (!isObj(item)) return;
      var pathLevel = [];
      walkParams(item.parameters, pathLevel);

      Object.keys(item).forEach(function (method) {
        var m = method.toUpperCase();
        if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].indexOf(m) < 0) return;
        var op = item[method];
        if (!isObj(op)) return;
        if (requests.length >= MAX_REQ) return;

        var opParams = pathLevel.slice();
        walkParams(op.parameters, opParams);
        /* Swagger 2 的 body 参数是 in:"body" */
        var bodyParam = null;
        opParams = opParams.filter(function (p) {
          if (str(p.in) === 'body') { bodyParam = p; return false; }
          return true;
        });

        var title = reqTitle(op.summary || op.operationId || (m + ' ' + rawPath), m + ' ' + rawPath);
        var where = '「' + title + '」';
        var url = rawPath;
        var query = [];
        var headers = [];

        opParams.forEach(function (p) {
          var nm = str(p.name);
          if (!nm) return;
          var loc = str(p.in);
          var val = paramValue(spec, p);
          if (loc === 'path') {
            url = url.split('{' + nm + '}').join('{{' + nm + '}}');
            if (pathVars[nm] === undefined) pathVars[nm] = scalarText(val);
          } else if (loc === 'query') {
            query.push(encodeURIComponent(nm) + '={{' + nm + '}}');
            if (pathVars[nm] === undefined) pathVars[nm] = scalarText(val);
          } else if (loc === 'header') {
            headers.push({ k: nm, v: '{{' + nm + '}}' });
            if (pathVars[nm] === undefined) pathVars[nm] = scalarText(val);
          } else if (loc === 'formData' || loc === 'cookie') {
            /* 表单参数单独处理；cookie 在 .http 里就是 Cookie 头，但本插件不自动拼，提示一声 */
            if (loc === 'cookie') warningsList.push(where + '：cookie 参数 ' + nm + ' 未自动填（.http 不拼 Cookie 头）');
          }
        });

        if (query.length) url += (url.indexOf('?') >= 0 ? '&' : '?') + query.join('&');

        /* 请求体 */
        var body = '', bodyType = 'none';
        var ct = '';
        if (isSw) {
          if (bodyParam) {
            var sample = sampleOf(spec, bodyParam.schema, 0, {});
            body = sample === null ? '' : JSON.stringify(sample, null, 2);
            bodyType = 'json';
            var consumes = isArr(op.consumes) && op.consumes.length ? str(op.consumes[0]) : (isArr(spec.consumes) && spec.consumes.length ? str(spec.consumes[0]) : 'application/json');
            ct = consumes;
            if (!/json/i.test(consumes)) bodyType = 'text';
          }
        } else if (isObj(op.requestBody)) {
          var rb = deref(spec, op.requestBody, 0);
          var content = isObj(rb) && isObj(rb.content) ? rb.content : {};
          var keys = Object.keys(content);
          if (keys.length) {
            var pick = keys.filter(function (k) { return /json/i.test(k); })[0] || keys[0];
            var media = content[pick];
            ct = pick;
            if (isObj(media) && media.example !== undefined) {
              body = typeof media.example === 'string' ? media.example : JSON.stringify(media.example, null, 2);
              bodyType = /json/i.test(pick) ? 'json' : 'text';
            } else if (isObj(media) && isObj(media.examples)) {
              var ek = Object.keys(media.examples)[0];
              var ex = isObj(media.examples[ek]) ? media.examples[ek].value : null;
              body = ex === undefined || ex === null ? '' : (typeof ex === 'string' ? ex : JSON.stringify(ex, null, 2));
              bodyType = /json/i.test(pick) ? 'json' : 'text';
            } else if (isObj(media) && isObj(media.schema)) {
              var s2 = sampleOf(spec, media.schema, 0, {});
              body = s2 === null ? '' : (typeof s2 === 'string' ? s2 : JSON.stringify(s2, null, 2));
              bodyType = /json/i.test(pick) ? 'json' : (/form/i.test(pick) ? 'text' : 'text');
            }
            if (/form-urlencoded/i.test(pick)) {
              /* 表单体按 schema 拼 a=1&b=2，比一整坨 JSON 更接近原本语义 */
              var fs = isObj(media) ? sampleOf(spec, media.schema, 0, {}) : null;
              if (isObj(fs)) {
                body = Object.keys(fs).map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(scalarText(fs[k])); }).join('&');
                bodyType = 'text';
              }
            }
            if (keys.length > 1) warningsList.push(where + '：请求体有多种 Content-Type，只取了 ' + pick);
          }
        }

        if (ct) headers.push({ k: 'Content-Type', v: ct });

        /* 认证头：operation.security 显式写了空数组 = 这条不需要认证 */
        var sec = isArr(op.security) ? op.security : globalSecurity;
        var needAuth = isArr(sec) && sec.length > 0;
        if (authHeader && (needAuth || (!isArr(op.security) && authHeader))) {
          if (authHeader.k === '__query__') url += (url.indexOf('?') >= 0 ? '&' : '?') + 'apiKey={{apiKey}}';
          else if (!headers.some(function (h) { return h.k.toLowerCase() === authHeader.k.toLowerCase(); })) headers.push({ k: authHeader.k, v: authHeader.v });
        }

        /* tag：operation.tags[0] 优先；没有就退到路径第一段，让「一个文件多个 collection」有名字可打 */
        var tag = isArr(op.tags) && op.tags.length ? tagName(op.tags[0]) : '';
        if (!tag) {
          var seg = rawPath.split('/').filter(function (x) { return x && x.charAt(0) !== '{'; })[0];
          tag = tagName(seg ? '/' + seg : name);
        }

        var reqName = str(op.operationId) || '';
        requests.push({
          title: title,
          name: reqName ? reqName.replace(/[^0-9A-Za-z_\-]/g, '_').slice(0, 40) : '',
          method: m,
          url: (baseUrl ? '{{baseUrl}}' : '') + url,
          headers: headers,
          body: body,
          bodyType: bodyType,
          tag: tag
        });
        if (str(op.deprecated) === 'true') warningsList.push(where + '：接口标记为 deprecated（已废弃）');
      });
    });

    /* 路径变量统一塞文件头，没取到示例值的给 1 */
    Object.keys(pathVars).forEach(function (k) {
      if (fileVars[k] == null || fileVars[k] === '') fileVars[k] = pathVars[k] === '' ? '1' : pathVars[k];
    });

    return { name: name, fileVars: fileVars, requests: requests };
  }

  /* ---------- 入口 ---------- */

  /* 主入口：文本/对象 → { ok, kind, label, name, fileVars, requests, tags, warnings, stats }
   * opts: { tagMode: 'collection' | 'none' }  'none' = 全部不打 tag（单集合且不想分组时用） */
  function importText(src, opts) {
    opts = opts || {};
    var d = detect(src);
    var warnings = [];

    if (d.kind === 'apifox-raw') {
      return {
        ok: false, kind: d.kind, label: d.label, code: 'NEED_POSTMAN',
        message: '这是 Apifox 的原生导出格式，字段是私有的，解析不了',
        hint: '在 Apifox 里改用「导出 → Postman Collection v2.1」或「OpenAPI 3」再导入，两种都支持'
      };
    }
    if (d.kind === 'insomnia') {
      return {
        ok: false, kind: d.kind, label: d.label, code: 'NEED_POSTMAN',
        message: '这是 Insomnia 的导出格式（resources 数组）',
        hint: 'Insomnia 里改用「Export → Postman Collection v2.1」再导入'
      };
    }
    if (d.kind === 'unknown') {
      return {
        ok: false, kind: 'unknown', label: d.label, code: 'UNKNOWN',
        message: d.reason === 'unknown' ? '认不出这个文件是什么格式' : d.reason,
        hint: '支持 Postman Collection v2.0/v2.1、Postman 数据转储、OpenAPI 3.x、Swagger 2.0'
      };
    }

    var v = typeof src === 'string' ? parseLoose(src) : { ok: true, value: src };
    if (!v.ok) {
      return { ok: false, kind: d.kind, label: d.label, code: 'NOT_JSON', message: 'JSON 解析失败：' + v.error, hint: '文件可能被截断，或不是 UTF-8' };
    }
    var o = v.value;
    var got;
    if (d.kind === 'postman') got = fromPostman(o, warnings);
    else if (d.kind === 'postman-dump') got = fromPostmanDump(o, warnings);
    else got = fromOpenApi(o, warnings);

    var requests = got.requests || [];
    if (!requests.length) {
      return {
        ok: false, kind: d.kind, label: d.label, code: 'EMPTY',
        message: '文件里没有找到任何请求',
        hint: d.kind === 'postman' || d.kind === 'postman-dump' ? '检查导出时是否勾选了接口' : '检查 paths 是否为空'
      };
    }

    if (opts.tagMode === 'none') requests.forEach(function (r) { r.tag = ''; });

    /* tag 顺序按首次出现，UI 拿这个顺序分配颜色，保证同一次导入配色稳定 */
    var tags = [];
    requests.forEach(function (r) {
      if (r.tag && tags.indexOf(r.tag) < 0) tags.push(r.tag);
    });

    return {
      ok: true,
      kind: d.kind,
      label: d.label,
      name: got.name || d.name || 'imported',
      fileVars: got.fileVars || {},
      requests: requests,
      tags: tags,
      warnings: warnings,
      stats: {
        requests: requests.length,
        tags: tags.length,
        warnings: warnings.length,
        bodyCount: requests.filter(function (r) { return r.bodyType && r.bodyType !== 'none'; }).length
      }
    };
  }

  /* 把导入结果落成 .http 文本（依赖 http-file.js 的序列化器） */
  function toHttpText(result, opts) {
    var H = (typeof window !== 'undefined' ? window.POLARIS_HTTP : null) || (typeof globalThis !== 'undefined' ? globalThis.POLARIS_HTTP : null);
    if (!H) throw new Error('POLARIS_IMPORT.toHttpText 需要先加载 http-file.js');
    opts = opts || {};
    var header = [];
    if (result && result.label) header.push('# 由 ' + result.label + ' 导入（' + (result.stats ? result.stats.requests : 0) + ' 个请求）');
    return H.serializeCollection({
      fileVars: (result && result.fileVars) || {},
      requests: (result && result.requests) || []
    }, { eol: opts.eol || '\n', header: header.join('\n'), notes: false });
  }

  var api = {
    detect: detect,
    importText: importText,
    toHttpText: toHttpText,
    sampleOf: sampleOf,
    tagName: tagName,
    MAX_REQ: MAX_REQ
  };
  root.POLARIS_IMPORT = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
