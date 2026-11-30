/* mock-tutorial.js — 「?」弹层里的教程内容。
 *
 * 纯数据，无 DOM。IIFE 挂 window.POLARIS_MOCK_TUTORIAL。
 *
 * 两个刻意的设计：
 *   1. 教程是「可执行」的：每段 code 都能被 tools 里的插入按钮直接追加到文件末尾，
 *      只给「复制」等于让新手自己算空行、自己编 @interface_id，一步错就卡住。
 *   2. 每段 code 必须能通过真实解析器 —— tools/verify.mjs 里有一条断言遍历 allCode()。
 *      教程教错了比没有教程更糟，这条断言就是为了防「改了语法忘了改文案」。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;

  /* ---------------- .http.mock 浮层里的教程 ---------------- */
  var FILE_STEPS = [
    {
      id: 'shape',
      title: '一个文件就是一套接口',
      html:
        '<p>一个 <code>.http.mock</code> 就是一个 collection（一套接口），里面每个 <code>###</code> 段是一条 mock 路由。</p>' +
        '<p>语法和 <code>.http</code> 完全一样，只有一处不同：<b>空行之后写的是「返回什么」，不是「请求什么」</b>。</p>' +
        '<ul><li>第一行 <code># @file_id</code> 是文件身份，新建时自动生成</li>' +
        '<li><code>### 后面的字</code> 是这条接口的名字</li>' +
        '<li><code># @interface_id</code> 是接口身份，访问日志按它归档</li></ul>',
      code:
        '# @file_id mock0001\n' +
        '# 用户服务 mock\n' +
        '\n' +
        '### 用户列表\n' +
        '# @interface_id list0001\n' +
        'GET /v1/users\n' +
        'Content-Type: application/json\n' +
        '\n' +
        '{"code":0,"data":[]}\n'
    },
    {
      id: 'directives',
      title: '改状态码和延迟',
      html:
        '<p>两个指令，写在段内任意位置：</p>' +
        '<ul><li><code># @status 201</code> 改状态码（默认 200，越界会降级并提示）</li>' +
        '<li><code># @delay 800</code> 延迟多少毫秒返回（默认 0，上限 30000）</li></ul>' +
        '<p><code># @delay</code> 常用来试前端的 loading 骨架屏；<code># @status 401</code> 用来试未登录分支——' +
        '真实接口很难造这种错，mock 很容易。</p>',
      code:
        '### 创建用户（慢一点，看骨架屏）\n' +
        '# @interface_id create001\n' +
        '# @status 201\n' +
        '# @delay 800\n' +
        'POST /v1/users\n' +
        'Content-Type: application/json\n' +
        '\n' +
        '{"code":0,"data":{"id":"{{$guid}}"}}\n'
    },
    {
      id: 'params',
      title: '路径里的变量会回填',
      html:
        '<p>路径里写 <code>{{id}}</code>（或 <code>:id</code>），它会匹配任意一段，并把抓到的值回填到响应体里同样名字的占位符。</p>' +
        '<p>所以 <code>/v1/users/u_1001</code> 这个请求，返回体里的 <code>{{id}}</code> 就是 <code>u_1001</code>，不用为每个用户各写一条 mock。</p>' +
        '<p>另外四个内置变量每次请求都会重新求值：<code>{{$guid}}</code> <code>{{$timestamp}}</code> ' +
        '<code>{{$randomInt}}</code> <code>{{$datetimeIso}}</code>。</p>',
      code:
        '### 用户详情\n' +
        '# @interface_id detail001\n' +
        'GET /v1/users/{{id}}\n' +
        'Content-Type: application/json\n' +
        '\n' +
        '{"code":0,"data":{"id":"{{id}}","name":"张三","createdAt":"{{$datetimeIso}}"}}\n'
    },
    {
      id: 'switches',
      title: '三层开关，都写在文件里',
      html:
        '<p>开关不是存在设置里，就是文件里的一行注释，所以它跟着仓库走——同事拉下来看到的是同一个状态。</p>' +
        '<ul><li><b>接口</b>：段内写 <code># @disabled</code></li>' +
        '<li><b>整个 collection</b>：写在第一个 <code>###</code> 之前</li>' +
        '<li><b>全局</b>：管理页的总开关，关掉就是停监听、端口释放</li></ul>' +
        '<p>关掉不等于删除：被关掉的路由访问时返回 404 且 <code>reason</code> 是 <code>disabled</code>，' +
        '一眼能看出「是故意关的」而不是「路径写错」。</p>',
      code:
        '# @disabled\n' +
        '# 这一行在第一个 ### 之前 = 整个文件暂时不对外\n' +
        '\n' +
        '### 临时关掉的接口\n' +
        '# @interface_id off00001\n' +
        '# @disabled\n' +
        'GET /v1/experimental\n' +
        '\n' +
        '{"code":1,"msg":"not ready"}\n'
    },
    {
      id: 'export',
      insert: false,   // 这是「生成出来长什么样」的示意，不是可插入的 mock 段落
      title: '变成一份能发出去的 .http',
      html:
        '<p>接口调通之后，把它转成普通 <code>.http</code> 就能给同事、进 git、当文档用。</p>' +
        '<p>点工具栏的 <b>→ 生成 .http</b>：已有同名文件就<b>追加</b>，段名带 <code>[mock]</code> 前缀，<b>绝不覆盖</b>你写过的请求。</p>' +
        '<p>请求行里的 host 会写成 <code>{{mockBase}}</code>，文件头补一行 <code>@mockBase = http://127.0.0.1:8787</code>，' +
        '同事改这一行就能指向你自己的机器。</p>',
      code:
        '# 生成出来的样子（节选）\n' +
        '@mockBase = http://127.0.0.1:8787\n' +
        '\n' +
        '### [mock] 用户详情\n' +
        'GET {{mockBase}}/v1/users/{{id}}\n' +
        'Accept: application/json\n'
    }
  ];

  /* ---------------- MOCK 管理页里的教程 ---------------- */
  var PANEL_STEPS = [
    {
      id: 'lan',
      title: '让同事连上你的机器',
      html:
        '<p>默认只监听 <code>127.0.0.1</code>，只有自己能访问。要给同事或手机用，打开「允许局域网访问」。</p>' +
        '<ul><li>打开后绑 <code>0.0.0.0</code>，页面会列出本机各网卡 IP，点一下复制</li>' +
        '<li>同事的地址就是 <code>http://你的IP:8787</code></li>' +
        '<li>首次开启 Windows / macOS 可能弹防火墙授权，要允许</li></ul>' +
        '<p><b>注意</b>：mock 返回的是你自己写的假数据，网上没有鉴权，别在公共 WiFi 下长期开着。</p>',
      code: ''
    },
    {
      id: 'reason',
      insert: false,   // 这是 404 返回体示例，不是 mock 语法
      title: '404 分两种，别白排查',
      html:
        '<p>访问不到时看返回体里的 <code>reason</code>：</p>' +
        '<ul><li><code>no-route</code>：没有这条路由，通常是路径写错。返回体里会带 <code>candidates</code> 提示最接近的几条</li>' +
        '<li><code>disabled</code>：路由存在，但被 <code># @disabled</code> 关掉了</li></ul>' +
        '<p>日志里未命中也会记一条——排查时最想知道的是「前端到底打过来没有」，这个比命中记录更有用。</p>',
      code:
        '{\n' +
        '  "mock": "miss",\n' +
        '  "method": "GET",\n' +
        '  "path": "/v1/user",\n' +
        '  "reason": "no-route",\n' +
        '  "candidates": ["GET /v1/users/{{id}}", "GET /v1/users"]\n' +
        '}\n'
    },
    {
      id: 'conflict',
      title: '冲突为什么两边都不挂',
      html:
        '<p>两条路由方法相同、归一化后的路径也相同，就是冲突。这时<b>两边都不注册</b>，而不是「后写的赢」。</p>' +
        '<p>理由：静默覆盖会让你打了半天，结果打到另一个文件的路由上去，还查不出原因。' +
        '冲突会在保存时行内标红，跨文件冲突直接弹窗列双方，选改路径或关掉其中一个。</p>' +
        '<p>归一化规则：<code>{{baseUrl}}</code> 前缀、<code>http://host</code>、查询串、末尾斜杠都不算差异。</p>',
      code: ''
    },
    {
      id: 'log',
      title: '日志只记六列',
      html:
        '<p>只记时间、IP、方法、路径、接口 id、状态码和耗时，<b>不存请求体和响应体</b>，也不落盘之外的任何地方。</p>' +
        '<p>保留最近 200 条，重启清零。这是「谁在什么时候打了哪条」，和「调用结果历史」是两回事——' +
        '后者存响应体快照，用来回看某次真实返回。</p>',
      code: ''
    }
  ];

  function allCode() {
    var out = [];
    FILE_STEPS.concat(PANEL_STEPS).forEach(function (s) {
      if (s.code) out.push({ id: s.id, code: s.code });
    });
    return out;
  }

  var api = {
    file: FILE_STEPS,
    panel: PANEL_STEPS,
    forMode: function (mode) { return String(mode) === 'panel' ? PANEL_STEPS : FILE_STEPS; },
    allCode: allCode
  };
  root.POLARIS_MOCK_TUTORIAL = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
