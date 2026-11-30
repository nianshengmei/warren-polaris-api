/* mock-routes.js — 把已挂载的 .http.mock 汇总成一张路由表。
 *
 * 纯逻辑，无 DOM。IIFE 挂 window.POLARIS_MOCK，Node 可直接 require 做单测。
 *
 * 一条硬边界：路由表只从**映射里登记的** .http.mock 生成，不扫任何目录。
 * 与侧栏「只认 wpa-workspace.json」是同一条口径。
 *
 * 冲突处理沿用既有性格（见 renderConflictHint / 生成 .http 只追加）：
 * 冲突两边都不挂，把选择权交还用户，绝不静默取其一。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;

  var MOCK_EXT_RE = /\.(?:http|rest)\.mock$/i;

  function isMockPath(p) {
    return MOCK_EXT_RE.test(String(p || '').trim());
  }

  /* 与 ui/http-file.js 的 mockPathOf 保持一致；这里重写一份是为了
   * mock-routes 能被单独 require 测试，不依赖 http-file 的加载顺序。 */
  function pathOf(url) {
    var u = String(url == null ? '' : url).trim();
    u = u.replace(/^[a-zA-Z][a-zA-Z0-9+.\-]*:\/\/[^\/?#]*/, '');
    u = u.replace(/^\{\{[^}]*\}\}/, '');
    u = u.replace(/[?#][\s\S]*$/, '');
    if (!u) return '/';
    if (u.charAt(0) !== '/') u = '/' + u;
    if (u.length > 1) u = u.replace(/\/+$/, '');
    return u;
  }

  function routeKey(method, path) {
    return String(method || 'GET').toUpperCase() + ' ' + pathOf(path);
  }

  /* 解析后的一条 route → 下发给 sidecar 的形状。
   * vars 是文件级变量：sidecar 求值 {{name}} 时用，缺了响应体里就留着原样。 */
  function toWire(route, fileName, fileVars) {
    return {
      method: String(route.method || 'GET').toUpperCase(),
      path: route.path || pathOf(route.url),
      status: route.status || 200,
      delay: route.delay || 0,
      headers: (route.headers || []).map(function (h) { return { k: h.k, v: h.v }; }),
      body: route.body || '',
      vars: fileVars || {},
      interfaceId: route.interfaceId || '',
      disabled: !!route.disabled,
      source: fileName || ''
    };
  }

  /* files: [{ path, name, doc }]，doc 是 parseHttpFile(text, {mode:'mock'}) 的结果
   * 返回 {
   *   routes     下发给 sidecar（无冲突 + 启用 + collection 未关）
   *   all        全部路由（管理页展示用，带 conflicting / collectionDisabled）
   *   conflicts  [{ key, items:[{source,line,title,method,path}] }]
   *   stats      { collections, routes, enabled, conflicts }
   * }
   */
  function build(files) {
    var all = [];
    var conflicts = [];
    var collections = [];
    var i, j;

    files = files || [];
    for (i = 0; i < files.length; i++) {
      var f = files[i];
      if (!f || !f.doc || !isMockPath(f.path)) continue;
      var doc = f.doc;
      var name = f.name || String(f.path || '').split(/[\\/]/).pop();
      var collOff = !!doc.disabled;
      var routes = doc.routes || doc.requests || [];

      collections.push({
        path: f.path,
        name: name,
        disabled: collOff,
        total: routes.length,
        enabled: routes.filter(function (r) { return !r.disabled; }).length,
        fileId: doc.fileId || '',
        warnings: (doc.warnings || []).length
      });

      for (j = 0; j < routes.length; j++) {
        var r = routes[j];
        var wire = toWire(r, name, doc.fileVars);
        wire.filePath = f.path;
        wire.line = r.line;
        wire.title = r.title || r.name || '';
        wire.collectionDisabled = collOff;
        wire.conflicting = false;
        all.push(wire);
      }
    }

    /* 冲突：按 routeKey 分组，组内 >= 2 即冲突（同文件、跨文件一视同仁）。
     * 备注：一个文件里同一路径出现两次，往往就是复制段落忘了改，最容易漏。 */
    var groups = {};
    for (i = 0; i < all.length; i++) {
      var k = routeKey(all[i].method, all[i].path);
      all[i].key = k;
      (groups[k] || (groups[k] = [])).push(all[i]);
    }
    Object.keys(groups).forEach(function (k) {
      var g = groups[k];
      if (g.length < 2) return;
      g.forEach(function (x) { x.conflicting = true; });
      conflicts.push({
        key: k,
        items: g.map(function (x) {
          return {
            source: x.source, line: x.line, title: x.title,
            method: x.method, path: x.path, filePath: x.filePath
          };
        })
      });
    });

    /* 下发给 sidecar 的是「无冲突」的全部路由，**包括 disabled 的**。
     * 这点很关键：把关掉的路由也发过去，访问时才能回 `reason:"disabled"`
     * 而不是 `no-route`——前者是「我故意关的」，后者是「你路径写错了」，
     * 混在一起会让前端白排查半天。
     * collection 关闭时，它下面的路由一律按 disabled 下发。 */
    var wire = [];
    for (i = 0; i < all.length; i++) {
      if (all[i].conflicting) continue;
      var one = {};
      for (var key in all[i]) {
        if (Object.prototype.hasOwnProperty.call(all[i], key)) one[key] = all[i][key];
      }
      if (one.collectionDisabled) one.disabled = true;
      wire.push(one);
    }

    var liveCount = all.filter(function (x) {
      return !x.disabled && !x.conflicting && !x.collectionDisabled;
    }).length;

    return {
      routes: wire,
      all: all,
      collections: collections,
      conflicts: conflicts,
      stats: {
        collections: collections.length,
        routes: all.length,
        enabled: liveCount,
        conflicts: conflicts.length
      }
    };
  }

  var api = {
    isMockPath: isMockPath,
    pathOf: pathOf,
    routeKey: routeKey,
    toWire: toWire,
    build: build,
    EXT_RE: MOCK_EXT_RE
  };
  root.POLARIS_MOCK = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
