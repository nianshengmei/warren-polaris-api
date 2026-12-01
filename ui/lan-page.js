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
  /* 投稿的文本手术（剥离文件头、追加、消息终态）全在这个纯函数模块里。
     这里只负责读写盘和验签，不做「追加成什么样」的判断。 */
  var CO = window.POLARIS_LAN_COLLAB;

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
    versions: [],       /* 当前分享的版本列表（index.json 的镜像） */
    vlist: null,        /* 打开中的版本历史：{shareId,title,list} */
    messages: [],       /* 消息中心：别人的投稿与处理结果 */
    preview: null,      /* 打开中的投稿预览：{id,msg,text,vars,picked} */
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

  /** 和 httpJson 一样，但 body 按原样发。
   *  写请求必须走这个：签名覆盖的是 body 的 sha256，JSON.stringify 两次就会对不上。 */
  async function httpSend(method, url, headers, bodyText, timeoutMs) {
    var params = { method: method, url: url, headers: headers || {}, timeoutMs: timeoutMs || 8000 };
    if (bodyText !== undefined && bodyText !== null) params.body = bodyText;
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
      '.lp-tag.on{color:var(--ok,#3fb950);border-color:rgba(63,185,80,.45)}',
      /* 标签页上的待审计数：不切过去也知道有人投了东西 */
      '.lp-badge{display:none;margin-left:4px;min-width:15px;height:15px;line-height:15px;padding:0 4px;border-radius:8px;' +
        'background:var(--m-post,#e0a03a);color:#1b1d23;font-size:10px;font-weight:600;text-align:center;vertical-align:1px}',
      '.lp-badge.on{display:inline-block}',
      /* 投稿预览的正文框：等宽、能滚、高度够一眼扫完 */
      '.lp-ta{width:100%;min-height:220px;max-height:46vh;resize:vertical;box-sizing:border-box;padding:8px 10px;' +
        'border:1px solid var(--line,rgba(127,127,127,.3));border-radius:6px;background:var(--bg,#1b1d23);' +
        'color:var(--ink,#d8dae2);font-family:var(--mono,ui-monospace,Consolas,monospace);font-size:12px;line-height:1.6}',
      '.lp-var{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.9;cursor:pointer}',
      '.lp-var input{width:auto;height:auto;margin:0}',
      '.lp-var code{font-family:var(--mono,ui-monospace,Consolas,monospace);color:var(--m-get,#5aa9e6)}',
      /* 副本卡片：标题一行、按钮一行，按钮多了也不会把标题挤成一行省略号 */
      '.lp-item.col{flex-direction:column;align-items:stretch;gap:8px}',
      '.lp-item.mine{border-color:rgba(63,185,80,.45);background:rgba(63,185,80,.05)}',
      '.lp-item .mono{font-family:var(--mono,ui-monospace,Consolas,monospace);font-size:11px}',
      '.lp-acts{display:flex;gap:6px;flex-wrap:wrap}',
      '.lp-ver{font-size:11.5px;line-height:1.9;color:var(--ink,#d8dae2);border-bottom:1px solid var(--line,rgba(127,127,127,.14));padding:2px 0}',
      '.lp-ver:last-child{border-bottom:0}',
      '.lp-ver b{color:var(--mock,#a371f7);font-family:var(--mono,ui-monospace,Consolas,monospace);margin-right:4px}',
      '.lp-ver.dim{color:var(--dim,#a8acba)}',
      '.lp-ver .lp-btn{margin-left:6px;vertical-align:1px}'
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
      '  <button class="lp-tab" data-tab="msgs">消息<span class="lp-badge" id="lpMsgBadge"></span></button>',
      '  <button class="lp-tab" data-tab="copies">我的副本</button>',
      '  <button class="lp-tab" data-tab="me">我的身份</button>',
      '</div>',
      '<div class="lp-body" id="lpBody"></div>'
    ].join('');
    host().appendChild(box);

    box.querySelector('#lpClose').onclick = function () { close(); };
    Array.prototype.forEach.call(box.querySelectorAll('.lp-tab'), function (b) {
      b.onclick = function () {
        var t = b.getAttribute('data-tab');
        /* 版本历史 / 投稿预览都是「某个条目的视图」，换标签就收起来，免得下次进来串到别的条目上。 */
        if (t !== 'copies') S.vlist = null;
        if (t !== 'msgs') S.preview = null;
        S.tab = t;
        paint();
      };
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
    else if (S.tab === 'msgs') html += msgsHtml();
    else if (S.tab === 'copies') html += copiesHtml();
    else html += meHtml();
    body.innerHTML = html;

    /* 待审计数挂在标签上：不在「消息」页也能看见有人投了东西过来。 */
    var badge = box.querySelector('#lpMsgBadge');
    if (badge) {
      var n = CO.msgPending(S.messages).length;
      badge.textContent = n ? String(n) : '';
      badge.classList.toggle('on', n > 0);
    }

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

      /* 这一版没有锁：A 只有你能写，别人写自己的副本。你改你的、他投他的，互不干扰。 */
      var pend = CO.msgPending(S.messages);
      h.push('<div class="lp-row" style="border-top:1px solid var(--line);padding-top:10px;margin-top:4px">');
      h.push('<label>待审投稿</label>');
      if (pend.length) {
        h.push('<span class="lp-tag on">' + pend.length + ' 条待处理</span>');
        h.push('<button class="lp-btn pri" id="lpGoMsgs">去消息中心</button>');
      } else {
        h.push('<span class="lp-tag">还没有人投稿</span>');
      }
      h.push('</div>');
      h.push('<div class="lp-row" style="margin-top:2px">');
      h.push('<button class="lp-btn" id="lpForce">强制下发当前内容</button>');
      h.push('</div>');
      h.push('<div style="color:var(--dim);font-size:11.5px;line-height:1.6;margin-top:6px">' +
        '你直接改这个文件就行，不会跟别人打架：他们的改动只有你点「采纳」才会进到文件末尾。' +
        '「强制下发」会用当前文件覆盖所有人的副本，覆盖前各自留一份备份。</div>');

      if (S.versions.length) {
        h.push('<div class="lp-row" style="flex-direction:column;align-items:stretch;border-top:1px solid var(--line);padding-top:10px;margin-top:6px">');
        h.push('<label>版本历史（' + S.versions.length + '）</label>');
        var tail = S.versions.slice(-6).reverse();
        tail.forEach(function (v) {
          h.push('<div class="lp-ver"><b>v' + esc(v.seq) + '</b> ' + esc(v.author || '') +
            ' · ' + esc(shortTime(v.ts)) + ' · ' + esc(v.summary || '') + '</div>');
        });
        if (S.versions.length > tail.length) h.push('<div class="lp-ver dim">… 还有 ' + (S.versions.length - tail.length) + ' 个更早的版本</div>');
        h.push('</div>');
      }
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
      var ro = c.role === 'readonly';
      h.push('<div class="lp-item col">');
      h.push('<div class="lp-row" style="margin:0"><div class="lp-grow">');
      h.push('<div class="nm">' + esc(c.title) +
        (ro ? ' <span class="lp-tag">只读</span>' : ' <span class="lp-tag on">可提交</span>') + '</div>');
      h.push('<div class="sub">来自 ' + esc(c.ownerName) + ' · v' + esc(c.baseSeq) +
        ' · ' + esc(c.addr || '') + (c.savedAt ? ' · ' + esc(shortTime(c.savedAt)) : '') + '</div>');
      h.push('<div class="sub mono">' + esc(c.dir || c.path) + '</div>');
      h.push('</div></div>');

      /* 不用先「申请修改」：你改的是自己文件夹里那份，怎么改都不会影响任何人。
         只有点「提交改动」，甲才会在消息中心看到，他也得点了采纳才会进他的文件。 */
      h.push('<div class="lp-acts">');
      h.push('<button class="lp-btn" data-open="' + i + '">打开</button>');
      if (c.joined === false) {
        /* 接收时身份锁着 / 对方窗口没开，名单没进成。缺这一步就永远提交不了。 */
        h.push('<button class="lp-btn pri" data-join="' + i + '">加入协作</button>');
      } else {
        h.push('<button class="lp-btn' + (ro ? '' : ' pri') + '" data-submit="' + i + '"' +
          (ro ? ' disabled title="对方把这个分享设成了只读，你只能拉取"' : '') + '>提交改动</button>');
      }
      h.push('<button class="lp-btn" data-sync="' + i + '">拉取最新</button>');
      h.push('<button class="lp-btn" data-vers="' + i + '">版本历史</button>');
      h.push('</div>');

      h.push('<div class="lp-note">改完点「提交改动」——内容投到甲的待审队列，他采纳后你「拉取最新」才能看到。' +
        '他没采纳之前，你的改动只在你自己的文件里。</div>');
      h.push('</div>');
    });

    /* 版本历史：只在点开时出现，不占常驻空间 */
    if (S.vlist) {
      h.push('<div class="lp-card"><h4>' + esc(S.vlist.title) + ' · 版本历史</h4>');
      if (!S.vlist.list.length) {
        h.push('<div class="lp-empty">还没有任何版本。</div>');
      } else {
        S.vlist.list.slice().reverse().forEach(function (v) {
          h.push('<div class="lp-ver"><b>v' + esc(v.seq) + '</b> ' + esc(v.author || '未知') +
            ' · ' + esc(shortTime(v.ts)) + ' · ' + esc(v.summary || '') +
            ' <button class="lp-btn" style="height:22px;padding:0 8px;font-size:11px" data-restore="' +
            esc(v.seq) + '">取回</button></div>');
        });
      }
      h.push('<div class="lp-note">「取回」只把这个版本写回你本地的文件，不会覆盖别人 —— ' +
        '要让大家都看到，取回后再点「提交」。</div>');
      h.push('<div class="lp-row"><button class="lp-btn" data-versclose="1">收起</button></div>');
      h.push('</div>');
    }
    return h.join('');
  }

  /* ===================== 消息中心（所有者的待审队列） ===================== */

  function msgsHtml() {
    if (!S.share) {
      return '<div class="lp-empty">消息中心属于「正在分享」的那个 collection。<br>先去「我分享的」开一个分享。</div>';
    }
    if (S.preview) return previewHtml();

    var items = (S.messages || []).slice().reverse();
    if (!items.length) {
      return '<div class="lp-empty">还没有人投稿。<br>把分享码和口令给别人，他们改完点「提交改动」，就会出现在这里。</div>';
    }

    var pend = CO.msgPending(items);
    var h = [];
    h.push('<div class="lp-card"><h4>消息中心</h4>');
    h.push('<div class="lp-row"><label>待处理</label><b style="color:var(--m-post,#e0a03a)">' +
      pend.length + ' 条</b><span class="lp-tag">共 ' + items.length + ' 条记录</span></div>');
    h.push('<div class="lp-note">别人的投稿不会自动进你的文件。每一条都要你看过、点「采纳」，才追加到文件末尾。' +
      '拒绝也留档，但对方不会收到通知。</div>');
    h.push('</div>');

    items.forEach(function (m) {
      var isP = m.status === 'pending';
      var label = isP ? '待审' : (m.status === 'accepted' ? '已采纳' : '已拒绝');
      h.push('<div class="lp-item col">');
      h.push('<div class="lp-row" style="margin:0"><div class="lp-grow">');
      h.push('<div class="nm">' + esc(m.from.name || '成员') +
        ' <span class="lp-tag' + (isP ? ' on' : '') + '">' + label + '</span></div>');
      h.push('<div class="sub">' + esc(CO.stamp(m.ts)) + ' · ' + esc(m.summary || '') + '</div>');
      if (m.status === 'rejected' && m.note) h.push('<div class="sub">理由：' + esc(m.note) + '</div>');
      if (!isP && m.decidedAt) h.push('<div class="sub">处理于 ' + esc(CO.stamp(m.decidedAt)) + '</div>');
      h.push('</div>');
      h.push('<button class="lp-btn' + (isP ? ' pri' : '') + '" data-look="' + esc(m.id) + '">' +
        (isP ? '预览' : '查看') + '</button>');
      h.push('</div></div>');
    });
    return h.join('');
  }

  /** 投稿预览：所有者在这里过一遍、改一改，再决定要不要落盘。 */
  function previewHtml() {
    var p = S.preview;
    if (!p) return '';
    var isP = p.msg.status === 'pending';
    var h = [];
    h.push('<div class="lp-card"><h4>' + (isP ? '预览' : '记录') + ' · ' +
      esc(p.msg.from.name || '成员') + '</h4>');
    h.push('<div class="lp-row"><label>时间</label><span>' + esc(CO.stamp(p.msg.ts)) + '</span></div>');
    h.push('<div class="lp-row"><label>内容</label><span>' + esc(p.msg.summary || '') + '</span></div>');

    if (!isP) {
      h.push('<div class="lp-note">这条已经处理过，正文不再保留。' +
        (p.msg.status === 'accepted' ? '内容已经追加进文件末尾。' : '它没有进你的文件。') + '</div>');
      h.push('<div class="lp-acts"><button class="lp-btn" data-prevclose="1">返回</button></div>');
      h.push('</div>');
      return h.join('');
    }

    if (p.vars && p.vars.length) {
      h.push('<div class="lp-row" style="flex-direction:column;align-items:stretch"><label>投稿里带的新变量</label>');
      p.vars.forEach(function (v, i) {
        h.push('<label class="lp-var"><input type="checkbox" data-var="' + i + '"' +
          (p.picked.indexOf(v.k) >= 0 ? ' checked' : '') + '><code>@' + esc(v.k) + '</code> = ' +
          esc(v.v) + '</label>');
      });
      h.push('<div class="lp-note" style="margin-top:2px">默认不勾 —— 采纳只往文件末尾追加，不动你已有的任何一行。' +
        '勾上会往你文件头部插一行变量定义（这是唯一会碰到头部的地方），' +
        '不勾的话正文里的 <code>{{' + esc(p.vars[0].k) + '}}</code> 这类引用要你自己改成实际地址。</div>');
      h.push('</div>');
    }

    h.push('<div class="lp-row" style="flex-direction:column;align-items:stretch">');
    h.push('<label>要追加到文件末尾的内容（可以直接改）</label>');
    h.push('<textarea class="lp-ta" id="lpPrevText" spellcheck="false">' + esc(p.text) + '</textarea>');
    h.push('</div>');
    h.push('<div class="lp-note">采纳 = 在你文件末尾换行、加一行 <code># ====== ' +
      esc(p.msg.from.name || '成员') + ' 的提交  时间 ======</code>，再把上面这段原样贴上去。' +
      '文件里已有的内容一个字节都不动，你随时可以自己删掉这段。</div>');
    h.push('<div class="lp-acts">');
    h.push('<button class="lp-btn pri" data-acc="' + esc(p.msg.id) + '">采纳并写入文件</button>');
    h.push('<button class="lp-btn danger" data-rej="' + esc(p.msg.id) + '">拒绝</button>');
    h.push('<button class="lp-btn" data-prevclose="1">返回</button>');
    h.push('</div></div>');
    return h.join('');
  }

  async function loadMessages(sid) {
    var box = await readJson(spath(sid, 'messages.json'));
    return (box && box.items) || [];
  }

  async function doPreview(id) {
    var m = CO.msgById(S.messages, id);
    if (!m) { say('err', '这条消息不见了'); return; }
    busy(true);
    try {
      if (m.status !== 'pending') {
        S.preview = { id: id, msg: m, text: '', vars: [], picked: [] };
        paint();
        return;
      }
      var ck = await contentKeyOf(S.share.shareId);
      if (!ck) { say('err', '口令不在内存里，解不开这条投稿'); return; }
      var enc = await readJson(spath(S.share.shareId, 'pending/' + id + '.body.enc'));
      if (!enc) { say('err', '投稿正文不见了（可能被清理过）'); return; }
      var text = await SG.decryptBody(ck, enc, crypto);
      var part = CO.splitHead(text);
      var aText = '';
      try { aText = await readText(S.share.path); } catch (e) { }
      var nv = CO.newVars(aText, part.vars);
      /* 默认一个都不勾：用户定的规矩是「采纳只往末尾追加，A 里已有的东西不动」。
         并入变量要在头部插行，那是唯一会碰到文件头的操作，必须由他主动选。 */
      S.preview = { id: id, msg: m, text: part.body, vars: nv, picked: [] };
      paint();
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
  }

  /**
   * 采纳一条投稿。
   *
   * 落盘顺序是有讲究的：先写文件、再记 seq、最后把消息置终态。中途崩了最多是
   * 「消息还显示待审，但文件里已经有这段」——所有者再点一次会发现正文一样，
   * 他能自己删掉。反过来先置终态再写文件，崩了就永久丢内容。
   */
  async function doAccept(id) {
    if (!S.share || !S.preview) return;
    var ta = document.getElementById('lpPrevText');
    var body = ta ? ta.value : S.preview.text;
    if (!String(body).trim()) { say('err', '内容是空的，没什么可写'); return; }

    var picked = [];
    var boxes = document.querySelectorAll('[data-var]');
    for (var i = 0; i < boxes.length; i++) {
      if (!boxes[i].checked) continue;
      var v = S.preview.vars[Number(boxes[i].getAttribute('data-var'))];
      if (v && v.k) picked.push(v);
    }

    busy(true);
    try {
      var aText = await readText(S.share.path);
      var next = CO.insertVars(aText, picked);
      next = CO.appendBlock(next, body, S.preview.msg.from.name || '成员', Date.now());
      await writeText(S.share.path, next);

      var st = CO.normalizeState(await loadShareState(S.share.shareId));
      var seq = st.seq + 1;
      var saved = await snapshotShare(S.share.shareId, seq, next, '采纳 ' + (S.preview.msg.from.name || '成员') + ' 的投稿');
      await saveShareState(S.share.shareId, CO.afterAccept(st, Date.now()));
      if (saved) S.versions = saved;

      var dec = CO.msgDecide(S.messages, id, 'accepted', Date.now());
      await writeJson(spath(S.share.shareId, 'messages.json'), { items: dec.list });
      S.messages = dec.list;
      /* 正文是密文，留着只是占地方；终态记录里已经有摘要和时间。 */
      try { await call('http/deleteFile', { path: spath(S.share.shareId, 'pending/' + id + '.body.enc') }); } catch (e) { }

      S.preview = null;
      paint();
      say('ok', '已追加到文件末尾（v' + seq + '）。对方「拉取最新」就能看到这一段。');
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
  }

  async function doReject(id) {
    if (!S.share) return;
    var why = await askText('拒绝这份投稿', {
      label: '理由（只留在你的消息中心，对方看不到；可以留空）',
      placeholder: '比如：这段跟我本地已经改过了',
      okText: '拒绝'
    });
    if (why === null) return;
    try {
      var dec = CO.msgDecide(S.messages, id, 'rejected', Date.now(), why);
      if (!dec.changed) { say('info', '这条已经处理过了'); return; }
      await writeJson(spath(S.share.shareId, 'messages.json'), { items: dec.list });
      S.messages = dec.list;
      try { await call('http/deleteFile', { path: spath(S.share.shareId, 'pending/' + id + '.body.enc') }); } catch (e) { }
      S.preview = null;
      paint();
      say('info', '已拒绝，记录留在消息中心。对方下次投稿不受影响。');
    } catch (e) { say('err', errText(e)); }
  }

  /** 存一份 A 的快照（加密）并更新版本索引。采纳和强制下发共用。 */
  async function snapshotShare(sid, seq, text, summary) {
    var ck = await contentKeyOf(sid);
    if (!ck) return null;
    var enc = await SG.encryptBody(ck, text, crypto);
    await writeJson(spath(sid, 'versions/' + CO.versionName(seq) + '.body.enc'), enc);
    var meta = {
      seq: seq,
      author: (S.me && S.me.name) || '',
      authorId: (S.me && S.me.userId) || '',
      ts: Date.now(),
      summary: summary || ''
    };
    try { meta.bodySha = (await SG._sha256Hex(new TextEncoder().encode(text), crypto)).slice(0, 16); } catch (e) { }
    if (S.key) meta.sig = await SG.signJson(S.key, meta);
    await writeJson(spath(sid, 'versions/' + CO.versionName(seq) + '.meta.json'), meta);
    var idx = CO.pushVersion((await readJson(spath(sid, 'versions/index.json'))) || [], meta);
    await writeJson(spath(sid, 'versions/index.json'), idx);
    return idx;
  }

  /** 强制下发：把当前 A 打成一个新版本，成员下次同步时无条件覆盖本地。 */
  async function doForcePush() {
    if (!S.share) return;
    var sure = await askYes('用当前文件覆盖所有成员的副本？\n\n他们本地的改动会在覆盖前备份到各自文件夹的 历史/ 下，' +
      '不会凭空消失，但不会再出现在正文里。', { title: '强制下发', okText: '覆盖下发' });
    if (!sure) return;
    busy(true);
    try {
      var text = await readText(S.share.path);
      var st = CO.normalizeState(await loadShareState(S.share.shareId));
      var seq = st.seq + 1;
      var idx = await snapshotShare(S.share.shareId, seq, text, '强制下发');
      if (!idx) { say('err', '口令不在内存里，没法加密下发'); return; }
      await saveShareState(S.share.shareId, CO.afterForce(st, Date.now()));
      S.versions = idx;
      paint();
      say('ok', '已下发 v' + seq + '。成员下次同步会自动覆盖本地（先备份原文件）。');
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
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
    on('lpGoMsgs', function () { S.tab = 'msgs'; S.preview = null; paint(); });
    on('lpForce', function () { doForcePush(); });

    /* --- 消息中心 --- */
    Array.prototype.forEach.call(body.querySelectorAll('[data-look]'), function (b) {
      b.onclick = function () { doPreview(b.getAttribute('data-look')); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-acc]'), function (b) {
      b.onclick = function () { doAccept(b.getAttribute('data-acc')); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-rej]'), function (b) {
      b.onclick = function () { doReject(b.getAttribute('data-rej')); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-prevclose]'), function (b) {
      b.onclick = function () { S.preview = null; paint(); };
    });
    /* 勾选框改的是内存里的选择，不重绘 —— 重绘会把用户正在编辑的 textarea 冲掉。 */
    Array.prototype.forEach.call(body.querySelectorAll('[data-var]'), function (el) {
      el.onchange = function () {
        if (!S.preview) return;
        var v = S.preview.vars[Number(el.getAttribute('data-var'))];
        if (!v) return;
        var at = S.preview.picked.indexOf(v.k);
        if (el.checked && at < 0) S.preview.picked.push(v.k);
        if (!el.checked && at >= 0) S.preview.picked.splice(at, 1);
      };
    });

    /* --- 副本 --- */
    Array.prototype.forEach.call(body.querySelectorAll('[data-open]'), function (b) {
      b.onclick = function () { openCopy(Number(b.getAttribute('data-open'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-sync]'), function (b) {
      b.onclick = function () { syncCopy(Number(b.getAttribute('data-sync'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-join]'), function (b) {
      b.onclick = function () { doJoinCopy(Number(b.getAttribute('data-join'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-submit]'), function (b) {
      b.onclick = function () { doSubmitCopy(Number(b.getAttribute('data-submit'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-vers]'), function (b) {
      b.onclick = function () { doShowVersions(Number(b.getAttribute('data-vers'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-restore]'), function (b) {
      b.onclick = function () { doRestoreVersion(Number(b.getAttribute('data-restore'))); };
    });
    Array.prototype.forEach.call(body.querySelectorAll('[data-versclose]'), function (b) {
      b.onclick = function () { S.vlist = null; paint(); };
    });

    /* --- 分享者自己的修改权（1.2.3 起取消：A 只有自己能写）--- */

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

  /* 这个面板跑在 sandbox="allow-scripts" 的 iframe 里，window.prompt /
     window.confirm 是被静默禁用的（点了没反应、也不报错）—— 解锁按钮曾经
     就是这样"点了不动"的。所以凡是要用户输入的地方一律走 PD 的 DOM 模态框，
     这里把它包成 Promise，让下面的 async 流程能直接 await。 */
  function askText(title, opts) {
    return new Promise(function (res) {
      PD.ask(title, opts || {}, function (v) { res(v); });
    });
  }

  function askPass(title, opts) {
    var o = Object.assign({}, opts || {}, { type: 'password' });
    return askText(title, o);
  }

  function askYes(title, opts) {
    return new Promise(function (res) {
      PD.confirm(title, opts || {}, function (ok) { res(!!ok); });
    });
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
    var mine = (S.me && S.me.name) ? S.me.name : '本机身份';
    var pass = await askPass('解锁「' + mine + '」', {
      label: '本机口令',
      placeholder: '创建身份时设的那句；只在内存里用，不落盘',
      okText: '解锁'
    });
    if (!pass) return;
    busy(true);
    try {
      var r = await ID.unlock(S.me, pass);
      S.key = r.privateKey;
      say('ok', '已解锁。这次打开期间不用再输口令，关掉就重新锁上。');
    } catch (e) {
      say('err', e && /E_BAD_PASS/.test(String(e.message)) ? '口令不对，再试一次' : errText(e));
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
    var text = await askText('导入身份文件', {
      label: '把之前「导出身份」得到的内容整段粘进来',
      placeholder: '一段 JSON，以 { 开头',
      multiline: true, rows: 8, okText: '导入'
    });
    if (text == null) return;
    try {
      var info = ID.parse(text);
      S.me = info;
      S.key = null;
      await writeJson(identityPath(), info);
      say('info', '身份已导入，点上面的「解锁」输一次口令就能用');
    } catch (e) { say('err', '这不像是有效的身份文件：' + errText(e)); }
  }

  async function doRename() {
    var n = await askText('改昵称', { label: '新的昵称', value: S.me.name, okText: '保存' });
    if (n == null) return;
    try {
      S.me = ID.rename(S.me, n);
      await writeJson(identityPath(), S.me);
      say('ok', '昵称已改');
    } catch (e) { say('err', errText(e)); }
  }

  async function doChangePass() {
    var oldP = await askPass('改口令', { label: '当前口令', okText: '下一步' });
    if (!oldP) return;
    var newP = await askPass('改口令', { label: '新口令（至少 6 位）', okText: '保存' });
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

      /* 3. 服务端元数据
             path 是分享者自己那份文件的绝对路径：别人提交上来时，要原子写回这里，
             否则「分享者的文件」和「版本历史」会各说各话（docs §8.4）。 */
      await writeJson(joinPath(joinPath(S.root, shareId), 'share.json'), {
        schema: 1, shareId: shareId, collection: name, token: token,
        ownerName: S.me.name, ownerId: S.me.userId, path: filePath,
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

      /* 5. 状态：这一版没有锁，只有版本号和「强制下发」标记 */
      await writeJson(joinPath(joinPath(S.root, shareId), 'state.json'), {
        seq: seq, members: 1, updatedAt: Date.now(), forced: false
      });

      /* 5b. 消息中心：别人的投稿落这里，等所有者一条条处理 */
      await writeJson(joinPath(joinPath(S.root, shareId), 'messages.json'), { items: [] });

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
      S.share = {
        shareId: shareId, collection: name, pass: pass, readonly: role === 'ro',
        token: token, path: filePath, ck: ck
      };
      S.versions = [{ seq: seq, author: S.me.name, ts: meta.ts, summary: meta.summary }];
      S.messages = [];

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
      S.messages = [];
      S.preview = null;
      S.versions = [];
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
    var pass = await askPass('输入分享口令', {
      label: '对方把口令单独告诉你的那一串',
      placeholder: '不在分享码里，得他口述或发给你',
      okText: '连接'
    });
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

      /* 落副本：给对方一个**文件夹**，里面是我自己那一份。
         为什么是文件夹而不是单个文件：这里是我的工作区，同一套接口我可能想拆几个文件试；
         而我改的东西只有点「提交」才会出去，所以物理上怎么摆都不影响别人。 */
      var safeBase = String(members.collection || 'shared.http')
        .replace(/\.http$/i, '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'shared';
      var safeOwner = String(S.near.name || owner.name || 'peer')
        .replace(/[\\/:*?"<>|]/g, '_').trim() || 'peer';
      var dir = joinPath(joinPath(S.work, '_shared'), safeOwner + '-' + safeBase);
      var path = joinPath(dir, safeBase + '.http');
      await writeText(path, text);

      /* 加入协作：不进名单就永远提交不了（写回来只认成员签名）。
         身份锁着也先把文件收下 —— 之后在副本上点「申请加入」补齐。 */
      var joined = false;
      if (S.key) {
        try {
          var probe = { shareId: s.shareId, addr: S.near.addr, token: token };
          var jw = await signedPost(probe, 'members', {
            action: 'join', userId: S.me.userId, name: S.me.name,
            fingerprint: S.me.fingerprint, publicJwk: S.me.key.publicJwk
          });
          if (jw.status === 202 && jw.data) {
            var jr = await pollResult(probe, jw.data.commitId);
            joined = jr.status === 200;
          }
        } catch (e) { /* 加不进去只是不能提交，不影响只读使用 */ }
      }

      /* 记副本元数据：pairKey 要缓存，否则每次同步都得再输口令 */
      var copy = {
        shareId: s.shareId,
        title: members.collection || (safeBase + '.http'),
        ownerName: owner.name || S.near.name,
        ownerId: owner.userId,
        addr: S.near.addr,
        baseSeq: seq,
        token: token,
        pairKey: SG._b64(pairKey),
        salt: info.data.salt,
        iterations: info.data.iterations,
        dir: dir,
        path: path,
        role: s.readonly ? 'readonly' : 'edit',
        joined: joined,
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

      var local = '';
      try { local = await readText(c.path); } catch (e) { }
      var forced = !!st.data.forced;
      var diff = !!(local && local !== text);

      /* 强制下发：甲说了算，不再问「要不要覆盖」—— 但你的东西不能凭空消失，
         先原样存一份到 历史/，随时能翻出来。 */
      if (diff && forced) {
        var hist = joinPath(c.dir || dirname(c.path), '历史');
        var bak = joinPath(hist, CO.fileStamp(Date.now()) + '.http');
        try { await writeText(bak, local); } catch (e) { }
        await writeText(c.path, text);
        c.baseSeq = seq;
        c.savedAt = Date.now();
        await saveCopyReg(c);
        say('ok', '对方强制更新了内容，已覆盖到 v' + seq + '。你原来的版本备份在：' + bak);
        return;
      }

      /* 普通拉取：本地改过就问一句，别把人家写的东西冲掉。 */
      if (diff) {
        var keep = await askYes('本地这份和对方的不一样。\n\n' +
          '确定 = 覆盖本地（丢掉你的改动，先备份到 历史/）\n取消 = 保留本地（先不动）',
          { title: '拉取最新', okText: '覆盖本地' });
        if (!keep) { say('info', '已保留本地版本，没有覆盖。改完点「提交改动」。'); return; }
        var hist2 = joinPath(c.dir || dirname(c.path), '历史');
        try { await writeText(joinPath(hist2, CO.fileStamp(Date.now()) + '.http'), local); } catch (e) { }
      }
      await writeText(c.path, text);
      c.baseSeq = seq;
      c.savedAt = Date.now();
      await saveCopyReg(c);
      say('ok', '已更新到 v' + seq);
    } catch (e) {
      say('err', errText(e));
    } finally { busy(false); }
  }

  async function saveCopyReg(c) {
    var reg = await readJson(joinPath(S.root, 'copies.json'));
    if (!reg) return;
    reg.copies = (reg.copies || []).map(function (x) { return x.shareId === c.shareId ? c : x; });
    await writeJson(joinPath(S.root, 'copies.json'), reg);
  }

  /* ===================== inbox 轮询（收别人的锁与提交） ===================== */
  /* 分工和 docs §7.5 一致：Rust 只看 token、把请求落到 inbox；判断「这个人是谁、能不能改、
     baseSeq 对不对」全部在这里做 —— 因为 RSA 验签只有 WebCrypto 能做。 */

  var inboxTimer = null;
  var nonceCache = null;

  function startInboxPolling() {
    if (inboxTimer) return;
    inboxTimer = setInterval(function () { drainInbox(); }, 900);
  }

  function stopInboxPolling() {
    if (inboxTimer) { clearInterval(inboxTimer); inboxTimer = null; }
  }

  function spath(sid, rel) { return joinPath(joinPath(S.root, sid), rel); }

  function headerOf(item, name) {
    var list = (item && item.headers) || [];
    for (var i = 0; i < list.length; i++) {
      if (String(list[i].k).toLowerCase() === name) return String(list[i].v || '');
    }
    return '';
  }

  function jsonBody(item) {
    try { return JSON.parse(item.body || '{}') || {}; } catch (e) { return null; }
  }

  /* 错误码 → HTTP 状态。客户端两者都看，但文案用 code（别都报「失败」）。 */
  function statusOf(code) {
    if (code === 'E_REPLAY' || code === 'E_NOT_PENDING') return 409;
    if (code === 'E_READONLY' || code === 'E_NOT_MEMBER' || code === 'E_BAD_SIG') return 403;
    if (code === 'E_ENDED' || code === 'E_VERSION') return 410;
    if (code === 'E_CLOCK' || code === 'E_BAD_ACTION' || code === 'E_BAD_ID' || code === 'E_EMPTY') return 400;
    return 500;
  }

  function denial(r) {
    var out = { status: statusOf(r.code), code: r.code, message: CO.errText(r.code, r) };
    if (r.holder) out.holder = r.holder;
    if (r.remainMs != null) out.remainMs = r.remainMs;
    if (r.expiresAt != null) out.expiresAt = r.expiresAt;
    if (r.currentSeq != null) out.currentSeq = r.currentSeq;
    if (r.behind != null) out.behind = r.behind;
    if (r.skew != null) out.skew = r.skew;
    return out;
  }

  /**
   * 签名覆盖的 canonical 参数。服务器按收到的 query 数组落盘，所以这里必须
   * 原样喂回，不能自己拼 —— 拼错一个字符就是「签名对不上」，但数据其实是好的。
   */
  function sigParamsOf(item, userId) {
    return {
      method: item.method,
      path: item.path,
      query: (item.query || []).map(function (x) { return [x.k, x.v]; }),
      body: item.body || '',
      user: userId,
      ts: Number(headerOf(item, 'x-wpa-ts')),
      nonce: headerOf(item, 'x-wpa-nonce')
    };
  }

  /**
   * 验签 + 成员校验 + 防重放。三个都要，少一个就能被同一个局域网里的路人冒充成员。
   * @returns {Promise<{ok:true, member:object, isRo:boolean} | {ok:false, result:object}>}
   */
  async function authInbox(item) {
    var body = jsonBody(item);
    if (!body) return { ok: false, result: { status: 400, code: 'E_BAD_BODY', message: '请求体不是 JSON' } };

    var userId = headerOf(item, 'x-wpa-user');
    if (!userId) return { ok: false, result: { status: 403, code: 'E_NOT_MEMBER', message: '没带身份' } };

    var members = await readJson(spath(item.shareId, 'members.json'));
    if (!members) return { ok: false, result: { status: 500, code: 'E_NO_MEMBERS', message: '成员名单丢了' } };
    var list = members.members || [];
    var member = null;
    for (var i = 0; i < list.length; i++) if (list[i].userId === userId) member = list[i];
    if (!member) return { ok: false, result: denial({ code: 'E_NOT_MEMBER' }) };

    var params = sigParamsOf(item, userId);
    var sig = headerOf(item, 'x-wpa-sig');
    if (!sig) return { ok: false, result: denial({ code: 'E_BAD_SIG' }) };

    /* 先过时钟/重放再看签名：拿垃圾请求打满验签 CPU 是很便宜的拖垮手段。 */
    if (!nonceCache) nonceCache = SG.createNonceCache();
    var nc = nonceCache.check(params.nonce, params.ts, Date.now());
    if (!nc.ok) return { ok: false, result: denial({ code: nc.code, skew: nc.skew }) };

    var okSig = await SG.verifyRequest(member.publicJwk, params, sig, crypto);
    if (!okSig) return { ok: false, result: denial({ code: 'E_BAD_SIG' }) };

    var share = await readJson(spath(item.shareId, 'share.json'));
    var policyRo = (members.policy || {}).readonly || [];
    var isRo = !!(share && share.readonly) || policyRo.indexOf(userId) >= 0;

    return { ok: true, member: member, isRo: isRo, body: body, share: share };
  }

  async function loadShareState(sid) {
    var st = await readJson(spath(sid, 'state.json'));
    return CO.normalizeState(st || CO.blankState(1));
  }

  async function saveShareState(sid, st) {
    await writeJson(spath(sid, 'state.json'), st);
    /* 根清单里的 seq 是「邻居」页看到的版本号，不同步就会出现「面板说 v3、列表说 v1」。 */
    try {
      var idx = await readJson(joinPath(S.root, 'index.json'));
      if (idx && idx.shares) {
        idx.shares = idx.shares.map(function (x) {
          return x.shareId === sid ? Object.assign({}, x, { seq: st.seq }) : x;
        });
        await writeJson(joinPath(S.root, 'index.json'), idx);
      }
    } catch (e) { }
  }

  async function contentKeyOf(sid) {
    if (S.share && S.share.shareId === sid && S.share.ck) return S.share.ck;
    if (!S.share || S.share.shareId !== sid) return null;
    /* 口令不落盘：重启后第一次要审投稿时问一次，存在内存里，关窗即失效。 */
    if (!S.share.pass) {
      var typed = await askPass('重新输入这个分享的口令', {
        label: '重启后要问一次，只留在内存里',
        okText: '继续'
      });
      if (!typed) return null;
      S.share.pass = typed;
    }
    var box = await readJson(spath(sid, 'pair.json'));
    if (!box) return null;
    var pk = await SG.pairKey(S.share.pass, SG._unb64(box.salt), box.iterations, crypto);
    S.share.ck = await SG.contentKey(pk, crypto);
    return S.share.ck;
  }

  /* 收一条投稿：验签已经过了，这里只做「排队」，**绝不碰 A**。
     所有者点「采纳」才是唯一写 A 的入口 —— 这是整个模型的核心。 */
  async function applyIncoming(sid, info, body) {
    if (info.isRo) return denial({ code: 'E_READONLY' });

    var ck = await contentKeyOf(sid);
    if (!ck) return { status: 503, code: 'E_NO_KEY', message: CO.errText('E_NO_KEY') };

    var text;
    try { text = await SG.decryptBody(ck, body.body, crypto); }
    catch (e) { return { status: 400, code: 'E_BAD_BODY', message: '提交内容是坏的（解不开）' }; }

    /* 只留请求段：投稿里那套 @var 和 @file_id 是对方文件的，灌进 A 会污染变量区。 */
    var part = CO.splitHead(text);
    if (!part.body.trim()) return { status: 400, code: 'E_EMPTY', message: '投稿里没有可识别的请求' };

    var id = newToken();
    await writeJson(spath(sid, 'pending/' + id + '.body.enc'), body.body);

    var lineCount = part.body.replace(/\s+$/, '').split(/\r?\n/).length;
    var msg = CO.msgNew({
      id: id,
      seq: CO.normalizeState(await loadShareState(sid)).seq,
      from: { userId: info.member.userId, name: info.member.name },
      requests: part.requests,
      lines: lineCount,
      vars: part.vars,
      summary: CO.summaryOf(part.requests, lineCount, part.vars)
    });

    var box = (await readJson(spath(sid, 'messages.json'))) || { items: [] };
    box.items = (box.items || []).concat([msg]);
    await writeJson(spath(sid, 'messages.json'), box);
    if (S.share && S.share.shareId === sid) {
      S.messages = box.items;
      paint();
    }

    say('info', '收到 ' + (info.member.name || '成员') + ' 的投稿（' + msg.summary + '），在「消息」里审。');
    return { status: 200, code: 'OK', queued: true, id: id, summary: msg.summary };
  }

  /**
   * 加入协作（POST /_wpa/members，action=join）。
   *
   * 这个请求的签名者**还不是成员**，所以不能走 authInbox 那套「先查名单再验签」，
   * 顺序反过来：拿请求里带的公钥验它自己的签名。
   *
   * 这不算放水：能发到这里说明它手里有配对容器里的 token，而 token 只有拿到口令
   * 的人才解得开（docs §5.2）。「把口令告诉对方」本身就是邀请，所以不需要再点一次
   * 批准 —— 少一个审批环节，也少一个「点了没反应」的故障点。
   */
  async function applyJoin(sid, item, body) {
    var uid = String(body.userId || '');
    var jwk = body.publicJwk;
    var name = String(body.name || '').slice(0, 40);
    if (!uid || !jwk || !jwk.kty) {
      return { status: 400, code: 'E_BAD_IDENTITY', message: '加入请求没带 userId 或公钥' };
    }

    var params = sigParamsOf(item, uid);
    var sig = headerOf(item, 'x-wpa-sig');
    if (!sig) return denial({ code: 'E_BAD_SIG' });
    if (!nonceCache) nonceCache = SG.createNonceCache();
    var nc = nonceCache.check(params.nonce, params.ts, Date.now());
    if (!nc.ok) return denial({ code: nc.code, skew: nc.skew });
    var okSig = await SG.verifyRequest(jwk, params, sig, crypto);
    if (!okSig) return denial({ code: 'E_BAD_SIG' });

    var members = await readJson(spath(sid, 'members.json'));
    if (!members) return { status: 500, code: 'E_NO_MEMBERS', message: '成员名单丢了' };
    var list = members.members || [];

    /* 幂等：重连、重复点按钮都不该让名单长出一条重复项，也不该把 seq 推上去。 */
    for (var i = 0; i < list.length; i++) {
      if (list[i].userId === uid) {
        return { status: 200, code: 'OK', member: true, already: true, members: list.length };
      }
    }

    list.push({
      userId: uid, name: name || '成员', role: 'member',
      fingerprint: String(body.fingerprint || ''), publicJwk: jwk,
      joinedAt: Date.now()
    });
    var share = await readJson(spath(sid, 'share.json'));
    if (!share) return { status: 500, code: 'E_NO_SHARE', message: '分享元数据丢了' };

    members.members = list;
    members.seq = (Number(members.seq) || 1) + 1;
    members.updatedAt = Date.now();
    /* 只读分享不让任何人拿到 edit；可编辑分享里，新成员默认有写权。 */
    members.policy = members.policy || { readonly: [], edit: [] };
    if (!share.readonly) {
      members.policy.edit = (members.policy.edit || []).concat([uid]);
    } else {
      members.policy.readonly = (members.policy.readonly || []).concat([uid]);
    }
    /* 单写者：名单只能由 owner 签名（docs §5）。新成员的公钥被写进由 owner 签的
       名单里，等于 owner 为「这把公钥属于这个人」背书。 */
    members.sig = await SG.signJson(S.key, members);
    await writeJson(spath(sid, 'members.json'), members);

    /* 配对容器要跟着更新，否则下一个人拿到的还是旧名单 —— 但**必须复用同一份盐**：
       内容密钥 K 也从这份盐派生，换盐等于换 K，已有版本正文会全部解不开。 */
    if (S.share && S.share.shareId === sid && S.share.pass) {
      try {
        var oldBox = await readJson(spath(sid, 'pair.json'));
        var box = await SG.sealPair(S.share.pass,
          JSON.stringify({ members: members, token: share.token }), crypto, oldBox || undefined);
        await writeJson(spath(sid, 'pair.json'), box);
      } catch (e) { /* 口令不在内存里就跳过：旧容器仍可解，只是名单旧一条 */ }
    }

    /* 成员数在两处露出来：state.json 给面板，「邻居」列表给路过的人。 */
    var st = await loadShareState(sid);
    st.members = list.length;
    await saveShareState(sid, st);
    try {
      var idx = await readJson(joinPath(S.root, 'index.json'));
      if (idx && idx.shares) {
        idx.shares = idx.shares.map(function (x) {
          return x.shareId === sid ? Object.assign({}, x, { members: list.length }) : x;
        });
        await writeJson(joinPath(S.root, 'index.json'), idx);
      }
    } catch (e) { }

    return { status: 200, code: 'OK', member: true, members: list.length };
  }

  async function drainInbox() {
    if (!S.running || !S.share) return;
    try {
      var r = await call('share/inbox', {});
      var items = (r && r.items) || [];
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var result;
        try {
          if (!S.key) {
            /* 身份锁着就验不了签 —— 明说，不要让对方的提交永远 pending。 */
            result = { status: 503, code: 'E_UI_OFFLINE', message: '分享者的身份没解锁，暂时不能接收改动' };
          } else if (it.shareId !== S.share.shareId) {
            result = { status: 503, code: 'E_UI_OFFLINE', message: '这个分享不在当前窗口里' };
          } else if (it.kind === 'members') {
            /* 加入请求只能自签自验 —— 它来自一个还不在名单里的人（见 applyJoin）。 */
            var jb = jsonBody(it);
            result = (jb && jb.action === 'join')
              ? await applyJoin(it.shareId, it, jb)
              : { status: 400, code: 'E_BAD_ACTION', message: '只支持 action=join，改名单要等下一版' };
          } else {
            var info = await authInbox(it);
            if (!info.ok) result = info.result;
            else if (it.kind === 'commit') result = await applyIncoming(it.shareId, info, info.body);
            /* 1.2.3 起没有锁了：A 只有所有者能写，别人写自己的副本。
               旧版本客户端还会发 lock 请求，明确告诉它升级，而不是让它以为拿到了。 */
            else if (it.kind === 'lock') result = { status: 410, code: 'E_VERSION', message: CO.errText('E_VERSION') };
            else result = { status: 400, code: 'E_BAD_KIND', message: '不认识的写请求：' + it.kind };
          }
        } catch (e) {
          result = { status: 500, code: 'E_INTERNAL', message: String((e && e.message) || e) };
        }
        await call('share/resolve', { id: it.id, shareId: it.shareId, result: result });
        if (result.status === 200 && result.queued) {
          /* 入队不算采纳 —— 只在所有者面板里提示，不弹成功提示骗人。 */
        }
      }
    } catch (e) { /* sidecar 没起或方法不存在：下一轮再说 */ }
  }

  /* ===================== 副本侧：锁与提交 ===================== */

  function saveCopies() {
    return writeJson(joinPath(S.root, 'copies.json'), { copies: S.copies });
  }

  function copyById(i) { return S.copies[i]; }

  function randomNonce() {
    return SG._b64(crypto.getRandomValues(new Uint8Array(16)));
  }

  /** 一个有签名的写请求。签名覆盖「方法 + 路径 + 排序后的 query + 时间 + nonce + body 哈希」。 */
  async function signedPost(c, kind, payload) {
    if (!S.key) throw new Error('身份已锁定，先去「我的身份」输口令解锁');
    var body = JSON.stringify(payload);
    var ts = Date.now();
    var nonce = randomNonce();
    var params = {
      method: 'POST', path: '/_wpa/' + kind, query: { shareId: c.shareId },
      body: body, user: S.me.userId, ts: ts, nonce: nonce
    };
    var sig = await SG.signRequest(S.key, params, crypto);
    return httpSend('POST', 'http://' + c.addr + '/_wpa/' + kind + '?shareId=' + encodeURIComponent(c.shareId), {
      'X-WPA-Token': c.token,
      'X-WPA-User': S.me.userId,
      'X-WPA-Ts': String(ts),
      'X-WPA-Nonce': nonce,
      'X-WPA-Sig': sig
    }, body);
  }

  /** Rust 只回 202，真正的结果要轮询。6 秒还没结果基本就是对方窗口关了。 */
  async function pollResult(c, id) {
    for (var i = 0; i < 20; i++) {
      await new Promise(function (r) { setTimeout(r, 300); });
      var r = await httpJson('GET', 'http://' + c.addr + '/_wpa/commit?shareId=' +
        encodeURIComponent(c.shareId) + '&id=' + encodeURIComponent(id), { 'X-WPA-Token': c.token });
      if (r.status !== 200 || !r.data) continue;
      if (r.data.status === 'pending') continue;
      return r.data;
    }
    return { status: 504, code: 'E_TIMEOUT', message: '对方没有回应（窗口可能关着）' };
  }

  /** 补一次加入申请。接收那一刻身份锁着（或对方窗口没开）时会走到这里。 */
  async function doJoinCopy(i) {
    var c = copyById(i);
    if (!c) return;
    if (!S.key) { say('err', '先在「我的身份」里输口令解锁'); return; }
    busy(true);
    try {
      var w = await signedPost(c, 'members', {
        action: 'join', userId: S.me.userId, name: S.me.name,
        fingerprint: S.me.fingerprint, publicJwk: S.me.key.publicJwk
      });
      if (w.status !== 202 || !w.data) { say('err', '对方没接受请求（' + w.status + '）'); return; }
      var r = await pollResult(c, w.data.commitId);
      if (r.status !== 200) { say('err', r.message || CO.errText(r.code, r)); return; }
      c.joined = true;
      await saveCopies();
      say('ok', '已加入协作，现在可以「申请修改」了。');
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
  }


  async function doSubmitCopy(i) {
    var c = copyById(i);
    if (!c) return;
    if (c.role === 'readonly') { say('err', '对方把这个分享设成了只读，你只能拉取'); return; }
    if (!S.key) { say('err', '先在「我的身份」里输口令解锁'); return; }

    var text;
    try { text = await readText(c.path); } catch (e) { say('err', '读不到你那份副本：' + (c.path || '')); return; }

    /* 只提交请求段：文件头那套 @var / @file_id 是本地文件的，投过去会污染对方的变量区。
       本地看着「没东西可投」时直接拦下来，不要让对方收到一条空投稿。 */
    var part = CO.splitHead(text);
    if (!part.body.trim()) { say('err', '你这份文件里还没有能提交的请求'); return; }

    busy(true);
    try {
      var ck = await SG.contentKey(SG._unb64(c.pairKey), crypto);
      var enc = await SG.encryptBody(ck, part.body, crypto);
      var lines = part.body.replace(/\s+$/, '').split(/\r?\n/).length;
      var summary = CO.summaryOf(part.requests, lines, part.vars);

      var w = await signedPost(c, 'commit', { summary: summary, body: enc });
      if (w.status !== 202 || !w.data) { say('err', '对方没接受请求（' + w.status + '）'); return; }
      var r = await pollResult(c, w.data.commitId);

      if (r.status === 200 && r.queued) {
        c.lastText = text;
        c.submittedAt = Date.now();
        c.lastSummary = summary;
        await saveCopies();
        say('ok', '已投递（' + summary + '）。' + (c.ownerName || '对方') +
          ' 在消息中心看到、点「采纳」之后，内容才会进他的文件。');
      } else if (r.code === 'E_VERSION') {
        say('err', CO.errText('E_VERSION'));
      } else if (r.code === 'E_READONLY') {
        say('err', CO.errText('E_READONLY'));
      } else {
        say('err', r.message || CO.errText(r.code, r));
      }
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
  }

  async function loadVersions(c) {
    var r = await httpJson('GET', 'http://' + c.addr + '/_wpa/versions?shareId=' +
      encodeURIComponent(c.shareId), { 'X-WPA-Token': c.token });
    if (r.status !== 200) return null;
    return Array.isArray(r.data) ? r.data : [];
  }

  async function doShowVersions(i) {
    var c = copyById(i);
    if (!c) return;
    busy(true);
    try {
      var list = await loadVersions(c);
      if (!list) { say('err', '拿不到版本列表'); return; }
      S.vlist = { shareId: c.shareId, title: c.title, list: list };
      paint();
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
  }

  async function doRestoreVersion(seq) {
    var v = S.vlist;
    if (!v) return;
    var c = null;
    for (var i = 0; i < S.copies.length; i++) if (S.copies[i].shareId === v.shareId) c = S.copies[i];
    if (!c) return;
    busy(true);
    try {
      var snap = await httpJson('GET', 'http://' + c.addr + '/_wpa/snapshot?shareId=' +
        encodeURIComponent(c.shareId) + '&seq=' + seq, { 'X-WPA-Token': c.token });
      if (snap.status !== 200 || !snap.data) { say('err', '拉这个版本失败（' + snap.status + '）'); return; }
      var ck = await SG.contentKey(SG._unb64(c.pairKey), crypto);
      var text = await SG.decryptBody(ck, snap.data.body, crypto);
      await writeText(c.path, text);
      c.lastText = text;
      await saveCopies();
      say('ok', '本地文件已恢复成 v' + seq + '。要让它成为新版本，再点「提交」。');
    } catch (e) { say('err', errText(e)); } finally { busy(false); }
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

    /* 上次分享过的：把服务拉起来（登录后常驻），并把消息中心接回来。
       口令不落盘，所以重启后 pass 是空的 —— 先让面板能看，真要审投稿再问一次口令。 */
    if (S.me) {
      var idx = await readJson(joinPath(S.root, 'index.json'));
      var live = idx && idx.shares && idx.shares.length;
      if (live) {
        var last = idx.shares[idx.shares.length - 1];
        try {
          var meta = await readJson(spath(last.shareId, 'share.json'));
          if (meta && !meta.stopped) {
            S.share = {
              shareId: meta.shareId, collection: meta.collection, pass: '',
              readonly: !!meta.readonly, token: meta.token, path: meta.path, ck: null
            };
            S.messages = await loadMessages(meta.shareId);
            S.versions = (await readJson(spath(meta.shareId, 'versions/index.json'))) || [];
          }
        } catch (e) { }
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
