/* lan-page.js — 局域网分享的用户界面（身份 / 分享 / 邻居 / 副本）。
 *
 * 这一层只做三件事：画界面、收集输入、按顺序调协议（lan-identity + lan-sign + share/*）。
 * 真正的密码学在 lan-identity.js / lan-sign.js，网络在 http/request，文件在 http/*File。
 *
 * 三条不变式：
 *   1. **口令永远不落盘、不进分享码**。分享码里只有 ip:port + shareId + 昵称 + 指纹，
 *      口令要另外告诉对方（大字号显示 + 复制按钮）。
 *   2. **副本的 pairKey 要缓存**（copies/<shareId>.json）。不缓存就得每次输口令，
 *      而正文是加密的；缓存的代价（本机文件被读）和副本明文已经在盘上这件事等价。
 *   3. **任何一步失败都只报"这一步"的事**：密码错说密码错，连不上说连不上，
 *      绝不合并成"失败"——这类功能最招人烦的就是什么都报连接失败。
 */
(function () {
  'use strict';

  var ID = window.POLARIS_LAN_ID;
  var SG = window.POLARIS_LAN_SIGN;

  var deps = { invoke: null, files: null, onCopies: null };

  /* 和 mock 共用一个端口：这个默认值必须跟 backend/src/share.rs 的 PORT_DEFAULT 一致。
     分享和 mock 谁先起来谁决定端口，另一个复用，实际端口以 start 的返回值为准。 */
  var DEFAULT_PORT = 8787;

  var S = {
    open: false,
    tab: 'near',
    busy: false,
    msg: null,          /* {kind:'ok'|'err'|'info', text} */
    me: null,           /* userinfo 对象 */
    key: null,          /* 解锁后的 CryptoKey（只在内存里） */
    home: '',
    work: '',
    root: '',           /* <work>/_shared/.wpa */
    port: DEFAULT_PORT,
    mockShared: false,  /* 这个端口同时在服务 mock（共用监听） */
    running: false,
    addr: null,         /* {ip, port} 服务实际监听 */
    share: null,        /* 当前分享的元数据（含明文口令，仅内存） */
    near: null,         /* {addr, name, shares[]} 最近一次 ping 的结果 */
    copies: [],
    tabEl: null
  };

  var WORDS = ['maple', 'tiger', 'river', 'amber', 'cloud', 'delta', 'ember', 'frost',
    'glade', 'hazel', 'ivory', 'jade', 'knoll', 'larch', 'moss', 'north',
    'ocean', 'pearl', 'quartz', 'ridge', 'stone', 'umber', 'violet', 'willow'];

  /* ===================== 小工具 ===================== */

  function call(m, p) { return deps.invoke(m, p || {}); }

  function dirname(p) {
    var i = Math.max(String(p).lastIndexOf('/'), String(p).lastIndexOf('\\'));
    return i > 0 ? String(p).slice(0, i) : '';
  }

  function joinPath(a, b) {
    if (!a) return b;
    var sep = a.indexOf('\\') >= 0 ? '\\' : '/';
    return String(a).replace(/[\\/]+$/, '') + sep + String(b).replace(/^[\\/]+/, '');
  }

  async function readText(p) {
    var r = await call('http/readFile', { path: p });
    if (typeof r === 'string') return r;
    return r && r.content != null ? String(r.content) : '';
  }

  async function readJson(p) {
    try { var t = await readText(p); return t ? JSON.parse(t) : null; } catch (e) { return null; }
  }

  async function writeText(p, text) {
    var d = dirname(p);
    if (d) { try { await call('http/ensureDir', { dir: d }); } catch (e) { } }
    await call('http/writeFile', { path: p, content: String(text) });
  }

  async function writeJson(p, v) { await writeText(p, JSON.stringify(v, null, 2) + '\n'); }

  async function exists(p) {
    try { var r = await call('http/statFile', { path: p }); return !!(r && (r.exists !== false)); }
    catch (e) { return false; }
  }

  function newToken() {
    var b = new Uint8Array(32);
    crypto.getRandomValues(b);
    return SG._b64(b);
  }

  function newShareId() {
    var b = new Uint8Array(6);
    crypto.getRandomValues(b);
    return 'shr_' + SG._b64(b).replace(/[+/=]/g, '').slice(0, 10).toLowerCase();
  }

  function newPass() {
    var w = WORDS[Math.floor(Math.random() * WORDS.length)];
    var n = 1000 + Math.floor(Math.random() * 9000);
    return w + '-' + n;
  }

  function shortTime(ms) {
    if (!ms) return '';
    var d = new Date(ms);
    function p(n) { return (n < 10 ? '0' : '') + n; }
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 局域网请求一律走 Rust 的 reqwest：宿主若是 https origin，UI 自己的 fetch 会被
     mixed content 拦；file:// 又会撞 CORS。这里统一封装，顺带把 JSON 解出来。 */
  async function httpJson(method, url, headers, bodyObj, timeoutMs) {
    var params = { method: method, url: url, headers: headers || {}, timeoutMs: timeoutMs || 8000 };
    if (bodyObj !== undefined && bodyObj !== null) params.body = JSON.stringify(bodyObj);
    var r = await call('http/request', params);
    var text = r && r.body != null ? String(r.body) : '';
    var data = null;
    if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
    return { status: (r && r.status) || 0, data: data, text: text, error: r && r.error };
  }

  /* ===================== 样式 ===================== */

  var STYLE_ID = 'lp-style';

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '.lp{position:absolute;inset:0;z-index:45;display:none;flex-direction:column;background:var(--bg,#12141a);color:var(--ink,#d8dae2);font-size:13px}',
      '.lp.on{display:flex}',
      '.lp-head{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line,rgba(127,127,127,.24));background:var(--surface,#161820)}',
      '.lp-title{font-weight:600;font-size:14px}',
      '.lp-title .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--err,#f85149);margin-right:8px;vertical-align:1px}',
      '.lp-title .dot.on{background:var(--ok,#3fb950);box-shadow:0 0 8px var(--ok,#3fb950)}',
      '.lp-sp{flex:1}',
      '.lp-x{width:26px;height:26px;border:0;border-radius:6px;background:none;color:var(--dim,#a8acba);cursor:pointer;font-size:14px}',
      '.lp-x:hover{background:rgba(127,127,127,.18);color:var(--ink,#d8dae2)}',
      '.lp-tabs{display:flex;gap:2px;padding:8px 14px 0;border-bottom:1px solid var(--line,rgba(127,127,127,.18))}',
      '.lp-tab{padding:6px 14px;border:0;background:none;color:var(--dim,#a8acba);cursor:pointer;font-size:12.5px;border-bottom:2px solid transparent}',
      '.lp-tab.on{color:var(--ink,#d8dae2);border-bottom-color:var(--mock,#a371f7)}',
      '.lp-body{flex:1;overflow:auto;padding:14px}',
      '.lp-card{border:1px solid var(--line,rgba(127,127,127,.24));border-radius:8px;padding:12px 14px;margin-bottom:12px;background:var(--surface,#161820)}',
      '.lp-card h4{margin:0 0 8px;font-size:12.5px;font-weight:600;color:var(--dim,#a8acba);letter-spacing:.02em}',
      '.lp-row{display:flex;align-items:center;gap:8px;margin:7px 0;flex-wrap:wrap}',
      '.lp-row label{min-width:64px;color:var(--dim,#a8acba);font-size:12px}',
      '.lp-in{flex:1;min-width:140px;height:28px;padding:0 9px;border:1px solid var(--line,rgba(127,127,127,.32));border-radius:6px;background:var(--bg,#12141a);color:var(--ink,#d8dae2);font-size:12.5px;font-family:inherit}',
      '.lp-in:focus{outline:none;border-color:var(--mock,#a371f7)}',
      '.lp-btn{height:28px;padding:0 12px;border:1px solid var(--line,rgba(127,127,127,.32));border-radius:6px;background:none;color:var(--ink,#d8dae2);cursor:pointer;font-size:12.5px;font-family:inherit}',
      '.lp-btn:hover{border-color:var(--mock,#a371f7)}',
      '.lp-btn.pri{background:var(--mock,#a371f7);border-color:var(--mock,#a371f7);color:#fff}',
      '.lp-btn.danger{color:var(--err,#f85149);border-color:rgba(248,81,73,.4)}',
      '.lp-btn:disabled{opacity:.45;cursor:default}',
      '.lp-code{font-family:var(--mono,ui-monospace,Consolas,monospace);font-size:12px;background:var(--bg,#12141a);border:1px solid var(--line,rgba(127,127,127,.24));border-radius:6px;padding:8px 10px;word-break:break-all;user-select:all}',
      '.lp-pass{font-family:var(--mono,ui-monospace,Consolas,monospace);font-size:17px;letter-spacing:.06em;color:var(--mock,#a371f7);user-select:all}',
      '.lp-msg{padding:8px 12px;border-radius:6px;margin-bottom:12px;font-size:12.5px;line-height:1.5}',
      '.lp-msg.ok{background:rgba(63,185,80,.12);color:var(--ok,#3fb950)}',
      '.lp-msg.err{background:rgba(248,81,73,.12);color:var(--err,#f85149)}',
      '.lp-msg.info{background:rgba(163,113,247,.12);color:var(--mock,#a371f7)}',
      '.lp-empty{color:var(--dim,#a8acba);font-size:12.5px;padding:18px 0;text-align:center}',
      '.lp-note{color:var(--dim,#a8acba);font-size:11.5px;line-height:1.6;margin-top:8px}',
      '.lp-item{display:flex;align-items:center;gap:10px;padding:10px 12px;border:1px solid var(--line,rgba(127,127,127,.2));border-radius:7px;margin-bottom:8px}',
      '.lp-item:hover{border-color:rgba(163,113,247,.5)}',
      '.lp-item .nm{font-weight:600;font-size:12.5px}',
      '.lp-item .sub{color:var(--dim,#a8acba);font-size:11.5px;margin-top:3px}',
      '.lp-grow{flex:1;min-width:0}',
      '.lp-tag{font-size:10.5px;padding:1px 6px;border-radius:4px;border:1px solid var(--line,rgba(127,127,127,.3));color:var(--dim,#a8acba)}',
      '.lp-tag.on{color:var(--ok,#3fb950);border-color:rgba(63,185,80,.45)}'
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ===================== 面板骨架 ===================== */

  function host() { return document.getElementById('root') || document.body; }

  function ensureDom() {
    var box = document.getElementById('lanPage');
    if (box) return box;

    box = document.createElement('div');
    box.id = 'lanPage';
    box.className = 'lp';
    box.innerHTML = [
      '<div class="lp-head">',
      '  <div class="lp-title"><span class="dot" id="lpDot"></span>局域网共享</div>',
      '  <div class="lp-sp"></div>',
      '  <button class="lp-x" id="lpClose" title="收起">✕</button>',
      '</div>',
      '<div class="lp-tabs">',
      '  <button class="lp-tab on" data-tab="near">邻居</button>',
      '  <button class="lp-tab" data-tab="share">我分享的</button>',
      '  <button class="lp-tab" data-tab="copies">我的副本</button>',
      '  <button class="lp-tab" data-tab="me">我的身份</button>',
      '</div>',
      '<div class="lp-body" id="lpBody"></div>'
    ].join('');
    host().appendChild(box);

    box.querySelector('#lpClose').onclick = function () { close(); };
    Array.prototype.forEach.call(box.querySelectorAll('.lp-tab'), function (b) {
      b.onclick = function () { S.tab = b.getAttribute('data-tab'); paint(); };
    });
    return box;
  }

  function paint() {
    var box = ensureDom();
    box.classList.toggle('on', S.open);
    var dot = box.querySelector('#lpDot');
    if (dot) dot.classList.toggle('on', !!(S.running && S.share));
    Array.prototype.forEach.call(box.querySelectorAll('.lp-tab'), function (b) {
      b.classList.toggle('on', b.getAttribute('data-tab') === S.tab);
    });
    var body = box.querySelector('#lpBody');
    var html = '';
    if (S.msg) html += '<div class="lp-msg ' + S.msg.kind + '">' + esc(S.msg.text) + '</div>';
    if (S.tab === 'near') html += nearHtml();
    else if (S.tab === 'share') html += shareHtml();
    else if (S.tab === 'copies') html += copiesHtml();
    else html += meHtml();
    body.innerHTML = html;
    bind(body);
    box.querySelector('.lp-tabs').style.display = S.open ? '' : 'none';
  }

  /* ===================== 邻居（按 IP 连） ===================== */

  function nearHtml() {
    if (!S.me) return '<div class="lp-empty">先建一个本机身份，才能连别人的分享。<br>（「我的身份」标签页）</div>';
    var h = [];
    h.push('<div class="lp-card"><h4>按地址连接</h4>');
    h.push('<div class="lp-row"><label>地址</label>');
    h.push('<input class="lp-in" id="lpAddr" placeholder="192.168.1.23:8787 或粘贴 wpa:// 分享码">');
    h.push('<button class="lp-btn pri" id="lpPing">连接</button></div>');
    h.push('<div style="color:var(--dim);font-size:11.5px;line-height:1.6">同一网段才能连。连不上多半是防火墙拦了入站，或者公司 WiFi 禁止设备互访（AP 隔离）。</div>');
    h.push('</div>');

    if (S.near) {
      h.push('<div class="lp-card"><h4>' + esc(S.near.name || '对方') + ' · ' + esc(S.near.addr) + '</h4>');
      var list = S.near.shares || [];
      if (!list.length) {
        h.push('<div class="lp-empty">对方在线，但没有在分享任何 collection。</div>');
      } else {
        list.forEach(function (s, i) {
          h.push('<div class="lp-item"><div class="lp-grow">');
          h.push('<div class="nm">' + esc(s.collection || s.shareId) + '</div>');
          h.push('<div class="sub">v' + esc(s.seq || 1) + ' · ' +
            (s.readonly ? '只读' : '可协作') + ' · ' + esc(s.members || 1) + ' 人</div>');
          h.push('</div>');
          h.push('<button class="lp-btn pri" data-recv="' + i + '">接收</button>');
          h.push('</div>');
        });
      }
      h.push('</div>');
    }
    return h.join('');
  }

  /* ===================== 我分享的 ===================== */

  function shareHtml() {
    if (!S.me) return '<div class="lp-empty">先建一个本机身份。</div>';
    var h = [];

    if (S.share && S.running) {
      var a = S.addr || {};
      var code = 'wpa://' + (a.ip || '127.0.0.1') + ':' + (a.port || S.port) + '/' +
        S.share.shareId + '?n=' + encodeURIComponent(S.me.name) +
        '&fp=' + S.me.fingerprint.slice(0, 8);
      h.push('<div class="lp-card"><h4>正在分享</h4>');
      h.push('<div class="lp-row"><label>collection</label><b>' + esc(S.share.collection) + '</b></div>');
      h.push('<div class="lp-row"><label>权限</label><span class="lp-tag on">' +
        (S.share.readonly ? '只读' : '可协作') + '</span></div>');
      h.push('<div class="lp-row"><label>口令</label><span class="lp-pass">' + esc(S.share.pass) + '</span>');
      h.push('<button class="lp-btn" id="lpCopyPass">复制</button></div>');
      h.push('<div class="lp-row"><label>地址</label><span class="lp-code">' + esc((a.ip || '') + ':' + (a.port || S.port)) + '</span></div>');
      if (S.mockShared) {
        h.push('<div class="lp-row"><label>端口</label><span class="lp-tag">与 MOCK 共用 ' + (a.port || S.port) + '</span></div>');
      }
      h.push('<div class="lp-row" style="flex-direction:column;align-items:stretch"><label>分享码</label><div class="lp-code">' + esc(code) + '</div>');
      h.push('<div class="lp-row"><button class="lp-btn" id="lpCopyCode">复制分享码</button>');
      h.push('<button class="lp-btn danger" id="lpStop">停止分享</button></div></div>');
      h.push('<div style="color:var(--dim);font-size:11.5px;line-height:1.6;margin-top:8px">口令要另外告诉对方（分享码里故意不带口令）。对方粘分享码 + 输口令才能拿到副本。</div>');
      h.push('</div>');
      return h.join('');
    }

    h.push('<div class="lp-card"><h4>分享一个 collection</h4>');
    var files = (deps.files && deps.files()) || [];
    var httpFiles = files.filter(function (f) { return /\.(http|rest)$/i.test(f.path || f.name || ''); });
    if (!httpFiles.length) {
      h.push('<div class="lp-empty">当前工作区里没有 .http 文件。</div>');
    } else {
      h.push('<div class="lp-row"><label>文件</label><select class="lp-in" id="lpFile">');
      httpFiles.forEach(function (f, i) {
        var p = f.path || f.name || '';
        h.push('<option value="' + i + '">' + esc(p.split(/[\\/]/).pop()) + '</option>');
      });
      h.push('</select></div>');
      h.push('<div class="lp-row"><label>权限</label>');
      h.push('<select class="lp-in" id="lpRole"><option value="edit">可协作（能改、能提交）</option><option value="ro">只读（只能拉取）</option></select></div>');
      h.push('<div class="lp-row"><label>口令</label><input class="lp-in" id="lpPass" value="' + esc(newPass()) + '">');
      h.push('<button class="lp-btn" id="lpRoll">换一个</button></div>');
      h.push('<div class="lp-row"><label>端口</label><input class="lp-in" id="lpPort" value="' + S.port + '" style="max-width:110px">');
      h.push('<button class="lp-btn pri" id="lpStart">开始分享</button></div>');
      h.push('<div class="lp-note">和 MOCK 共用同一个端口（默认 ' + DEFAULT_PORT + '）。关掉 MOCK 不影响分享；' +
        '端口开着也不代表 mock 能用，两边的开关是分开的。</div>');
    }
    h.push('</div>');
    return h.join('');
  }

  /* ===================== 我的副本 ===================== */

  function copiesHtml() {
    if (!S.copies.length) return '<div class="lp-empty">还没有接收过别人的分享。<br>去「邻居」标签页粘一个分享码。</div>';
    var h = [];
    S.copies.forEach(function (c, i) {
      h.push('<div class="lp-item"><div class="lp-grow">');
      h.push('<div class="nm">' + esc(c.title) + '</div>');
      h.push('<div class="sub">来自 ' + esc(c.ownerName) + ' · v' + esc(c.baseSeq) +
        ' · ' + esc(c.addr || '') + (c.savedAt ? ' · ' + shortTime(c.savedAt) : '') + '</div>');
      h.push('<div class="sub" style="font-family:var(--mono);font-size:11px">' + esc(c.path) + '</div>');
      h.push('</div>');
      h.push('<button class="lp-btn" data-open="' + i + '">打开</button>');
      h.push('<button class="lp-btn" data-sync="' + i + '">更新</button>');
      h.push('</div>');
    });
    return h.join('');
  }

  /* ===================== 我的身份 ===================== */

  function meHtml() {
    if (!S.me) {
      return [
        '<div class="lp-card"><h4>还没有本机身份</h4>',
        '<div style="color:var(--dim);font-size:12px;line-height:1.7;margin-bottom:10px">',
        '身份完全离线：一个 userId、一对 RSA 密钥、一句口令。不连任何服务器，只存在你的电脑上。',
        '</div>',
        '<div class="lp-row"><label>昵称</label><input class="lp-in" id="lpName" placeholder="别人在成员列表里看到的名字"></div>',
        '<div class="lp-row"><label>口令</label><input class="lp-in" id="lpNewPass" type="password" placeholder="至少 6 位，用来解锁私钥"></div>',
        '<div class="lp-row"><label>再来一遍</label><input class="lp-in" id="lpNewPass2" type="password"></div>',
        '<div class="lp-row"><button class="lp-btn pri" id="lpCreate">创建身份</button>',
        '<button class="lp-btn" id="lpImport">导入身份文件…</button></div>',
        '</div>'
      ].join('');
    }
    var locked = !S.key;
    var h = [];
    h.push('<div class="lp-card"><h4>我的身份</h4>');
    h.push('<div class="lp-row"><label>昵称</label><b>' + esc(S.me.name) + '</b></div>');
    h.push('<div class="lp-row"><label>userId</label><span class="lp-code">' + esc(S.me.userId) + '</span></div>');
    h.push('<div class="lp-row"><label>公钥指纹</label><span class="lp-code">' + esc(S.me.fingerprint) + '</span>');
    h.push('<span class="lp-tag">尾号 ' + esc(ID.shortFp(S.me.fingerprint)) + '</span></div>');
    h.push('<div class="lp-row"><label>上次地址</label><span>' +
      esc((S.me.lastAddr && S.me.lastAddr.ip) ? S.me.lastAddr.ip + ':' + S.me.lastAddr.port : '还没记录') + '</span></div>');
    h.push('<div class="lp-row"><label>状态</label>' +
      (locked ? '<span class="lp-tag">已锁定</span><button class="lp-btn pri" id="lpUnlock">解锁</button>'
        : '<span class="lp-tag on">已解锁</span>') + '</div>');
    h.push('<div class="lp-row"><button class="lp-btn" id="lpExport">导出身份</button>');
    h.push('<button class="lp-btn" id="lpRename">改昵称</button>');
    h.push('<button class="lp-btn" id="lpChangePass">改口令</button></div>');
    h.push('</div>');
    return h.join('');
  }

  /* ===================== 事件绑定 ===================== */

  function bind(body) {
    function on(id, fn) {
      var e = body.querySelector('#' + id);
      if (e) e.onclick = function () { fn(e); };
    }

    /* --- 邻居 --- */
    on('lpPing', function () { doPing(body.querySelector('#lpAddr').value); });
    Array.prototype.forEach.call(body.querySelectorAll('[data-recv]'), function (b) {
      b.onclick = function () { doReceive(Number(b.getAttribute('data-recv'))); };
    });

    /* --- 分享 --- */
    on('lpRoll', function () { var e = body.querySelector('#lpPass'); if (e) e.value = newPass(); });
    on('lpStart', function () { doStartShare(body); });
    on('lpStop', function () { doStopShare(); });
    on('lpCopyPass', function () { copyText(S.share && S.share.pass); });
    on('lpCopyCode', function () {
      var a = S.addr || {};
      var code = 'wpa://' + (a.ip || '127.0.0.1') + ':' + (a.port || S.port) + '/' +
        S.share.shareId + '?n=' + encodeURIComponent(S.me.name) + '&fp=' + S.me.fingerprint.slice(0, 8);
      copyText(code);
    });

    /* --- 副本 --- */
    Array.prototype.forEach.call(body.querySelectorAll('[data-open]'), function (b) {
      b.onclick = function () { openCopy(Number(b.getAttribute('data-open'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-sync]'), function (b) {
      b.onclick = function () { syncCopy(Number(b.getAttribute('data-sync'))); };
    });

    /* --- 身份 --- */
    on('lpCreate', function () { doCreate(body); });
    on('lpUnlock', function () { doUnlock(); });
    on('lpExport', function () { doExport(); });
    on('lpImport', function () { doImport(); });
    on('lpRename', function () { doRename(); });
    on('lpChangePass', function () { doChangePass(); });
  }

  function copyText(t) {
    if (!t) return;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(t); }
      else {
        var ta = document.createElement('textarea');
        ta.value = t; document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); document.body.removeChild(ta);
      }
      say('ok', '已复制');
    } catch (e) { say('err', '复制失败，请手动选中'); }
  }

  function say(kind, text) {
    S.msg = { kind: kind, text: text };
    paint();
  }

  function clearMsg() { S.msg = null; }

  function busy(on) {
    S.busy = on;
    paint();
  }

  /* ===================== 身份流程 ===================== */

  function identityPath() { return joinPath(S.home, '.wpa-share/identity.json'); }

  async function loadIdentity() {
    var v = await readJson(identityPath());
    if (!v) { S.me = null; return; }
    var check = ID.validate(v);
    if (!check.ok) { S.me = null; return; }
    S.me = v;
  }

  async function doCreate(body) {
    var name = (body.querySelector('#lpName') || {}).value || '';
    var p1 = (body.querySelector('#lpNewPass') || {}).value || '';
    var p2 = (body.querySelector('#lpNewPass2') || {}).value || '';
    if (!String(name).trim()) { say('err', '昵称不能为空'); return; }
    if (p1.length < 6) { say('err', '口令至少 6 位'); return; }
    if (p1 !== p2) { say('err', '两次输入的口令不一样'); return; }
    busy(true);
    try {
      var info = await ID.create({ name: name, pass: p1, host: '' });
      await writeJson(identityPath(), info);
      S.me = info;
      S.key = (await ID.unlock(info, p1)).privateKey;
      say('ok', '身份已创建。指纹尾号 ' + ID.shortFp(info.fingerprint) + '，记一下，别人核对时要用。');
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  async function doUnlock() {
    var pass = window.prompt('输入本机口令解锁身份');
    if (!pass) return;
    busy(true);
    try {
      var r = await ID.unlock(S.me, pass);
      S.key = r.privateKey;
      say('ok', '已解锁');
    } catch (e) {
      say('err', e && /E_BAD_PASS/.test(String(e.message)) ? '口令不对' : errText(e));
    } finally { busy(false); }
  }

  async function doExport() {
    try {
      var text = ID.serialize(S.me);
      copyText(text);
      say('ok', '身份文件内容已复制到剪贴板（已用你的口令加密，换台电脑粘回去 + 输口令即可）');
    } catch (e) { say('err', errText(e)); }
  }

  async function doImport() {
    var text = window.prompt('把导出的身份文件内容粘进来');
    if (!text) return;
    try {
      var info = ID.parse(text);
      S.me = info;
      S.key = null;
      await writeJson(identityPath(), info);
      say('info', '身份已导入，请到「我的身份」里输口令解锁');
    } catch (e) { say('err', '这不像是有效的身份文件：' + errText(e)); }
  }

  async function doRename() {
    var n = window.prompt('新的昵称', S.me.name);
    if (!n) return;
    try {
      S.me = ID.rename(S.me, n);
      await writeJson(identityPath(), S.me);
      say('ok', '昵称已改');
    } catch (e) { say('err', errText(e)); }
  }

  async function doChangePass() {
    var oldP = window.prompt('当前口令');
    if (!oldP) return;
    var newP = window.prompt('新口令（至少 6 位）');
    if (!newP) return;
    try {
      var next = await ID.changePass(S.me, oldP, newP);
      S.me = next;
      await writeJson(identityPath(), next);
      S.key = (await ID.unlock(next, newP)).privateKey;
      say('ok', '口令已改。userId 和公钥都没变，别人那边的名单不用动。');
    } catch (e) {
      say('err', e && /E_BAD_PASS/.test(String(e.message)) ? '当前口令不对' : errText(e));
    }
  }

  /* ===================== 分享流程 ===================== */

  async function doStartShare(body) {
    if (!S.me) { say('err', '先建身份'); return; }
    if (!S.key) { say('err', '身份已锁定，先去「我的身份」输口令解锁'); return; }

    var sel = body.querySelector('#lpFile');
    var files = (deps.files && deps.files()) || [];
    var httpFiles = files.filter(function (f) { return /\.(http|rest)$/i.test(f.path || f.name || ''); });
    var f = httpFiles[Number(sel && sel.value) || 0];
    if (!f) { say('err', '没选中文件'); return; }

    var role = (body.querySelector('#lpRole') || {}).value || 'edit';
    var pass = (body.querySelector('#lpPass') || {}).value || '';
    var port = Number((body.querySelector('#lpPort') || {}).value) || DEFAULT_PORT;
    if (String(pass).length < 6) { say('err', '口令至少 6 位'); return; }

    busy(true);
    clearMsg();
    try {
      var filePath = f.path || '';
      var text = await readText(filePath);
      var name = String(filePath).split(/[\\/]/).pop() || 'shared.http';
      var shareId = newShareId();
      var token = newToken();

      /* 1. 名单（owner 签名） */
      var members = {
        schema: 1,
        shareId: shareId,
        collection: name,
        seq: 1,
        updatedAt: Date.now(),
        policy: { readonly: role === 'ro' ? [S.me.userId] : [], edit: role === 'ro' ? [] : [S.me.userId] },
        members: [{
          userId: S.me.userId, name: S.me.name, role: 'owner',
          fingerprint: S.me.fingerprint, publicJwk: S.me.key.publicJwk
        }]
      };
      members.sig = await SG.signJson(S.key, members);
      await writeJson(joinPath(joinPath(S.root, shareId), 'members.json'), members);

      /* 2. 配对容器：把「名单 + token」封在口令派生的密钥里。
             这一步是公钥被信任的唯一来源（docs §5.2）。 */
      var box = await SG.sealPair(pass, JSON.stringify({ members: members, token: token }));
      await writeJson(joinPath(joinPath(S.root, shareId), 'pair.json'), box);

      /* 3. 服务端元数据 */
      await writeJson(joinPath(joinPath(S.root, shareId), 'share.json'), {
        schema: 1, shareId: shareId, collection: name, token: token,
        ownerName: S.me.name, ownerId: S.me.userId,
        readonly: role === 'ro', stopped: false, createdAt: Date.now()
      });

      /* 4. 第一个版本：正文用内容密钥加密，元数据签名 */
      var pairKey = await SG.pairKey(pass, SG._unb64(box.salt), box.iterations, crypto);
      var ck = await SG.contentKey(pairKey, crypto);
      var enc = await SG.encryptBody(ck, text, crypto);
      var seq = 1;
      var vname = String(seq).padStart(6, '0');
      await writeJson(joinPath(joinPath(S.root, shareId), 'versions/' + vname + '.body.enc'), enc);
      var meta = {
        seq: seq, author: S.me.name, authorId: S.me.userId,
        ts: Date.now(), summary: '初始版本 · ' + name,
        bodySha: (await SG._sha256Hex(new TextEncoder().encode(text), crypto)).slice(0, 16)
      };
      meta.sig = await SG.signJson(S.key, meta);
      await writeJson(joinPath(joinPath(S.root, shareId), 'versions/' + vname + '.meta.json'), meta);
      await writeJson(joinPath(joinPath(S.root, shareId), 'versions/index.json'), [
        { seq: seq, author: S.me.name, ts: meta.ts, summary: meta.summary }
      ]);

      /* 5. 状态 */
      await writeJson(joinPath(joinPath(S.root, shareId), 'state.json'), {
        seq: seq, lock: null, members: 1, updatedAt: Date.now()
      });

      /* 6. 服务清单 */
      var idx = (await readJson(joinPath(S.root, 'index.json'))) || { name: S.me.name, shares: [] };
      idx.name = S.me.name;
      idx.shares = (idx.shares || []).filter(function (x) { return x.shareId !== shareId; });
      idx.shares.push({
        shareId: shareId, collection: name, seq: seq,
        needPass: true, readonly: role === 'ro', members: 1
      });
      await writeJson(joinPath(S.root, 'index.json'), idx);

      /* 7. 起服务 */
      var started = await call('share/start', { host: '0.0.0.0', port: port, root: S.root });
      S.running = true;
      S.addr = { ip: (started && started.ip) || '127.0.0.1', port: (started && started.port) || port };
      S.port = S.addr.port;
      S.mockShared = !!(started && started.shared);
      S.share = { shareId: shareId, collection: name, pass: pass, readonly: role === 'ro', token: token };

      /* 8. 记下本机地址 */
      var t = ID.touchAddr(S.me, S.addr.ip, S.addr.port, '', Date.now());
      S.me = t.info;
      await writeJson(identityPath(), S.me);
      startInboxPolling();

      say('ok', '分享已开始。把口令大字那行告诉对方，或把分享码发给他。' +
        (S.port !== port ? '（' + port + ' 被占用，实际用了 ' + S.port + '）' : '') +
        (S.mockShared ? ' 端口 ' + S.port + ' 与 MOCK 共用。' : ''));
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  async function doStopShare() {
    if (!S.share) return;
    busy(true);
    try {
      await call('share/stop', {});
      /* 标记 stopped：别人再连会拿到 410，而不是默默连不上 */
      var sp = joinPath(joinPath(S.root, S.share.shareId), 'share.json');
      var sj = await readJson(sp);
      if (sj) { sj.stopped = true; await writeJson(sp, sj); }
      var idx = await readJson(joinPath(S.root, 'index.json'));
      if (idx && idx.shares) {
        idx.shares = idx.shares.filter(function (x) { return x.shareId !== S.share.shareId; });
        await writeJson(joinPath(S.root, 'index.json'), idx);
      }
      S.running = false;
      S.share = null;
      S.addr = null;
      stopInboxPolling();
      say('info', '已停止分享。对方手上的副本还在，只是连不上你了。');
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  /* ===================== 邻居 / 接收 ===================== */

  function parseAddr(raw) {
    var s = String(raw || '').trim();
    if (!s) return null;
    if (/^wpa:\/\//i.test(s)) {
      try {
        var u = new URL(s);
        return {
          host: u.hostname,
          port: Number(u.port) || DEFAULT_PORT,
          shareId: decodeURIComponent(String(u.pathname || '').replace(/^\//, '')),
          name: u.searchParams.get('n') || '',
          fp: u.searchParams.get('fp') || ''
        };
      } catch (e) { return null; }
    }
    var m = /^([^\s:]+):(\d{1,5})$/.exec(s);
    if (m) return { host: m[1], port: Number(m[2]), shareId: '', name: '', fp: '' };
    return { host: s, port: DEFAULT_PORT, shareId: '', name: '', fp: '' };
  }

  async function doPing(raw) {
    var a = parseAddr(raw);
    if (!a) { say('err', '地址看不懂，填 192.168.1.23:8787 或粘 wpa:// 码'); return; }
    busy(true);
    clearMsg();
    try {
      var r = await httpJson('GET', 'http://' + a.host + ':' + a.port + '/_wpa/ping');
      if (r.status === 0) { say('err', '连不上 ' + a.host + ':' + a.port + ' —— 可能不在同一网段、防火墙拦了入站，或者对方没在分享'); return; }
      if (r.status !== 200 || !r.data) { say('err', '对方回了 ' + r.status + '，不是分享服务'); return; }
      S.near = {
        addr: a.host + ':' + a.port,
        name: r.data.name || a.name || '对方',
        shares: r.data.shares || []
      };
      if (!S.near.shares.length) say('info', '连上了，但对方现在没有在分享任何 collection');
      paint();
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  async function doReceive(i) {
    if (!S.me) { say('err', '先建身份'); return; }
    var s = (S.near.shares || [])[i];
    if (!s) return;
    var pass = window.prompt('输入对方给你的口令');
    if (!pass) return;
    busy(true);
    clearMsg();
    try {
      var base = 'http://' + S.near.addr;
      var info = await httpJson('GET', base + '/_wpa/pair-info?shareId=' + encodeURIComponent(s.shareId));
      if (info.status !== 200 || !info.data) { say('err', '拿不到配对信息（' + info.status + '）'); return; }

      var plain;
      try {
        plain = await SG.openPair(pass, info.data, crypto);
      } catch (e) {
        say('err', '口令不对');
        return;
      }
      var payload = JSON.parse(plain);
      var members = payload.members;
      var token = payload.token;

      /* 公钥信任：名单里的 owner 公钥就是这个分享者的公钥。
         能解开口令容器 = 这份名单没被掉包（docs §5.2）。 */
      var owner = (members.members || []).filter(function (m) { return m.role === 'owner'; })[0];
      if (!owner) { say('err', '名单里没有 owner，这份分享数据坏了'); return; }
      var okSig = await SG.verifyJson(owner.publicJwk, members, members.sig, crypto);
      if (!okSig) { say('err', '名单签名对不上，可能被改过'); return; }

      /* 拉最新版本 */
      var st = await httpJson('GET', base + '/_wpa/state?shareId=' + encodeURIComponent(s.shareId),
        { 'X-WPA-Token': token });
      if (st.status !== 200 || !st.data) { say('err', '拉状态失败（' + st.status + '）'); return; }
      var seq = Number(st.data.seq) || 1;

      var snap = await httpJson('GET', base + '/_wpa/snapshot?shareId=' +
        encodeURIComponent(s.shareId) + '&seq=' + seq, { 'X-WPA-Token': token });
      if (snap.status !== 200 || !snap.data) { say('err', '拉版本失败（' + snap.status + '）'); return; }

      var pairKey = await SG.pairKey(pass, SG._unb64(info.data.salt), info.data.iterations, crypto);
      var ck = await SG.contentKey(pairKey, crypto);
      var text = await SG.decryptBody(ck, snap.data.body, crypto);

      /* 落副本：<work>/_shared/<分享者>-<文件名> */
      var dir = joinPath(S.work, '_shared');
      var fname = (S.near.name || owner.name || 'peer') + '-' + (members.collection || 'shared.http');
      fname = fname.replace(/[\\/:*?"<>|]/g, '_');
      var path = joinPath(dir, fname);
      await writeText(path, text);

      /* 记副本元数据：pairKey 要缓存，否则每次同步都得再输口令 */
      var copy = {
        shareId: s.shareId,
        title: members.collection || fname,
        ownerName: owner.name || S.near.name,
        ownerId: owner.userId,
        addr: S.near.addr,
        baseSeq: seq,
        token: token,
        pairKey: SG._b64(pairKey),
        salt: info.data.salt,
        iterations: info.data.iterations,
        path: path,
        role: s.readonly ? 'readonly' : 'edit',
        savedAt: Date.now()
      };
      var reg = (await readJson(joinPath(S.root, 'copies.json'))) || { copies: [] };
      reg.copies = (reg.copies || []).filter(function (c) { return c.shareId !== s.shareId; });
      reg.copies.push(copy);
      await writeJson(joinPath(S.root, 'copies.json'), reg);
      S.copies = reg.copies;

      /* 记地址簿 */
      S.me = ID.upsertPeer(S.me, {
        userId: owner.userId, name: owner.name, fingerprint: owner.fingerprint,
        ip: (S.near.addr || '').split(':')[0],
        port: Number((S.near.addr || '').split(':')[1]) || DEFAULT_PORT,
        addrVer: 1, verified: true
      }, Date.now()).info;
      await writeJson(identityPath(), S.me);

      /* 挂进侧栏「共享」分组 */
      await registerToSidebar(path);

      S.tab = 'copies';
      say('ok', '已接收「' + copy.title + '」→ ' + path + '（v' + seq + '）');
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  async function registerToSidebar(absPath) {
    try {
      var MAP = window.POLARIS_MAP, DOCS = window.POLARIS_DOCS;
      if (!MAP || !DOCS) return;
      var dir = DOCS.dir();
      var m = MAP.normalize(DOCS.map());
      var f = MAP.addFolder(m, '共享');
      if (f.ok) m = f.map;
      var r = MAP.register(m, dir, absPath);
      m = r.map;
      if (r.added) {
        var mv = MAP.moveTo(m, r.entry, '共享');
        if (mv.ok) m = mv.map;
      }
      await MAP.save({
        write: function (p, t) { return call('http/writeFile', { path: p, content: t }); }
      }, dir, m);
      await DOCS.refresh();
    } catch (e) { /* 挂载失败不影响副本本身，用户还能在文件管理器里找到 */ }
  }

  async function openCopy(i) {
    var c = S.copies[i];
    if (!c) return;
    try {
      if (window.POLARIS_API && window.POLARIS_API.openPath) { window.POLARIS_API.openPath(c.path); return; }
    } catch (e) { }
    copyText(c.path);
    say('info', '路径已复制，在「▤ 打开 .http」里选中它：' + c.path);
  }

  async function syncCopy(i) {
    var c = S.copies[i];
    if (!c) return;
    busy(true);
    try {
      var base = 'http://' + c.addr;
      var st = await httpJson('GET', base + '/_wpa/state?shareId=' + encodeURIComponent(c.shareId),
        { 'X-WPA-Token': c.token });
      if (st.status === 410) { say('err', '对方已经停止分享'); return; }
      if (st.status !== 200 || !st.data) { say('err', '连不上对方（' + st.status + '）'); return; }
      var seq = Number(st.data.seq) || 1;
      if (seq <= Number(c.baseSeq)) { say('info', '已经是最新的（v' + c.baseSeq + '）'); return; }

      var snap = await httpJson('GET', base + '/_wpa/snapshot?shareId=' +
        encodeURIComponent(c.shareId) + '&seq=' + seq, { 'X-WPA-Token': c.token });
      if (snap.status !== 200 || !snap.data) { say('err', '拉版本失败（' + snap.status + '）'); return; }

      var ck = await SG.contentKey(SG._unb64(c.pairKey), crypto);
      var text = await SG.decryptBody(ck, snap.data.body, crypto);

      /* 本地没改过才覆盖；改过就留着让用户自己决定（docs §10.3） */
      var local = '';
      try { local = await readText(c.path); } catch (e) { }
      if (local && local !== text) {
        var keep = window.confirm('本地这份和服务器不一样。\n\n确定 = 覆盖本地（丢掉你的改动）\n取消 = 保留本地（先不动）');
        if (!keep) { say('info', '已保留本地版本，没有覆盖'); return; }
      }
      await writeText(c.path, text);
      c.baseSeq = seq;
      c.savedAt = Date.now();
      var reg = await readJson(joinPath(S.root, 'copies.json'));
      if (reg) {
        reg.copies = (reg.copies || []).map(function (x) { return x.shareId === c.shareId ? c : x; });
        await writeJson(joinPath(S.root, 'copies.json'), reg);
      }
      say('ok', '已更新到 v' + seq);
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  /* ===================== inbox 轮询（收别人的提交） ===================== */

  var inboxTimer = null;

  function startInboxPolling() {
    if (inboxTimer) return;
    inboxTimer = setInterval(function () { drainInbox(); }, 900);
  }

  function stopInboxPolling() {
    if (inboxTimer) { clearInterval(inboxTimer); inboxTimer = null; }
  }

  /* P1 只把写请求记下来并回 501：这一版还没有版本/锁，收到提交要明确告诉对方
     「我这边还不能接收改动」，而不是假装收下再悄悄丢掉。 */
  async function drainInbox() {
    if (!S.running || !S.key) return;
    try {
      var r = await call('share/inbox', {});
      var items = (r && r.items) || [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        await call('share/resolve', {
          id: it.id,
          shareId: it.shareId,
          result: { status: 501, code: 'E_NOT_IMPLEMENTED', message: '这一版还不接收改动，等下一版的版本与锁' }
        });
      }
    } catch (e) { /* sidecar 没起或方法不存在：下一轮再说 */ }
  }

  /* ===================== 启动 ===================== */

  async function boot() {
    var d = null;
    try { d = await call('http/defaultDirs', {}); } catch (e) { }
    S.home = (d && (d.homeDir || d.workDir)) || '';
    S.work = (d && (d.workDir || d.homeDir)) || S.home;
    S.root = joinPath(S.work, '_shared/.wpa');

    await loadIdentity();
    var reg = await readJson(joinPath(S.root, 'copies.json'));
    S.copies = (reg && reg.copies) || [];

    /* 上次分享过的：把服务拉起来（登录后常驻，见 docs §6.3） */
    if (S.me) {
      var idx = await readJson(joinPath(S.root, 'index.json'));
      var live = idx && idx.shares && idx.shares.length;
      if (live) {
        try {
          var st = await call('share/start', { host: '0.0.0.0', port: S.port, root: S.root });
          S.running = !!(st && st.running);
          S.mockShared = !!(st && st.shared);
          S.addr = { ip: (st && st.ip) || '127.0.0.1', port: (st && st.port) || S.port };
          S.port = S.addr.port;
          if (S.running) startInboxPolling();
        } catch (e) { /* 端口被占：等用户手动开分享 */ }
      }
    }
  }

  function errText(e) {
    var m = String((e && e.message) || e || '');
    return m.replace(/^Error:\s*/, '') || '未知错误';
  }

  /* ===================== 对外 ===================== */

  function init(d) {
    deps.invoke = (d && d.invoke) || null;
    deps.files = (d && d.files) || function () { return []; };
    deps.onCopies = (d && d.onCopies) || null;
    injectStyle();
    ensureDom();
    boot().catch(function () { });
  }

  function open(tab) {
    injectStyle();
    ensureDom();
    S.open = true;
    if (tab) S.tab = tab;
    paint();
  }

  function close() {
    S.open = false;
    paint();
  }

  function toggle(tab) {
    if (S.open) { close(); return false; }
    open(tab);
    return true;
  }

  window.POLARIS_LANPAGE = {
    init: init,
    open: open,
    close: close,
    toggle: toggle,
    isOpen: function () { return S.open; },
    state: function () { return S; },
    refresh: function () { paint(); }
  };
})();
