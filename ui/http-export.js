/* http-export.js — 把最近 N 次调用的完整请求 + 响应导成一份纯文本。
 *
 * 数据源不是 _history/*.jsonl（那里只有摘要 + resultPath 指针），而是
 * http/listResults 列出的 _results/*.json：每次发送后由 http/saveResult 落盘，
 * entry = { id, savedAt, request:{name,method,url,headers,body,...},
 *                      response:{status,statusText,headers,text,size,timeMs,...} }。
 * 所以这里只做「格式化」：不读宿主、不碰 DOM、不决定存到哪，可以直接 require 做单测。
 *
 * UI（app.js）负责：listResults 取最近 10 条 → 多选 → getResult 逐条取完整 entry
 * → pickFile(mode:save) 选地址 → writeFile 写盘。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;
  var DEFAULT_LIMIT = 10;
  var RULE = '========================================================================';

  function num(v) { var n = Number(v); return isFinite(n) ? n : 0; }
  function str(v) { return v == null ? '' : String(v); }
  function pad(n, w) { var s = String(n); while (s.length < (w || 2)) s = '0' + s; return s; }

  /* 文件名时间戳：本地时间 YYYYMMDD_HHMMSS，不含路径分隔符与空格 */
  function stamp(at) {
    var d = new Date(num(at) || Date.now());
    return String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate()) + '_' +
           pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  }
  function exportFileName(at) { return 'history_' + stamp(at) + '.txt'; }

  /* 面板里给人看的时间：YYYY-MM-DD HH:MM:SS（本地） */
  function fullTime(at) {
    var d = new Date(num(at) || Date.now());
    return String(d.getFullYear()) + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
           pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function shortTime(at) {
    var d = new Date(num(at) || 0);
    if (!num(at)) return '--';
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  /* listResults 已经按时间倒序，这里再排一次：换宿主/换实现也不会把「最近」弄反。
   * 同一毫秒的两条按 path 倒序，与后端 listResults 的排序口径一致。 */
  function pickRecent(items, limit) {
    var arr = (Array.isArray(items) ? items : []).slice().filter(function (x) { return x && typeof x === 'object'; });
    arr.sort(function (a, b) {
      var d = num(b.savedAt) - num(a.savedAt);
      if (d) return d;
      return str(b.path).localeCompare(str(a.path));
    });
    var n = limit == null ? DEFAULT_LIMIT : num(limit);
    return n > 0 ? arr.slice(0, n) : arr;
  }

  /* http/getResult 的返回有两种形态：
   *   真 sidecar  { path, entry:{...} }
   *   dev-server  裸 entry（无 path 包裹）
   * 统一成 { entry, item }，item 用来补时间/结果文件路径（entry 自己有就用 entry 的）。 */
  function normalizeEntry(x, item) {
    if (!x || typeof x !== 'object') return null;
    var wrapped = x.entry && typeof x.entry === 'object';
    var entry = wrapped ? x.entry : x;
    var meta = item || (wrapped ? { path: x.path } : {});
    if (!entry || typeof entry !== 'object') return null;
    if (!entry.request && !entry.response) return null;   /* 不是一条调用快照 */
    return { entry: entry, item: meta };
  }

  /* 请求/响应头：对象、[[k,v],...]、字符串都收，逐行输出，不丢字段 */
  function headerLines(h) {
    var out = [];
    if (!h) return out;
    if (Array.isArray(h)) {
      h.forEach(function (kv) {
        if (kv && kv.length >= 2 && kv[1] != null && kv[1] !== '') out.push(str(kv[0]) + ': ' + str(kv[1]));
      });
      return out;
    }
    if (typeof h === 'object') {
      Object.keys(h).forEach(function (k) {
        if (h[k] != null && h[k] !== '') out.push(k + ': ' + str(h[k]));
      });
      return out;
    }
    return [str(h)];
  }

  function bodyLines(v) { return str(v).replace(/\r\n/g, '\n').split('\n'); }

  /* 一条调用的文本块。所有字段都写出来，缺的写「—」，不猜、不省略。 */
  function formatOne(x, i, total) {
    var o = normalizeEntry(x, x && x.item) || x;
    var e = o.entry || {}, meta = o.item || {};
    var req = e.request || {}, res = e.response || {};
    var at = num(e.savedAt) || num(meta.savedAt) || num(e.at);
    var L = [];
    L.push(RULE);
    L.push('[' + (i + 1) + '/' + total + '] ' + fullTime(at));
    L.push('接口名称: ' + (str(req.name) || '—'));
    L.push('来源文件: ' + (str(req.sourceFile) || '—'));
    L.push('接口 ID : ' + (str(req.interfaceId) || '—'));
    L.push('结果文件: ' + (str(meta.path || e.path) || '—'));
    L.push('');
    L.push('--- REQUEST ---');
    L.push(str(req.method || 'GET').toUpperCase() + ' ' + (str(req.url) || '—'));
    if (req.bodyType) L.push('Body-Type: ' + str(req.bodyType));
    headerLines(req.headers).forEach(function (l) { L.push(l); });
    L.push('');
    bodyLines(req.body).forEach(function (l) { L.push(l); });
    L.push('');
    L.push('--- RESPONSE ---');
    var st = num(res.status);
    L.push('HTTP ' + (st || '—') + (res.statusText ? ' ' + str(res.statusText) : '') +
           '  |  ok=' + (res.ok === undefined ? '—' : (!!res.ok)) +
           '  |  timeMs=' + (res.timeMs == null ? '—' : num(res.timeMs)) +
           '  |  size=' + (res.size == null ? '—' : num(res.size)) +
           '  |  contentType=' + (str(res.contentType) || '—'));
    if (res.url) L.push('Final-URL: ' + str(res.url));
    headerLines(res.headers).forEach(function (l) { L.push(l); });
    L.push('');
    var b = str(res.text);
    if (res.isBase64) {
      L.push('[响应体为二进制，以下内容是 base64 文本；原始字节数 ' + (res.size == null ? '—' : num(res.size)) + ']');
      L.push(b || '(空)');
    } else {
      (b ? bodyLines(b) : ['(空)']).forEach(function (l) { L.push(l); });
    }
    L.push('');
    return L.join('\n');
  }

  /* entries: normalizeEntry 的结果，或裸 entry / getResult 返回值。
   * 返回完整 txt（UTF-8 文本，末尾一个换行）。 */
  function formatHistoryTxt(entries, o) {
    o = o || {};
    var list = (Array.isArray(entries) ? entries : [])
      .map(function (x) { return normalizeEntry(x, x && x.item); })
      .filter(Boolean);
    var at = num(o.at) || Date.now();
    var head = [
      'warren-polaris-api 调用历史导出',
      '导出时间: ' + fullTime(at),
      '记录条数: ' + list.length,
      ''
    ].join('\n');
    if (!list.length) return head + '(没有可导出的记录)\n';
    return head + list.map(function (x, i) { return formatOne(x, i, list.length); }).join('\n') +
           RULE + '\n(共 ' + list.length + ' 条，结束)\n';
  }

  var api = {
    DEFAULT_LIMIT: DEFAULT_LIMIT,
    stamp: stamp,
    exportFileName: exportFileName,
    fullTime: fullTime,
    shortTime: shortTime,
    pickRecent: pickRecent,
    normalizeEntry: normalizeEntry,
    headerLines: headerLines,
    formatOne: formatOne,
    formatHistoryTxt: formatHistoryTxt
  };
  root.POLARIS_EXPORT = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
