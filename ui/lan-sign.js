/* lan-sign.js — 局域网分享的签名、验签、防重放、配对封装。
 *
 * 这一层只做「给定字节 → 签名字节」和「给定字节 + 签名 → 是/否」，不碰网络、不碰文件。
 *
 * 三条不能破的约定（破了会让签名体系形同虚设）：
 *   1. **canonical 必须逐字节可复现**。键排序、分隔符、空值写法全都写死在这里，
 *      客户端和服务端各算一遍必须得到同一个字符串。任何一处"顺手美化"都会导致全量验签失败。
 *   2. **签名覆盖 body 的 hash，不是 body 本身**。这样大 body 不用塞进 canonical，
 *      而 sha256 的抗碰撞保证"改了 body 就对不上"。
 *   3. **验证名单时必须用「本地已信任的公钥」，不能用名单里自带的那个**。
 *      否则攻击者换公钥 + 重签就能通过 —— 这是最容易写错的一行。
 */
(function () {
  var root = typeof window !== 'undefined' ? window : globalThis;

  var NONCE_TTL = 300000;      /* 5 分钟，比时钟窗口 120s 宽，防止边界重放 */
  var NONCE_MAX = 5000;
  var CLOCK_SKEW = 120000;     /* 2 分钟 */
  var SALT_LEN = 16;
  var IV_LEN = 12;
  var KDF_ITER = 200000;
  /* 配对容器里的 iterations 是对方给的，PBKDF2 的代价完全由它决定：
     传 10^9 就是一次点击卡死几分钟。只接受这个区间内的值。 */
  var KDF_MIN = 50000;
  var KDF_MAX = 1000000;
  var HKDF_INFO = 'wpa-share-v1';

  function pickCrypto(c) {
    var C = c || root.crypto;
    if (!C || !C.subtle) throw new Error('E_NO_SUBTLE: 当前环境没有 WebCrypto');
    return C;
  }

  function enc(s) { return new TextEncoder().encode(String(s)); }

  function b64(bytes) {
    var arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    var s = '';
    for (var i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
    if (typeof btoa === 'function') return btoa(s);
    return Buffer.from(arr).toString('base64');
  }

  function unb64(text) {
    if (typeof atob === 'function') {
      var bin = atob(text);
      var out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(text, 'base64'));
  }

  async function sha256Hex(bytes, C) {
    var d = await C.subtle.digest('SHA-256', bytes);
    var a = new Uint8Array(d), s = '';
    for (var i = 0; i < a.length; i++) s += ('0' + a[i].toString(16)).slice(-2);
    return s;
  }

  /* ---------- canonical ---------- */

  /**
   * query 规范形：键字典序、两边都 encodeURIComponent、空值跳过、用 & 连。
   * 传对象（推荐）或已排序的 [[k,v]] 数组。
   */
  function canonicalQuery(q) {
    if (!q) return '';
    var pairs = [];
    if (Array.isArray(q)) {
      for (var i = 0; i < q.length; i++) pairs.push([String(q[i][0]), String(q[i][1])]);
    } else {
      for (var k in q) {
        if (!Object.prototype.hasOwnProperty.call(q, k)) continue;
        if (q[k] === undefined || q[k] === null) continue;
        pairs.push([String(k), String(q[k])]);
      }
    }
    pairs.sort(function (a, b) {
      if (a[0] < b[0]) return -1;
      if (a[0] > b[0]) return 1;
      return a[1] < b[1] ? -1 : (a[1] > b[1] ? 1 : 0);
    });
    var out = [];
    for (var j = 0; j < pairs.length; j++) {
      out.push(encodeURIComponent(pairs[j][0]) + '=' + encodeURIComponent(pairs[j][1]));
    }
    return out.join('&');
  }

  /**
   * 待签字符串。字段顺序写死，不要调整：
   *   METHOD \n path \n query \n user \n ts \n nonce \n sha256hex(body)
   */
  async function canonicalRequest(p, c) {
    var C = pickCrypto(c);
    /* 调用方一直传的是 `body`（明文串），而这里原先只认 `bodyBytes`。结果每个请求
       都对空串算 sha256 —— 签名照样能验过，但正文可以随便换。两个名字都收，
       `bodyBytes` 优先。这个字段名对不上曾经让整套签名形同虚设，测试里钉死了。 */
    var bodyBytes = p.bodyBytes;
    if (bodyBytes === undefined || bodyBytes === null) bodyBytes = p.body;
    if (bodyBytes === undefined || bodyBytes === null) bodyBytes = new Uint8Array(0);
    if (typeof bodyBytes === 'string') bodyBytes = enc(bodyBytes);
    var bodyHash = await sha256Hex(bodyBytes, C);
    return [
      String(p.method || 'GET').toUpperCase(),
      String(p.path || '/'),
      canonicalQuery(p.query),
      String(p.user || ''),
      String(p.ts === undefined ? '' : p.ts),
      String(p.nonce || ''),
      bodyHash
    ].join('\n');
  }

  /* ---------- 请求签名 ---------- */

  async function signRequest(privateKey, p, c) {
    var C = pickCrypto(c);
    var canonical = await canonicalRequest(p, C);
    var sig = await C.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc(canonical));
    return b64(new Uint8Array(sig));
  }

  /**
   * 验签。publicJwk 必须是**从本地已信任的来源**拿到的，不要传请求里自带的。
   * @returns {Promise<boolean>}
   */
  async function verifyRequest(publicJwk, p, sigB64, c) {
    var C = pickCrypto(c);
    var key;
    try {
      key = await C.subtle.importKey('jwk', publicJwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    } catch (e) {
      return false;   /* 公钥本身不合法 = 验不过，不要抛 */
    }
    var canonical = await canonicalRequest(p, C);
    try {
      return await C.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64(sigB64), enc(canonical));
    } catch (e) {
      return false;   /* 签名 base64 坏掉也是验不过 */
    }
  }

  /* ---------- 对象签名（名单 / 快照元数据） ---------- */

  /**
   * 稳定 JSON：键字典序、无空白、数组保序、只允许 JSON 类型的值。
   * 不用 JSON.stringify(obj, keys) —— 那只在顶层排序，嵌套对象不排。
   */
  function canonicalJson(v) {
    if (v === null) return 'null';
    var t = typeof v;
    if (t === 'boolean') return v ? 'true' : 'false';
    if (t === 'string') return JSON.stringify(v);
    if (t === 'number') {
      if (!isFinite(v)) throw new Error('E_BAD_JSON: 不接受 NaN / Infinity');
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) {
      var items = [];
      for (var i = 0; i < v.length; i++) items.push(canonicalJson(v[i]));
      return '[' + items.join(',') + ']';
    }
    if (t === 'object') {
      var keys = Object.keys(v).sort();
      var parts = [];
      for (var j = 0; j < keys.length; j++) {
        if (v[keys[j]] === undefined) continue;
        parts.push(JSON.stringify(keys[j]) + ':' + canonicalJson(v[keys[j]]));
      }
      return '{' + parts.join(',') + '}';
    }
    throw new Error('E_BAD_JSON: 不支持的类型 ' + t);
  }

  /* 签名一个对象：把 sig 字段摘掉再算 canonical（sig 不能包含自己）。 */
  async function signJson(privateKey, obj, c) {
    var C = pickCrypto(c);
    var body = {};
    for (var k in obj) if (k !== 'sig' && Object.prototype.hasOwnProperty.call(obj, k)) body[k] = obj[k];
    var sig = await C.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, enc(canonicalJson(body)));
    return b64(new Uint8Array(sig));
  }

  /**
   * 验对象签名。
   * @param publicJwk 本地已信任的公钥（见文件头第 3 条）
   */
  async function verifyJson(publicJwk, obj, sigB64, c) {
    if (!obj || !sigB64) return false;
    var C = pickCrypto(c);
    var key;
    try {
      key = await C.subtle.importKey('jwk', publicJwk,
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    } catch (e) { return false; }
    var body = {};
    for (var k in obj) if (k !== 'sig' && Object.prototype.hasOwnProperty.call(obj, k)) body[k] = obj[k];
    try {
      return await C.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64(sigB64), enc(canonicalJson(body)));
    } catch (e) { return false; }
  }

  /* ---------- 防重放 ---------- */

  /**
   * 时钟窗口 + nonce 去重。nonce 只记"见过"，不记是谁的 —— 签名已经把身份绑住了。
   * @returns {{ok:boolean, code?:string, skew?:number}}
   */
  function createNonceCache(opts) {
    opts = opts || {};
    var ttl = opts.ttl || NONCE_TTL;
    var max = opts.max || NONCE_MAX;
    var map = new Map();

    function sweep(now) {
      var it = map.keys(), drop = [];
      while (true) {
        var r = it.next();
        if (r.done) break;
        if (now - map.get(r.value) > ttl) drop.push(r.value);
        else break;                       /* Map 保持插入序，第一条没过期后面都没过期 */
      }
      for (var i = 0; i < drop.length; i++) map.delete(drop[i]);
    }

    return {
      /**
       * @param nonce 请求里的 X-WPA-Nonce
       * @param ts    请求里的 X-WPA-Ts（毫秒）
       * @param now   服务端时间（测试可注入）
       */
      check: function (nonce, ts, now) {
        var t = now || Date.now();
        var n = String(ts === undefined ? '' : ts);
        if (!/^\d{10,16}$/.test(n)) return { ok: false, code: 'E_CLOCK' };
        var d = t - Number(n);
        if (d > CLOCK_SKEW || d < -CLOCK_SKEW) {
          return { ok: false, code: 'E_CLOCK', skew: d };
        }
        var key = String(nonce || '');
        if (key.length < 8) return { ok: false, code: 'E_REPLAY' };
        var seen = map.get(key);
        /* 只有「ttl 之内见过」才算重放。超过 ttl 的记录已经拦不住任何东西
           （ts 窗口 120s 早把它挡在外面了），放行并刷新时间。
           注意必须先 delete 再 set：Map.set 对已存在的键不改变插入顺序，
           不删就会让"第一条最旧"的假设失效，sweep 会提前停。 */
        if (seen !== undefined && t - seen <= ttl) return { ok: false, code: 'E_REPLAY' };
        if (seen !== undefined) map.delete(key);
        map.set(key, t);
        if (map.size > max) {
          sweep(t);
          /* 极端情况下（5 分钟内 5000 个请求）直接丢最早的，宁可误拒不可漏放 */
          while (map.size > max) {
            var first = map.keys().next();
            if (first.done) break;
            map.delete(first.value);
          }
        }
        return { ok: true };
      },
      size: function () { return map.size; },
      reset: function () { map.clear(); }
    };
  }

  /* ---------- 配对：口令派生 + 封装 ---------- */

  async function pairKey(pass, saltBytes, iter, c) {
    var C = pickCrypto(c);
    var base = await C.subtle.importKey('raw', enc(pass), 'PBKDF2', false, ['deriveBits']);
    var bits = await C.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations: iter || KDF_ITER, hash: 'SHA-256' }, base, 256);
    return new Uint8Array(bits);
  }

  /** iterations 来自对方，必须夹在区间里：10^9 次 PBKDF2 能把界面卡死几分钟。 */
  function safeIter(v) {
    var n = Number(v);
    if (!isFinite(n) || n < KDF_MIN || n > KDF_MAX) {
      throw new Error('E_BAD_SEALED: 配对数据的迭代次数超出允许范围');
    }
    return Math.floor(n);
  }

  async function sealWithKey(keyBytes, plaintext, c) {
    var C = pickCrypto(c);
    var iv = new Uint8Array(IV_LEN);
    C.getRandomValues(iv);
    var key = await C.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
    var ct = await C.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, enc(plaintext));
    return { iv: b64(iv), ct: b64(new Uint8Array(ct)) };
  }

  async function openWithKey(keyBytes, sealed, c) {
    var C = pickCrypto(c);
    var key = await C.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
    var plain = await C.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.ct));
    return new TextDecoder().decode(plain);
  }

  /**
   * 配对握手：把名单封在口令派生的密钥里。
   * 接收方「解得开」这一个动作，同时证明了口令对、且拿到的公钥没被掉包。
   */
  /**
   * 把「名单 + token」封进口令派生的密钥里。
   *
   * keep 传旧的 {salt, iterations} 就复用同一份盐 —— **新成员加入时必须这样**：
   * 内容密钥 K 也是从这份盐派生的，换盐等于换 K，之前所有版本正文立刻全解不开。
   */
  async function sealPair(pass, plaintext, c, keep) {
    var C = pickCrypto(c);
    var salt = keep && keep.salt ? unb64(keep.salt) : new Uint8Array(SALT_LEN);
    if (!(keep && keep.salt)) C.getRandomValues(salt);
    var iter = (keep && keep.iterations) ? safeIter(keep.iterations) : KDF_ITER;
    var key = await pairKey(pass, salt, iter, C);
    var sealed = await sealWithKey(key, plaintext, C);
    return { salt: b64(salt), iv: sealed.iv, ct: sealed.ct, iterations: iter };
  }

  /** 解不开就抛 E_BAD_PASS —— 不要区分"口令错"和"数据坏"，两者对用户是同一件事。 */
  async function openPair(pass, box, c) {
    var C = pickCrypto(c);
    if (!box || !box.salt || !box.ct) throw new Error('E_BAD_SEALED: 配对数据不完整');
    var key = await pairKey(pass, unb64(box.salt), safeIter(box.iterations || KDF_ITER), C);
    try {
      return await openWithKey(key, box, C);
    } catch (e) {
      throw new Error('E_BAD_PASS: 口令不对，或分享信息已失效');
    }
  }

  /* ---------- 内容加密 ---------- */

  /** K' = HKDF(K, 'wpa-share-v1')。分开派生，避免同一把密钥既封名单又加密正文。 */
  async function contentKey(pairKeyBytes, c) {
    var C = pickCrypto(c);
    var base = await C.subtle.importKey('raw', pairKeyBytes, 'HKDF', false, ['deriveBits']);
    var bits = await C.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc(HKDF_INFO) }, base, 256);
    return new Uint8Array(bits);
  }

  async function encryptBody(keyBytes, text, c) {
    return sealWithKey(keyBytes, text, c);
  }

  async function decryptBody(keyBytes, box, c) {
    return openWithKey(keyBytes, box, c);
  }

  var api = {
    NONCE_TTL: NONCE_TTL,
    CLOCK_SKEW: CLOCK_SKEW,
    KDF_ITER: KDF_ITER,
    KDF_MIN: KDF_MIN,
    KDF_MAX: KDF_MAX,
    canonicalQuery: canonicalQuery,
    canonicalRequest: canonicalRequest,
    canonicalJson: canonicalJson,
    signRequest: signRequest,
    verifyRequest: verifyRequest,
    signJson: signJson,
    verifyJson: verifyJson,
    createNonceCache: createNonceCache,
    pairKey: pairKey,
    sealPair: sealPair,
    openPair: openPair,
    contentKey: contentKey,
    encryptBody: encryptBody,
    decryptBody: decryptBody,
    _b64: b64,
    _unb64: unb64,
    _sha256Hex: sha256Hex
  };

  root.POLARIS_LAN_SIGN = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})();
