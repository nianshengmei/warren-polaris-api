/* mock-panel.js — MOCK 管理页 + 服务编排。
 *
 * 职责就两件：
 *   1. 把当前挂载的 .http.mock 汇总成路由表，下发给 sidecar（mock/start | mock/reload）
 *   2. 一块管理页：总开关、地址、collection / 路由、访问日志、教程入口
 *
 * 边界（与 docs/design-mock.md 一致）：
 *   · 数据源只有 POLARIS_DOCS.files()，不扫目录
 *   · 解析在 UI，sidecar 只查表回包；这里负责把 build 的结果送过去
 *   · 总开关 = 停监听（不是「继续监听但全 404」），前端能立刻知道服务没开
 */
(function () {
  var M = window.POLARIS_MOCK;
  var deps = { invoke: null, files: null, newMock: null, onState: null, enableAll: null };
  var STYLE_ID = 'mp-style';

  var S = {
    built: null,        /* POLARIS_MOCK.build 的结果 */
    running: false,
    host: '127.0.0.1',
    port: 0,
    lan: false,
    shared: false,      /* 端口同时被局域网分享用着（共用监听，不是共用开关） */
    since: 0,
    log: [],
    hits: {},
    busy: false,
    timer: null,
    panel: null,
    open: false,
    error: null
  };

  /* ---------------- 样式 ---------------- */
  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    var st = document.createElement('style');
    st.id = STYLE_ID;
    st.textContent = [
      '.mp{position:absolute;inset:0;z-index:40;display:none;flex-direction:column;background:var(--bg,#12141a);color:var(--ink,#d8dae2);font-size:13px}',
      '.mp.on{display:flex}',
      '.mp-head{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--line,rgba(127,127,127,.24));background:var(--surface,#161820)}',
      '.mp-title{font-weight:600;font-size:14px}',
      '.mp-title .dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--err,#f85149);margin-right:8px;vertical-align:1px}',
      '.mp-title .dot.on{background:var(--ok,#3fb950);box-shadow:0 0 8px var(--ok,#3fb950)}',
      '.mp-h-btn{width:24px;height:24px;border-radius:50%;border:1px solid var(--line,rgba(127,127,127,.32));background:none;color:var(--dim,#a8acba);cursor:pointer;font-weight:700}',
      '.mp-h-btn:hover{color:var(--ink,#d8dae2);border-color:var(--mock,#a371f7)}',
      '.mp-sp{flex:1}',
      '.mp-x{width:26px;height:26px;border:0;border-radius:6px;background:none;color:var(--dim,#a8acba);cursor:pointer;font-size:14px}',
      '.mp-x:hover{background:rgba(127,127,127,.18);color:var(--ink,#d8dae2)}',
      '.mp-body{flex:1;overflow:auto;padding:14px}',
      '.mp-card{border:1px solid var(--line,rgba(127,127,127,.24));border-radius:10px;margin-bottom:14px;overflow:hidden}',
      '.mp-card-h{display:flex;align-items:center;gap:10px;padding:9px 12px;background:var(--surface,#161820);border-bottom:1px solid var(--line,rgba(127,127,127,.24));font-weight:600;font-size:12.5px}',
      '.mp-card-b{padding:12px}',
      '.mp-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.mp-addr{font-family:var(--mono,Consolas,monospace);background:rgba(127,127,127,.14);padding:3px 8px;border-radius:6px;font-size:12.5px;cursor:pointer}',
      '.mp-addr:hover{background:rgba(163,113,247,.22)}',
      '.mp-btn{height:28px;padding:0 12px;border-radius:7px;border:1px solid var(--line,rgba(127,127,127,.32));background:transparent;color:var(--ink,#d8dae2);font-size:12.5px;cursor:pointer}',
      '.mp-btn:hover{background:rgba(127,127,127,.14)}',
      '.mp-btn.primary{background:var(--mock,#a371f7);border-color:transparent;color:#0d0716;font-weight:600}',
      '.mp-btn.primary:hover{filter:brightness(1.08)}',
      '.mp-btn.danger{color:var(--err,#f85149);border-color:rgba(248,81,73,.4)}',
      '.mp-sw{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--dim,#a8acba);cursor:pointer;user-select:none}',
      '.mp-sw input{accent-color:var(--mock,#a371f7)}',
      '.mp-warn{color:var(--warn,#d29922);font-size:12px}',
      '.mp-err{color:var(--err,#f85149);font-size:12.5px}',
      '.mp-table{width:100%;border-collapse:collapse;font-size:12.5px}',
      '.mp-table th{text-align:left;font-weight:600;color:var(--dim,#a8acba);padding:6px 8px;border-bottom:1px solid var(--line,rgba(127,127,127,.24));white-space:nowrap;font-size:11.5px}',
      '.mp-table td{padding:6px 8px;border-bottom:1px solid rgba(127,127,127,.12);vertical-align:top}',
      '.mp-table tr:hover td{background:rgba(127,127,127,.06)}',
      '.mp-m{font-family:var(--mono,Consolas,monospace);font-size:11px;font-weight:700}',
      '.mp-m.GET{color:#4ec9b0}.mp-m.POST{color:#dcdcaa}.mp-m.PUT{color:#569cd6}',
      '.mp-m.PATCH{color:#c586c0}.mp-m.DELETE{color:#f48771}',
      '.mp-path{font-family:var(--mono,Consolas,monospace);font-size:12px}',
      '.mp-off{opacity:.5}',
      '.mp-tag{display:inline-block;padding:1px 6px;border-radius:4px;font-size:10.5px;background:rgba(163,113,247,.18);color:var(--mock,#a371f7)}',
      '.mp-tag.off{background:rgba(127,127,127,.18);color:var(--dim,#a8acba)}',
      '.mp-tag.bad{background:rgba(248,81,73,.18);color:var(--err,#f85149)}',
      '.mp-empty{padding:18px;text-align:center;color:var(--dim,#a8acba);font-size:12.5px;line-height:1.8}',
      '.mp-log{font-family:var(--mono,Consolas,monospace);font-size:11.5px;max-height:260px;overflow:auto}',
      '.mp-log div{padding:2px 0;border-bottom:1px solid rgba(127,127,127,.1)}',
      '.mp-log .s2{color:var(--ok,#3fb950)}.mp-log .s4{color:var(--warn,#d29922)}.mp-log .s5{color:var(--err,#f85149)}',
      '.mp-conflict{padding:10px 12px;border:1px solid rgba(248,81,73,.4);background:rgba(248,81,73,.1);border-radius:10px;margin-bottom:14px}',
      '.mp-dead{padding:11px 13px;border:1px solid rgba(248,81,73,.55);background:rgba(248,81,73,.14);border-radius:10px;margin-bottom:14px;line-height:1.7}',
      '.mp-dead-act{display:flex;align-items:center;gap:10px;margin-top:9px;flex-wrap:wrap}',
      '.mp-cf-item{font-size:12.5px;margin-top:6px;line-height:1.7}'
    ].join('\n');
    document.head.appendChild(st);
  }

  /* ---------------- 服务编排 ---------------- */
  function collect() {
    var files = (deps.files && deps.files()) || [];
    var mocks = files.filter(function (f) { return f && f.kind === 'mock'; });
    S.built = M.build(mocks.map(function (f) {
      return { path: f.path, name: f.fileName || f.name, doc: f };
    }));
    return S.built;
  }

  async function startService() {
    collect();
    if (S.busy) return;
    S.busy = true;
    S.error = null;
    try {
      var r = await deps.invoke('mock/start', {
        host: S.lan ? '0.0.0.0' : '127.0.0.1',
        port: 8787,
        routes: S.built.routes
      });
      S.running = !!r.running;
      S.host = r.host || (S.lan ? '0.0.0.0' : '127.0.0.1');
      S.port = r.port || 0;
      S.shared = !!r.shared;
      S.since = 0;
      S.log = [];
      if (S.shared) {
        toast('mock 已启动：127.0.0.1:' + S.port + '（与局域网分享共用这个端口）');
      } else if (S.port && S.port !== 8787) {
        toast('mock 已启动：127.0.0.1:' + S.port + '（8787 被占用，顺延到了 ' + S.port + '）');
      } else {
        toast('mock 服务已启动：' + S.host + ':' + S.port);
      }
    } catch (e) {
      S.error = String((e && e.message) || e);
      toast('启动失败：' + S.error);
    } finally {
      S.busy = false;
    }
    pushEditorState();
    paint();
  }

  async function stopService() {
    if (S.busy) return;
    S.busy = true;
    try {
      await deps.invoke('mock/stop', {});
      S.running = false;
      S.port = 0;
    } catch (e) {
      S.error = String((e && e.message) || e);
    } finally {
      S.busy = false;
    }
    pushEditorState();
    paint();
  }

  async function reloadIfRunning() {
    collect();
    if (!S.running) { paint(); return; }
    try {
      await deps.invoke('mock/reload', { routes: S.built.routes });
    } catch (e) {
      S.error = String((e && e.message) || e);
    }
    paint();
  }

  async function replaceRoutes() {
    try {
      await deps.invoke('mock/reload', { routes: S.built.routes });
    } catch (e) {
      S.error = String((e && e.message) || e);
    }
    if (S.open) paint();
  }

  /* 文件保存 → 解析 → 重载。refreshDocs 可能连着触发多次（保存后连刷很常见），
   * 节流成一次下发，别把 sidecar 打爆。 */
  var refreshTimer = null;
  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(function () {
      collect();
      if (S.open) paint();
      if (S.running) replaceRoutes();
    }, 260);
  }

  function pushEditorState() {
    try {
      if (window.POLARIS_EDITOR && window.POLARIS_EDITOR.setMockState) {
        window.POLARIS_EDITOR.setMockState({ running: S.running, host: S.host, port: S.port });
      }
    } catch (e) { }
  }

  async function poll() {
    if (!S.running) return;
    try {
      var r = await deps.invoke('mock/status', { since: S.since });
      S.running = !!r.running;
      if (r.port) S.port = r.port;
      if (r.host) S.host = r.host;
      S.shared = !!r.shared;
      if (typeof r.seq === 'number') S.since = r.seq;
      S.hits = r.hits || {};
      if (Array.isArray(r.log) && r.log.length) {
        S.log = S.log.concat(r.log).slice(-200);
      }
      pushEditorState();
      if (S.open) paintLog();
    } catch (e) { /* 轮询失败不打扰用户，下一轮再试 */ }
  }

  function startPolling() {
    if (S.timer) return;
    S.timer = setInterval(poll, 2000);
  }

  function toast(msg) {
    try { if (typeof window.toast === 'function') window.toast(msg); } catch (e) { }
  }

  /* ---------------- 渲染 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function ensurePanel() {
    if (S.panel) return S.panel;
    injectStyle();
    var host = document.querySelector('.work') || document.body;
    var d = document.createElement('div');
    d.className = 'mp';
    d.id = 'mockPanel';
    d.innerHTML =
      '<div class="mp-head">' +
      '  <span class="mp-title"><span class="dot" id="mpDot"></span>MOCK 服务</span>' +
      '  <span class="mp-sp"></span>' +
      '  <button class="mp-h-btn" id="mpHelp" title="怎么让别人连上？点开看教程">?</button>' +
      '  <button class="mp-x" id="mpClose" title="关闭管理页（服务不受影响）">✕</button>' +
      '</div>' +
      '<div class="mp-body">' +
      '  <div class="mp-card">' +
      '    <div class="mp-card-h">服务</div>' +
      '    <div class="mp-card-b" id="mpStatus"></div>' +
      '  </div>' +
      '  <div id="mpWarn"></div>' +
      '  <div id="mpConflict"></div>' +
      '  <div class="mp-card">' +
      '    <div class="mp-card-h">collection <span class="mp-sp"></span>' +
      '      <button class="mp-btn" id="mpNewColl" style="height:24px;margin-right:8px">＋ 新建</button>' +
      '      <span id="mpCollCount" style="font-weight:400;color:var(--dim,#a8acba)"></span></div>' +
      '    <div class="mp-card-b" id="mpCollections"></div>' +
      '  </div>' +
      '  <div class="mp-card">' +
      '    <div class="mp-card-h">路由 <span class="mp-sp"></span><span id="mpRouteCount" style="font-weight:400;color:var(--dim,#a8acba)"></span></div>' +
      '    <div class="mp-card-b" id="mpRoutes" style="padding:0"></div>' +
      '  </div>' +
      '  <div class="mp-card">' +
      '    <div class="mp-card-h">访问日志 <span class="mp-warn" style="font-weight:400">只记时间 / IP / 路径 / 接口 id / 状态 / 耗时，不存内容</span>' +
      '      <span class="mp-sp"></span><button class="mp-btn" id="mpClearLog" style="height:24px">清空</button></div>' +
      '    <div class="mp-card-b" id="mpLog"></div>' +
      '  </div>' +
      '</div>';
    host.appendChild(d);
    S.panel = d;

    d.querySelector('#mpClose').onclick = function () { close(); };
    d.querySelector('#mpHelp').onclick = function () {
      try { window.POLARIS_EDITOR.openHelp('panel'); } catch (e) { }
    };
    d.querySelector('#mpClearLog').onclick = async function () {
      try { await deps.invoke('mock/clearLog', {}); } catch (e) { }
      S.log = []; S.since = 0; S.hits = {};
      paintLog();
    };
    /* 新建 collection = 新建一个 .http.mock。流程在 app.js（要写映射、要打开浮层），
     * 这里只管把按钮接到那条流程上，不另写一份。 */
    var newColl = d.querySelector('#mpNewColl');
    if (newColl) newColl.onclick = function () {
      if (typeof deps.newMock === 'function') deps.newMock();
      else toast('当前环境不支持新建 mock');
    };
    /* 事件委托：表格里的开关、复制地址、定位到源文件 */
    d.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      var cp = t.closest('[data-copy]');
      if (cp) {
        var txt = cp.getAttribute('data-copy');
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt);
          else {
            var ta = document.createElement('textarea');
            ta.value = txt; document.body.appendChild(ta); ta.select();
            document.execCommand('copy'); ta.remove();
          }
          toast('已复制：' + txt);
        } catch (err) { toast('复制失败'); }
        return;
      }
      var go = t.closest('[data-goto]');
      if (go) {
        var p = decodeURIComponent(go.getAttribute('data-goto'));
        var line = Number(go.getAttribute('data-line') || 0);
        try {
          if (window.POLARIS_EDITOR) {
            window.POLARIS_EDITOR.openPath(p).then(function () {
              if (line) window.POLARIS_EDITOR.gotoLine(line, 0);
            });
          }
        } catch (err) { }
        return;
      }
      /* 一条路由都没启用 = 所有请求 404。一键把段内的 # @disabled 清掉 */
      if (t.closest('[data-enable-all]')) {
        if (typeof deps.enableAll === 'function') {
          t.closest('[data-enable-all]').disabled = true;
          Promise.resolve(deps.enableAll()).then(function () { refresh(); });
        } else {
          toast('当前环境不支持写文件');
        }
        return;
      }
    });
    return d;
  }

  function paintStatus() {
    var el = S.panel && S.panel.querySelector('#mpStatus');
    if (!el) return;
    var dot = S.panel.querySelector('#mpDot');
    if (dot) dot.classList.toggle('on', !!S.running);
    var addr = S.running ? (S.host + ':' + S.port) : '未启动';
    var st = S.built && S.built.stats ? S.built.stats : { routes: 0, enabled: 0, conflicts: 0, collections: 0 };
    el.innerHTML =
      '<div class="mp-row">' +
      '  <button class="mp-btn ' + (S.running ? 'danger' : 'primary') + '" id="mpToggle">' + (S.running ? '停监听' : '启动服务') + '</button>' +
      '  <span class="mp-addr" data-copy="' + esc(S.running ? ('http://127.0.0.1:' + S.port) : '') + '" title="点一下复制">' +
      esc(S.running ? ('http://127.0.0.1:' + S.port) : '—') + '</span>' +
      '  <label class="mp-sw"><input type="checkbox" id="mpLan"' + (S.lan ? ' checked' : '') + '>允许局域网访问</label>' +
      '  <span id="mpLanIps"></span>' +
      '</div>' +
      '<div class="mp-row" style="margin-top:8px;color:var(--dim,#a8acba);font-size:12.5px">' +
      '  ' + st.collections + ' 个 collection · ' + st.routes + ' 条路由 · 启用 ' + st.enabled + ' 条' +
      (st.conflicts ? ' · <span class="mp-err">' + st.conflicts + ' 处冲突</span>' : '') +
      (S.running ? '' : ' · 停掉后如果分享还开着，端口会继续留着；没开会一起释放') +
      '</div>' +
      (S.running && S.shared ? '<div class="mp-row" style="margin-top:6px;color:var(--dim,#a8acba);font-size:12.5px">' +
        '端口与「共享」共用：关掉 mock 后，分享仍在监听这个端口，但 mock 路径会明确回 <b>mock 未启动</b>，不会假装命中。' +
        '</div>' : '') +
      (S.error ? '<div class="mp-err" style="margin-top:6px">' + esc(S.error) + '</div>' : '') +
      (S.lan && S.running ? '<div class="mp-warn" style="margin-top:6px">局域网已开放：同网段任何人都能访问，mock 里是假数据但仍无鉴权，公共网络下别常开。</div>' : '');

    var tg = el.querySelector('#mpToggle');
    if (tg) tg.onclick = function () { S.running ? stopService() : startService(); };
    var lan = el.querySelector('#mpLan');
    if (lan) {
      lan.onchange = function () {
        S.lan = lan.checked;
        if (S.running) {
          /* 绑定地址变了只能重启服务 */
          stopService().then(function () { return startService(); });
        } else {
          paint();
        }
      };
    }
    var ips = el.querySelector('#mpLanIps');
    if (ips) {
      if (S.lan && S.running) {
        ips.innerHTML = '<span class="mp-warn">把 http://&lt;你的IP&gt;:' + S.port + ' 发给同事</span>';
      }
    }
  }

  /* 一条路由都没启用 = 所有请求都是 404。
   * 这个状态光看表格看不出来（1 条路由、状态写着「已关」都在最右边），
   * 用户只会觉得「怎么只有 404」。所以单独顶一条红横幅，并给一键全开。 */
  function paintDeadEnd() {
    var host = S.panel && S.panel.querySelector('#mpWarn');
    if (!host) return;
    var b = S.built || {};
    var st = b.stats || { routes: 0, enabled: 0 };
    if (!st.routes || st.enabled > 0) { host.innerHTML = ''; return; }
    var disabled = (b.all || []).filter(function (r) { return r.disabled && !r.collectionDisabled; }).length;
    var closedFiles = (b.collections || []).filter(function (c) { return c.disabled; }).length;
    var why = closedFiles
      ? '<b>' + closedFiles + ' 个 collection</b> 的文件头写了 <code># @disabled</code>（整份关掉）。'
      : disabled + ' 条路由被 <code># @disabled</code> 关掉了。';
    host.innerHTML = '<div class="mp-dead">' +
      '<div><b>0 条路由启用 —— 现在任何请求都会 404</b></div>' +
      '<div style="font-size:12px;color:var(--dim,#a8acba);margin-top:4px;line-height:1.6">' + why +
      ' 关掉的不算「没有这条路由」，服务端会回 <code>404 {\"reason\":\"disabled\"}</code>。</div>' +
      '<div class="mp-dead-act">' +
      '<button class="mp-btn" data-enable-all style="height:26px">全部启用</button>' +
      '<span style="font-size:11.5px;color:var(--dim,#a8acba)">只会删掉段内的 <code># @disabled</code>，文件头那条（关整个 collection）需要你确认</span>' +
      '</div></div>';
  }

  function paintConflicts() {
    var host = S.panel && S.panel.querySelector('#mpConflict');
    if (!host) return;
    var cf = (S.built && S.built.conflicts) || [];
    if (!cf.length) { host.innerHTML = ''; return; }
    host.innerHTML = '<div class="mp-conflict">' +
      '<b>' + cf.length + ' 处路由冲突：冲突的双方都<b>不会</b>被注册</b>' +
      '<div style="font-size:12px;color:var(--dim,#a8acba);margin-top:4px">静默取其一会让你打到另一个文件的接口上，还查不出原因。改掉路径，或给其中一个加 <code># @disabled</code>。</div>' +
      cf.map(function (c) {
        return '<div class="mp-cf-item"><span class="mp-m">' + esc(c.key) + '</span> ' +
          c.items.map(function (it) {
            return '<a href="#" data-goto="' + encodeURIComponent(it.filePath || '') + '" data-line="' + (it.line || 0) + '" style="color:var(--mock,#a371f7)">' +
              esc(it.source) + ':' + (it.line || '?') + '</a>';
          }).join(' ↔ ') + '</div>';
      }).join('') +
      '</div>';
  }

  function paintCollections() {
    var el = S.panel && S.panel.querySelector('#mpCollections');
    if (!el) return;
    var cols = (S.built && S.built.collections) || [];
    var cnt = S.panel.querySelector('#mpCollCount');
    if (cnt) cnt.textContent = cols.length ? cols.length + ' 个' : '';
    if (!cols.length) {
      el.innerHTML = '<div class="mp-empty">还没有 .http.mock 文件。<br>' +
        '<button class="mp-btn" id="mpNewCollEmpty" style="height:26px;margin:10px 0 8px">＋ 新建一个</button><br>' +
        '一个 .http.mock 就是一套接口；也可以把已有的 <b>.http.mock</b> 拖进窗口挂上来。<br>' +
        '点右上角 <b>?</b> 看写法。</div>';
      var ne = el.querySelector('#mpNewCollEmpty');
      if (ne) ne.onclick = function () {
        if (typeof deps.newMock === 'function') deps.newMock();
        else toast('当前环境不支持新建 mock');
      };
      return;
    }
    el.innerHTML = '<table class="mp-table"><thead><tr>' +
      '<th>文件</th><th>路由</th><th>启用</th><th>状态</th><th></th></tr></thead><tbody>' +
      cols.map(function (c) {
        return '<tr class="' + (c.disabled ? 'mp-off' : '') + '">' +
          '<td class="mp-path"><a href="#" data-goto="' + encodeURIComponent(c.path) + '" style="color:inherit;text-decoration:none">' + esc(c.name) + '</a></td>' +
          '<td>' + c.total + '</td><td>' + c.enabled + '</td>' +
          '<td>' + (c.disabled ? '<span class="mp-tag off">已关闭</span>' : '<span class="mp-tag">启用中</span>') +
          (c.warnings ? ' <span class="mp-tag bad">' + c.warnings + ' 提示</span>' : '') + '</td>' +
          '<td><button class="mp-btn" data-goto="' + encodeURIComponent(c.path) + '" style="height:24px">打开</button></td>' +
          '</tr>';
      }).join('') +
      '</tbody></table>';
  }

  function paintRoutes() {
    var el = S.panel && S.panel.querySelector('#mpRoutes');
    if (!el) return;
    var all = (S.built && S.built.all) || [];
    var cnt = S.panel.querySelector('#mpRouteCount');
    if (cnt) cnt.textContent = all.length ? all.length + ' 条' : '';
    if (!all.length) {
      el.innerHTML = '<div class="mp-empty">没有路由。一个 .http.mock 里写 <code>### 名字</code> / <code>GET /path</code> / 空行 / 响应体 就是一条。</div>';
      return;
    }
    el.innerHTML = '<table class="mp-table"><thead><tr>' +
      '<th>方法</th><th>路径</th><th>状态</th><th>延迟</th><th>命中</th><th>来源</th><th>状态</th></tr></thead><tbody>' +
      all.map(function (r) {
        var hit = (S.hits && S.hits[(r.method + ' ' + r.path)]) || 0;
        var bad = r.conflicting;
        var cls = (r.disabled || r.collectionDisabled) ? 'mp-off' : '';
        return '<tr class="' + cls + '">' +
          '<td><span class="mp-m ' + esc(r.method) + '">' + esc(r.method) + '</span></td>' +
          '<td class="mp-path">' + esc(r.path) + '</td>' +
          '<td>' + (r.status || 200) + '</td>' +
          '<td>' + (r.delay ? r.delay + 'ms' : '—') + '</td>' +
          '<td>' + (hit || '—') + '</td>' +
          '<td><a href="#" data-goto="' + encodeURIComponent(r.filePath || '') + '" data-line="' + (r.line || 0) + '" style="color:var(--dim,#a8acba);text-decoration:none;font-size:11.5px">' +
          esc(r.source) + ':' + (r.line || '?') + '</a></td>' +
          '<td>' + (bad ? '<span class="mp-tag bad">冲突</span>'
            : r.collectionDisabled ? '<span class="mp-tag off">collection 关</span>'
              : r.disabled ? '<span class="mp-tag off">已关</span>'
                : '<span class="mp-tag">启用</span>') + '</td>' +
          '</tr>';
      }).join('') +
      '</tbody></table>';
  }

  function paintLog() {
    var el = S.panel && S.panel.querySelector('#mpLog');
    if (!el) return;
    if (!S.log.length) {
      el.innerHTML = '<div class="mp-empty">还没有请求进来。' +
        (S.running ? '地址：<b>' + esc('http://127.0.0.1:' + S.port) + '</b>' : '先启动服务。') + '</div>';
      return;
    }
    el.innerHTML = '<div class="mp-log">' + S.log.slice(-60).reverse().map(function (e) {
      var st = Number(e.status) || 0;
      var cls = st >= 500 ? 's5' : st >= 400 ? 's4' : 's2';
      var t = new Date(Number(e.at) || Date.now());
      var hh = ('0' + t.getHours()).slice(-2) + ':' + ('0' + t.getMinutes()).slice(-2) + ':' + ('0' + t.getSeconds()).slice(-2);
      return '<div><span class="' + cls + '">' + st + '</span> ' + hh + '  ' +
        esc(e.ip || '') + '  ' + esc(e.method || '') + ' ' + esc(e.path || '') +
        (e.ms != null ? '  ' + e.ms + 'ms' : '') +
        (e.interfaceId ? '  <span style="color:var(--dim,#a8acba)">' + esc(e.interfaceId) + '</span>' : '') +
        '</div>';
    }).join('') + '</div>';
  }

  function paint() {
    if (!S.panel || !S.open) return;
    paintStatus();
    paintDeadEnd();
    paintConflicts();
    paintCollections();
    paintRoutes();
    paintLog();
  }

  /* 开/关都要通知外面：顶栏「◎ MOCK」的选中态靠它同步。
   * 面板会被不止一个地方关掉（顶栏再点一次、右上 ✕、新建流程里主动收起），
   * 所以状态只认这里，不让调用方各自记一份。 */
  function notify(on) {
    try { if (typeof deps.onState === 'function') deps.onState(!!on); } catch (e) { }
  }

  /* ---------------- 对外 ---------------- */
  function open() {
    ensurePanel();
    S.open = true;
    S.panel.classList.add('on');
    collect();
    paint();
    /* 打开时顺手问一次状态：服务可能是上一次会话开的（实际上不会，工作台关了就停） */
    poll();
    startPolling();
    notify(true);
  }

  function close() {
    if (!S.open) { notify(false); return; }
    S.open = false;
    if (S.panel) S.panel.classList.remove('on');
    notify(false);
  }

  function toggle() {
    if (S.open) close(); else open();
    return S.open;
  }

  function init(d) {
    deps.invoke = d.invoke;
    deps.files = d.files;
    deps.newMock = d.newMock || null;
    deps.onState = d.onState || null;
    deps.enableAll = d.enableAll || null;
    collect();
    startPolling();
  }

  window.POLARIS_MOCKPAGE = {
    init: init,
    open: open,
    close: close,
    toggle: toggle,
    refresh: refresh,
    start: startService,
    stop: stopService,
    state: function () { return S; },
    isOpen: function () { return S.open; }
  };
})();
