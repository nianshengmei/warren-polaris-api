/* core.js — DOM 查询、HTML 转义、通用格式化、状态栏/吐司/复制、日期格式化、BINARY/tryJSON。
 * 自原版 relay-devkit core/dom.js + core/http.js 合并移植，改 IIFE 挂 window.POLARIS_CORE。
 * 无依赖。被 json-view.js / app.js 复用。
 * DBX 沙箱内根元素为 #root.pa-root；所有 DOM 查询作用域限定其内，避免污染宿主。
 */
(function () {
  const root = document.getElementById('root') || document;
  const $ = (s, r = root) => r.querySelector(s);
  const $$ = (s, r = root) => [...r.querySelectorAll(s)];
  const uid = () => 'id' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /* el 的第三个参数是**文本**，不是 HTML：一律走 textContent。
     这个页面挂在持有 window.dbxPlugin.invoke 的 iframe 里（读写文件、发任意 HTTP），
     而文本来源很多是别人给的（Postman 导入的 multipart filename、局域网投稿、
     响应正文）。以前这里是 innerHTML，一个 filename="<img onerror=...>" 就能拿到完整
     sidecar 权限。需要真标记（内联 SVG、<br>、高亮后的 JSON）时用 elH，并确保拼进去的
     东西自己已经 esc 过。 */
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = String(text); return n; };
  const elH = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; };
  /* WEBSOCKET 放在最后：它不是 HTTP 方法，但在请求条上占同一个位置（Postman 也这样）。 */
  const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'WEBSOCKET'];
  const bytes = (n) => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(2) + ' MB';
  const ms = (n) => n < 1000 ? Math.round(n) + ' ms' : (n / 1000).toFixed(2) + ' s';
  /* methodColor 返回 CSS 类名（m-GET 等），与原版一致；配色由 app.css 的 .m-* 规则提供。
   * 方法名可能来自别人给的 curl / 导入的 JSON，这里只留 A-Z ——
   * 否则 `-X 'x" onmouseover="…'` 会顺着 class 属性注入。 */
  const methodColor = (m) => {
    const k = String(m || 'GET').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 12);
    return 'm-' + (k || 'GET');
  };
  /* 合法的方法名（渲染 / 发送前都过一遍）：WEBSOCKET 与自定义 HTTP 方法都要能过 */
  const cleanMethod = (m) => {
    const s = String(m == null ? '' : m).trim().toUpperCase();
    return /^[A-Z][A-Z-]{0,15}$/.test(s) ? s : '';
  };

  /* tagColor：来源标签的颜色类名。颜色不落盘 —— 同一个名字（同名同色）在任何机器、
   * 任何人打开都稳定，靠的是这个纯函数而不是文件里存色值。
   * 12 色循环，FNV-1a 让相邻名字（集合1/集合2）也能分开。 */
  const TAG_COLORS = 12;
  function tagColor(name) {
    const s = String(name || '');
    if (!s) return '';
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return 'tg-' + (h % TAG_COLORS);
  }

  /* 统一的小标签节点：色点 + 文字，侧栏/请求条/预览共用一套外观 */
  function tagChip(name, cls) {
    const n = el('span', 'tagchip ' + tagColor(name) + (cls ? ' ' + cls : ''));
    n.textContent = String(name || '');
    n.title = '来源：' + String(name || '');
    return n;
  }

  let statusTimer = null;
  let idleMsg = '就绪 · DBX 沙箱：仅可访问 manifest 声明的 host.network 目标源';
  function setStatus(msg, kind) {
    const m = $('#statusMsg'); if (!m) return;
    m.textContent = msg; m.className = 'msg' + (kind ? ' ' + kind : '');
    clearTimeout(statusTimer);
    if (kind) statusTimer = setTimeout(() => { m.className = 'msg'; m.textContent = idleMsg; }, 4500);
  }
  function setIdleMsg(s) { idleMsg = s; }

  /* toast 只收**纯文本**：调用方里有不少把文件名、错误信息、URL 拼进来的地方，
     那些都可能来自别人（导入的文件、局域网投稿、服务端返回）。要粗体/图标就直接用
     ✓ ⚠ 这些字符，不要拼 HTML。 */
  function toast(text) {
    const t = $('#toast'); if (!t) return;
    t.textContent = String(text == null ? '' : text);
    t.classList.add('show'); clearTimeout(t._t);
    t._t = setTimeout(() => t.classList.remove('show'), 1500);
  }
  async function copy(text, label) {
    try { await navigator.clipboard.writeText(text); }
    catch (e) {
      const ta = el('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch (_) {}
      ta.remove();
    }
    toast((label || '已复制') + ' ✓');
  }

  function fmtDate(d) {
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }

  /* http.js 合并 */
  const BINARY = /^(image|audio|video|font)\/|application\/(octet-stream|pdf|zip|x-)/i;
  function tryJSON(text) { try { return { ok: true, value: JSON.parse(text) }; } catch (e) { return { ok: false }; } }

  window.POLARIS_CORE = { $, $$, uid, esc, el, elH, METHODS, bytes, ms, methodColor, cleanMethod, tagColor, tagChip, setStatus, setIdleMsg, toast, copy, fmtDate, BINARY, tryJSON };
})();
