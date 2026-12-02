/* lan-collab.js — 局域网异步提交的判定层（纯函数，零 IO、零密码学）
 *
 * 这一版把「实时协同」换成了「异步投递 + 所有者审核」，所以整个锁模型消失了：
 *
 *   A（所有者那份 .http）只有所有者能写，别人永远只写自己的副本；
 *   提交 = 把自己的请求段投进所有者的待审队列，不碰 A；
 *   所有者采纳时，插件在 A 末尾追加一段带分隔注释的内容，
 *   A 里已有的行一个字节都不改（appendBlock 的测试钉死了这条）。
 *
 * 没有「两个人同时写一个文件」这条路径，也就不用锁、租约、baseSeq 冲突判定。
 * 剩下要算的只有三件：提交要交什么（剥离文件头）、追加成什么样、消息怎么记。
 *
 * 所有写盘、验签、加解密都在 lan-page.js —— 这里不碰，才能在 Node 里把
 * 「A 结尾没有换行」「CRLF 文件」「提交里带了新变量」这些边界跑到。
 */
(function (root) {
  'use strict';

  /* ---------- 取 .http 解析器 ----------
   * 浏览器里是 window.POLARIS_HTTP；Node 测试里 require 同一个文件。
   * 不自己手写一遍解析：.http 的规则（注释、body 里的 ###、变量）太多，写第二遍必错。 */
  function HTTP() {
    if (root && root.POLARIS_HTTP) return root.POLARIS_HTTP;
    if (typeof require === 'function') {
      try { return require('./http-file.js'); } catch (e) { return null; }
    }
    return null;
  }

  function num(v, d) {
    var n = Number(v);
    return isFinite(n) ? n : d;
  }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  /** 昵称会被拼进 `# ====== X 的提交 ======` 这一行：换行会把分隔注释劈成两行，
   *  控制字符会让文件在编辑器里显示成一坨。所有来源的名字都先过这里。 */
  function cleanName(s, fallback) {
    var t = String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!t) t = String(fallback || '成员');
    return t.slice(0, 60);
  }

  /** 人看的时间：2026-12-01 11:20:33（本地时区，和用户在文件管理器里看到的一致）。 */
  function stamp(ts) {
    var d = new Date(num(ts, Date.now()));
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' +
      pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  /** 文件名用的时间：2026-12-01T11-20-33。冒号在 Windows 上是非法字符，换成短横。 */
  function fileStamp(ts) {
    return stamp(ts).replace(' ', 'T').replace(/:/g, '-');
  }

  /* ---------- 提交物：剥离文件头 ---------- */

  /**
   * 把一份 .http 拆成「文件头变量」和「请求段」。
   *
   * 为什么必须拆：A 和 B 是两份独立的文件，B 那份里也有 `@baseUrl = ...` 和自己的
   * `# @file_id`。整份追加进 A，等于在 A 中间重新定义一遍变量、塞一个别人的 fileId ——
   * A 的变量区会被污染，而 `@file_id` 重复还可能把整个文件判成坏档。
   *
   * 返回的 body 走 serializeCollection 重新序列化，会丢掉手写注释的排版，但提交物本来
   * 就是要给所有者过一眼的，规范化反而是好事。
   *
   * @returns {{vars:Array<{k:string,v:string}>, body:string, requests:number}}
   */
  function splitHead(text, H) {
    var lib = H || HTTP();
    var src = String(text == null ? '' : text);
    if (!lib || !lib.parseHttpFile) {
      /* 没有解析器时的兜底：粗暴截到第一个 ### 之前，只保证不把整份扔进去。 */
      var at = src.search(/^#{3,}/m);
      var body = at < 0 ? src : src.slice(at);
      return { vars: [], body: body, requests: countRequests(body) };
    }
    var doc = {};
    try { doc = lib.parseHttpFile(src, {}) || {}; } catch (e) { doc = {}; }
    var reqs = doc.requests || [];
    var vars = Object.keys(doc.fileVars || {}).map(function (k) {
      return { k: k, v: String(doc.fileVars[k]) };
    });
    var body = '';
    if (reqs.length) {
      try { body = lib.serializeCollection({ requests: reqs }, { notes: false }); }
      catch (e) { body = ''; }
    }
    return { vars: vars, body: body, requests: reqs.length };
  }

  /** 段落数：### 的个数；一个都没有但请求行存在时算 1。 */
  function countRequests(body) {
    var s = String(body == null ? '' : body);
    var n = (s.match(/^#{3,}/gm) || []).length;
    if (n) return n;
    return /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S+/im.test(s) ? 1 : 0;
  }

  /** 提交里带了 A 没有的变量，或值不一样 —— 让所有者决定要不要并入。 */
  function newVars(aText, vars, H) {
    var base = {};
    var head = splitHead(aText, H);
    head.vars.forEach(function (v) { base[v.k] = v.v; });
    return (vars || []).filter(function (v) {
      return v && v.k && !Object.prototype.hasOwnProperty.call(base, v.k);
    });
  }

  /* ---------- 追加：A 里已有的字节一个都不改 ---------- */

  /**
   * 在 A 末尾追加一段投稿。
   *
   * 规则（用户定的）：只在末尾换行 + 一行分隔注释 + 内容。绝不插入中间、绝不重排。
   * 行尾跟随 A —— A 如果是 CRLF（用户在 Windows 上用记事本改过），追加也必须是 CRLF，
   * 否则混行会让某些编辑器把整个文件显示成一坨。
   *
   * @param aText  当前 A 的全文
   * @param block  要追加的请求段
   * @param author 提交者名字
   * @param ts     时间戳（毫秒）
   * @returns 新的 A 全文；block 为空时原样返回 aText
   */
  function appendBlock(aText, block, author, ts) {
    var a = String(aText == null ? '' : aText);
    var b = String(block == null ? '' : block);
    /* 首尾空行去掉：A 自己会补一个空行，B 带几个空行过来不该在 A 里留一截空白。 */
    b = b.replace(/^(?:[ \t]*\r?\n)+/, '').replace(/(?:\r?\n[ \t]*)+$/, '');
    if (!b) return a;

    var eol = /\r\n/.test(a) ? '\r\n' : '\n';
    /* 确保 A 以换行结尾，才能干净地接上一个空行。 */
    if (a && !/\r?\n$/.test(a)) a += eol;

    var nb = b.split(/\r?\n/).join(eol);
    var sep = '# ====== ' + cleanName(author) + ' 的提交  ' + stamp(ts) + ' ======';
    return a + eol + sep + eol + eol + nb + eol;
  }

  /**
   * 采纳前的体检：投稿正文里有些写法在 `.http` 里是**有副作用**的，原样追加进 A 之后
   * 只要所有者点一下 ▶ 或 Run All 就会执行。这里只负责把它们挑出来讲清楚，
   * 拦不拦由所有者决定（他要的东西本来就可能长这样）。
   *
   * @param body     要追加的请求段
   * @param known    已知变量名数组（A 自己的 + 投稿带进来的）
   * @returns {string[]} 人话警告，空数组表示没看出问题
   */
  function scanBody(body, known) {
    var s = String(body == null ? '' : body);
    var out = [];
    var files = [];
    var re = /^\s*<\s+(\S.*)$/gm, m;
    while ((m = re.exec(s)) !== null) files.push(m[1].trim());
    if (files.length) {
      out.push('有 ' + files.length + ' 处「< 路径」：运行时会把本机那个文件的内容当请求体读出去（' +
        files.slice(0, 3).join('、') + (files.length > 3 ? ' …' : '') + '）');
    }
    if (/^\s*@[\w.\-]+\s*=/m.test(s)) {
      out.push('正文里带了 @变量 = 值 的行：追加到文件中间后，它会从这一行往下改变后面所有请求的取值');
    }
    var have = {};
    (known || []).forEach(function (k) { have[String(k)] = 1; });
    var missing = [], seen = {};
    var vr = /\{\{\s*([\w.\-]+)\s*\}\}/g;
    while ((m = vr.exec(s)) !== null) {
      if (have[m[1]] || seen[m[1]]) continue;
      seen[m[1]] = 1;
      missing.push(m[1]);
    }
    if (missing.length) {
      out.push('用到了你没有的变量：' + missing.slice(0, 5).join('、') +
        (missing.length > 5 ? ' …' : '') + '（不并入变量的话，发出去会是字面量 {{' + missing[0] + '}}）');
    }
    if (/#\s*@disabled\b/.test(s)) {
      out.push('有请求标了 # @disabled：它默认不参与 Run All，需要手动打开');
    }
    if (/(?:^|\n)\s*#\s*@(?:file_id|tag)\b/.test(s)) {
      out.push('正文里有 # @file_id / # @tag：这两个是集合级指令，追加后会影响到后面的段落');
    }
    return out;
  }

  /**
   * 把变量插进 A 的头部（第一个 ### 之前、头部最后一个非空行之后）。
   * 只插入行，不改写已有行 —— 和 appendBlock 同一个原则。
   */
  function insertVars(aText, vars) {
    var list = (vars || []).filter(function (v) { return v && v.k; });
    var a = String(aText == null ? '' : aText);
    if (!list.length) return a;

    var eol = /\r\n/.test(a) ? '\r\n' : '\n';
    var lines = a.split(/\r?\n/);
    var at = lines.length;
    var i;
    for (i = 0; i < lines.length; i++) {
      if (/^#{3,}/.test(lines[i].trim())) { at = i; break; }
    }
    var last = -1;
    for (i = at - 1; i >= 0; i--) {
      if (lines[i].trim() !== '') { last = i; break; }
    }
    var ins = list.map(function (v) { return '@' + v.k + ' = ' + v.v; });
    if (last >= 0) return lines.slice(0, last + 1).concat(ins, lines.slice(last + 1)).join(eol);
    return ins.concat(lines).join(eol);
  }

  /* ---------- 分享状态（只剩版本号 + 强制下发标记） ---------- */

  /** { seq, members, updatedAt, forced } —— forced 表示「所有者要求所有人覆盖本地」。 */
  function blankState(seq) {
    return { seq: Math.max(1, Math.floor(num(seq, 1))), members: 1, updatedAt: 0, forced: false };
  }

  function normalizeState(state) {
    if (!state || typeof state !== 'object') return blankState(1);
    return {
      seq: Math.max(1, Math.floor(num(state.seq, 1))),
      members: num(state.members, 1),
      updatedAt: num(state.updatedAt, 0),
      forced: !!state.forced
    };
  }

  /** 采纳一次投稿：bump seq，清掉 forced（这一版已经是最新的了）。 */
  function afterAccept(state, now) {
    var s = normalizeState(state);
    s.seq = s.seq + 1;
    s.updatedAt = num(now, Date.now());
    s.forced = false;
    return s;
  }

  /** 强制下发：bump seq 并打上 forced，成员下次同步时无条件覆盖本地。 */
  function afterForce(state, now) {
    var s = normalizeState(state);
    s.seq = s.seq + 1;
    s.updatedAt = num(now, Date.now());
    s.forced = true;
    return s;
  }

  /** 成员端判断要不要拉：版本变高就要，forced 时连「本地改过没有」都不问。 */
  function needsPull(state, mySeq) {
    var s = normalizeState(state);
    if (s.seq > num(mySeq, 0)) return { pull: true, forced: s.forced, seq: s.seq };
    return { pull: false, forced: false, seq: s.seq };
  }

  function versionName(seq) {
    return String(Math.max(0, Math.floor(num(seq, 0)))).padStart(6, '0');
  }

  function pushVersion(index, entry) {
    var list = Array.isArray(index) ? index.slice() : [];
    var seq = num(entry && entry.seq, 0);
    if (!seq) return list;
    list = list.filter(function (x) { return num(x && x.seq, 0) !== seq; });
    list.push({
      seq: seq,
      author: String((entry && entry.author) || ''),
      authorId: String((entry && entry.authorId) || ''),
      ts: num(entry && entry.ts, Date.now()),
      summary: String((entry && entry.summary) || ''),
      forced: !!(entry && entry.forced)
    });
    list.sort(function (a, b) { return a.seq - b.seq; });
    return list;
  }

  /* ---------- 待审队列（所有者的消息中心） ---------- */

  /**
   * 消息形状：
   *   { id, seq, from:{userId,name}, ts, status:'pending'|'accepted'|'rejected',
   *     requests, lines, vars:[{k,v}], summary, decidedAt, note }
   *
   * status 是终态就不改 —— 已采纳的投稿再点一次采纳会把内容追加两遍。
   */
  function msgNew(o, ts) {
    var m = o || {};
    return {
      id: String(m.id || ''),
      seq: num(m.seq, 0),
      from: { userId: String((m.from && m.from.userId) || ''), name: cleanName(m.from && m.from.name, '') },
      ts: num(m.ts, num(ts, Date.now())),
      status: 'pending',
      requests: num(m.requests, 0),
      lines: num(m.lines, 0),
      vars: Array.isArray(m.vars) ? m.vars.filter(function (v) { return v && v.k; }) : [],
      summary: String(m.summary || ''),
      decidedAt: 0,
      note: ''
    };
  }

  /** 取出投稿并改成终态；已经是终态就原样返回（幂等，防重复采纳）。 */
  function msgDecide(list, id, status, now, note) {
    var arr = Array.isArray(list) ? list.slice() : [];
    var hit = false;
    var out = arr.map(function (m) {
      if (!m || m.id !== id) return m;
      if (m.status !== 'pending') return m;
      hit = true;
      return Object.assign({}, m, {
        status: status === 'accepted' ? 'accepted' : 'rejected',
        decidedAt: num(now, Date.now()),
        note: String(note || '')
      });
    });
    return { list: out, changed: hit };
  }

  function msgPending(list) {
    return (Array.isArray(list) ? list : []).filter(function (m) { return m && m.status === 'pending'; });
  }

  function msgById(list, id) {
    var arr = Array.isArray(list) ? list : [];
    for (var i = 0; i < arr.length; i++) if (arr[i] && arr[i].id === id) return arr[i];
    return null;
  }

  /** 摘要文案：所有者扫一眼就知道这条值不值得点开。 */
  function summaryOf(requests, lines, vars) {
    var bits = [num(requests, 0) + ' 个请求', num(lines, 0) + ' 行'];
    var nv = (vars || []).length;
    if (nv) bits.push(nv + ' 个新变量');
    return bits.join(' · ');
  }

  /* ---------- 文案 ---------- */

  function errText(code, extra) {
    var e = extra || {};
    switch (code) {
      case 'E_READONLY':
        return '你是只读成员，只能拉取，不能提交';
      case 'E_NOT_MEMBER':
        return '你不在成员名单里（可能被移除了）';
      case 'E_NOT_PENDING':
        return '这条投稿已经处理过了';
      case 'E_NO_KEY':
        return '分享者这边没有口令，解不开这条投稿';
      case 'E_REPLAY':
        return '请求重复（可能是网络重试）';
      case 'E_CLOCK':
        return '两台机器的时钟差了 ' + Math.round(num(e.skew, 0) / 1000) + ' 秒，请校准时间';
      case 'E_ENDED':
        return '分享者已经停止分享';
      case 'E_VERSION':
        return '对方的插件版本对不上，请双方都升级到 1.2.3 以上';
      case 'E_BAD_SIG':
        return '签名对不上（可能不是你的成员名单）';
      case 'E_TIMEOUT':
        return '对方没有回应（窗口可能关着）';
      default:
        return code || '操作失败';
    }
  }

  var api = {
    stamp: stamp,
    fileStamp: fileStamp,
    cleanName: cleanName,
    splitHead: splitHead,
    countRequests: countRequests,
    newVars: newVars,
    appendBlock: appendBlock,
    insertVars: insertVars,
    scanBody: scanBody,
    blankState: blankState,
    normalizeState: normalizeState,
    afterAccept: afterAccept,
    afterForce: afterForce,
    needsPull: needsPull,
    versionName: versionName,
    pushVersion: pushVersion,
    msgNew: msgNew,
    msgDecide: msgDecide,
    msgPending: msgPending,
    msgById: msgById,
    summaryOf: summaryOf,
    errText: errText
  };

  root.POLARIS_LAN_COLLAB = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
