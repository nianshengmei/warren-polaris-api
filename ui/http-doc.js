/* http-doc.js — 把工作区里已挂载的 .http 文件导成一份 Markdown 接口文档。
 *
 * 数据源是 .http 的解析结果（POLARIS_HTTP.parse 的 { fileVars, requests, ... }），
 * 不读宿主、不碰 DOM、不决定存到哪，可以直接 require 做单测。
 * 纯 Markdown：不引入任何渲染器 / vendor bundle，包体不变，产物好 diff、离线可读。
 *
 * UI（app.js）负责：遍历 state.collections 的解析结果 → pickFile(mode:save,ext:md)
 * → writeFile。源文件里没有的信息（响应状态码、schema）不编造，一律不写。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;

  function str(v) { return v == null ? '' : String(v); }
  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function pad(n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; }
  function stamp(at) {
    var d = new Date(num(at) || Date.now());
    return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' +
           pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }
  function fullTime(at) {
    var d = new Date(num(at) || Date.now());
    return String(d.getFullYear()) + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
           pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function docFileName(at) { return 'api_' + stamp(at) + '.md'; }

  /* Markdown 表格单元格：竖线会破坏表格结构，换行压成 <br>，其余原样保留
   * （{{var}} 是 .http 里真实的变量写法，文档里就该让人看见它，不替他求值）。 */
  function cell(v) {
    return str(v).replace(/\r\n?/g, '\n').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
  }
  /* 围栏长度要盖过正文里最长的反引号串，否则请求体里的 ``` 会把代码块截断 */
  function fence(text, lang) {
    var s = str(text).replace(/\r\n?/g, '\n');
    var longest = 0, m, re = /`+/g;
    while ((m = re.exec(s))) if (m[0].length > longest) longest = m[0].length;
    var tick = '`'.repeat(Math.max(3, longest + 1));
    return tick + (lang || '') + '\n' + s.replace(/\n$/, '') + '\n' + tick;
  }
  function headerRows(headers) {
    var out = [];
    if (Array.isArray(headers)) {
      headers.forEach(function (h) {
        if (!h) return;
        if (Array.isArray(h) && h.length >= 2) out.push({ k: str(h[0]), v: str(h[1]) });
        else if (typeof h === 'object') out.push({ k: str(h.k == null ? h.name : h.k), v: str(h.v == null ? h.value : h.v) });
      });
    } else if (headers && typeof headers === 'object') {
      Object.keys(headers).forEach(function (k) { out.push({ k: k, v: str(headers[k]) }); });
    }
    return out.filter(function (h) { return h.k || h.v; });
  }
  function langOf(req, heads) {
    var ct = '';
    heads.forEach(function (h) { if (/^content-type$/i.test(h.k)) ct = h.v; });
    if (/json/i.test(ct) || req.bodyType === 'json') return 'json';
    if (/xml/i.test(ct)) return 'xml';
    if (/javascript/i.test(ct)) return 'javascript';
    if (/html/i.test(ct)) return 'html';
    return '';
  }

  /* 收口输入：既收裸解析结果，也收 { name, parsed:{...} } 这类包裹形态。
   * 坏数据不抛异常 —— 文档宁可少一节，也不能因为一个字段形状不对而导不出来。 */
  function normalizeFile(f) {
    if (!f || typeof f !== 'object') return null;
    var p = (f.parsed && typeof f.parsed === 'object') ? f.parsed : f;
    var reqs = Array.isArray(p.requests) ? p.requests.filter(function (r) { return r && typeof r === 'object'; }) : [];
    return {
      name: str(f.name || p.fileName || p.name || '未命名文件'),
      path: str(f.path || p.path || ''),
      fileId: str(p.fileId || ''),
      fileVars: (p.fileVars && typeof p.fileVars === 'object') ? p.fileVars : {},
      variables: (p.variables && typeof p.variables === 'object') ? p.variables : {},
      requests: reqs,
      warnings: Array.isArray(p.warnings) ? p.warnings : []
    };
  }
  function normalizeFiles(files) {
    return (Array.isArray(files) ? files : []).map(normalizeFile).filter(Boolean);
  }
  function countRequests(files) {
    return normalizeFiles(files).reduce(function (n, f) { return n + f.requests.length; }, 0);
  }
  /* @tag 是集合级作用域：按首次出现顺序分组，没打标签的归到空组（不显示分组标题） */
  function groupRequests(reqs) {
    var groups = [], byName = {};
    reqs.forEach(function (r) {
      var t = str(r.tag).trim();
      if (!byName[t]) { byName[t] = { name: t, requests: [] }; groups.push(byName[t]); }
      byName[t].requests.push(r);
    });
    return groups;
  }

  /* idx 是文件内的展示序号（1-based），由 formatFile 统一编号 */
  function formatRequest(req, idx) {
    var L = [];
    var name = str(req.name).trim() || ('请求 ' + idx);
    L.push('#### ' + idx + '. ' + name.replace(/\n/g, ' '));
    L.push('');
    var method = str(req.method || 'GET').toUpperCase();
    L.push('**`' + method + '` ' + cell(str(req.url)) + '**');
    L.push('');
    var heads = headerRows(req.headers);
    var meta = [];
    if (req.interfaceId) meta.push(['接口 ID', str(req.interfaceId)]);
    if (req.bodyType && req.bodyType !== 'none') meta.push(['请求体类型', str(req.bodyType)]);
    if (req.bodyFromFile) meta.push(['请求体来自文件', str(req.bodyFromFile)]);
    if (req.line != null) meta.push(['源码行号', String(req.line)]);
    if (meta.length) {
      L.push('| 项 | 值 |'); L.push('| --- | --- |');
      meta.forEach(function (kv) { L.push('| ' + cell(kv[0]) + ' | ' + cell(kv[1]) + ' |'); });
      L.push('');
    }
    if (heads.length) {
      L.push('**请求头**'); L.push('');
      L.push('| 头 | 值 |'); L.push('| --- | --- |');
      heads.forEach(function (h) { L.push('| ' + cell(h.k) + ' | ' + cell(h.v) + ' |'); });
      L.push('');
    }
    var body = str(req.body);
    if (body.trim()) {
      L.push('**请求体**' + (langOf(req, heads) ? '（' + langOf(req, heads) + '）' : '')); L.push('');
      L.push(fence(body, langOf(req, heads))); L.push('');
    }
    /* 脚本与断言也是这个文件的一部分，照原样带出来，不执行、不解释 */
    if (str(req.preScript).trim()) {
      L.push('**预请求脚本**'); L.push(''); L.push(fence(req.preScript, 'javascript')); L.push('');
    }
    if (str(req.postScript).trim()) {
      L.push('**响应脚本 / 断言**'); L.push(''); L.push(fence(req.postScript, 'javascript')); L.push('');
    }
    return L.join('\n');
  }

  /* idx 是文件展示序号（1-based） */
  function formatFile(file, idx) {
    var L = [];
    L.push('## ' + idx + '. ' + cell(file.name)); L.push('');
    if (file.path) { L.push('> 源文件：`' + cell(file.path) + '`' + (file.fileId ? ' · 文件 ID `' + cell(file.fileId) + '`' : '')); L.push(''); }
    var vars = Object.keys(file.variables).sort();
    if (vars.length) {
      L.push('**文件变量**'); L.push('');
      L.push('| 变量 | 值 |'); L.push('| --- | --- |');
      vars.forEach(function (k) { L.push('| `{{' + cell(k) + '}}` | ' + cell(file.variables[k]) + ' |'); });
      L.push('');
    }
    if (!file.requests.length) { L.push('_该文件没有解析出请求。_'); L.push(''); return L.join('\n'); }
    var n = 0;
    groupRequests(file.requests).forEach(function (g) {
      if (g.name) { L.push('### 分组：' + cell(g.name)); L.push(''); }
      g.requests.forEach(function (r) { n++; L.push(formatRequest(r, n)); });
    });
    if (file.warnings.length) {
      L.push('**解析提醒**'); L.push('');
      file.warnings.forEach(function (w) { L.push('- ' + cell(w)); });
      L.push('');
    }
    return L.join('\n');
  }

  /* files: 解析结果数组（或 {name,parsed} 包裹形态）。
   * opts: { at, title, toc } —— at 只影响标题时间戳与文件名，toc=false 关目录。
   * 返回完整 Markdown（末尾一个换行）。 */
  function formatDoc(files, opts) {
    opts = opts || {};
    var list = normalizeFiles(files);
    var at = num(opts.at) || Date.now();
    var total = countRequests(list);
    var L = [];
    L.push('# ' + (str(opts.title) || '接口文档')); L.push('');
    L.push('- 生成时间：' + fullTime(at));
    L.push('- 来源：warren-polaris-api · 工作区 .http 文件');
    L.push('- 文件数：' + list.length + ' · 接口数：' + total);
    L.push('');
    if (opts.toc !== false && list.length) {
      L.push('## 目录'); L.push('');
      list.forEach(function (f, i) {
        L.push('- ' + (i + 1) + '. ' + cell(f.name) + '（' + f.requests.length + ' 个接口）');
        groupRequests(f.requests).forEach(function (g) {
          if (g.name) L.push('  - ' + cell(g.name) + '（' + g.requests.length + '）');
        });
      });
      L.push('');
    }
    if (!list.length) return L.join('\n') + '_工作区里没有已挂载的 .http 文件。_\n';
    L.push('---'); L.push('');
    list.forEach(function (f, i) { L.push(formatFile(f, i + 1)); });
    L.push('---'); L.push('');
    L.push('_共 ' + list.length + ' 个文件、' + total + ' 个接口。本文档由 .http 源码直接生成；响应状态与 schema 不在源码中，故不列出。_');
    L.push('');
    return L.join('\n');
  }

  var api = {
    stamp: stamp,
    fullTime: fullTime,
    docFileName: docFileName,
    cell: cell,
    fence: fence,
    headerRows: headerRows,
    langOf: langOf,
    normalizeFile: normalizeFile,
    normalizeFiles: normalizeFiles,
    countRequests: countRequests,
    groupRequests: groupRequests,
    formatRequest: formatRequest,
    formatFile: formatFile,
    formatDoc: formatDoc
  };
  root.POLARIS_DOC = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
