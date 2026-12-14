/* verify-ui/check-dup-save.mjs — 自动保存时把重复的 @interface_id 改掉
 *
 * 跑：先起 dev-server（HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-dup-save.mjs
 *
 * 用户 2026-12-14 的第二个诉求：复制粘贴 .http 时，自动保存要校验身份行。
 * 这里用真文件 + 真编辑器验：
 *   ① 打开一个「两段同 id」的文件，读盘不改内容（一个字节都不动）；
 *   ② 保存一次 → 后出现的那段换新 id，第一段保持原值，其它行一字不变；
 *   ③ 连按两次保存 → 文件不再变化（幂等，不会每次保存都换 id）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const FILE = path.join(WORK, 'dup-save.http');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const alive = await fetch(BASE + '/').then(() => true).catch(() => false);
if (!alive) {
  console.error('dev-server 没起来。先跑：HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs');
  process.exit(2);
}

const ORIGINAL = [
  '# 复制粘贴出来的文件',
  '# @file_id dupfile1',
  '',
  '### 清空接口',
  '# @name 清空接口',
  '# @interface_id login001',
  'POST http://127.0.0.1:8899/api/echo',
  'Content-Type: application/json',
  '',
  '{"a":1}',
  '',
  '### 白名单',
  '# @name 白名单',
  '# @interface_id login001',
  'POST http://127.0.0.1:8899/api/echo',
  'Content-Type: application/json',
  '',
  '{"b":2}',
  ''
].join('\n');
fs.writeFileSync(FILE, ORIGINAL, 'utf8');

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
await page.waitForFunction(() => !!window.POLARIS_EDITOR && !!window.POLARIS_IDENTITY, null, { timeout: 15000 });

/* ---------- 1. 打开文件：读盘不改内容 ---------- */
console.log('\n[打开]');
const opened = await page.evaluate(async (p) => {
  const ok = await window.POLARIS_EDITOR.openPath(p);
  await new Promise((r) => setTimeout(r, 600));
  const S = window.POLARIS_EDITOR.state;
  return {
    ok: !!ok,
    isOpen: window.POLARIS_EDITOR.state ? true : false,
    text: S.text,
    dirty: !!S.dirty,
    path: S.path
  };
}, FILE);

check('文件在编辑器里打开了', opened.ok !== false && opened.path === FILE, { ok: opened.ok, path: opened.path });
check('打开时一个字都不改（读盘不能替用户动文件）', opened.text === ORIGINAL, { same: opened.text === ORIGINAL, dirty: opened.dirty });

/* ---------- 2. 保存一次：后出现的换新，第一段保持 ---------- */
console.log('\n[保存]');
const saved = await page.evaluate(async () => {
  await window.POLARIS_EDITOR.save();
  await new Promise((r) => setTimeout(r, 500));
  const S = window.POLARIS_EDITOR.state;
  return { text: S.text };
});

const onDisk = fs.readFileSync(FILE, 'utf8');
const ids = [...onDisk.matchAll(/^[ \t]*#\s*@interface[_-]id[ \t]+([^\s]+)/gim)].map((m) => m[1]);

check('两段身份都在', ids.length === 2, ids);
check('第一个保持 login001', ids[0] === 'login001', ids[0]);
check('第二个被换成新的 8 位值', /^[0-9a-z]{8}$/.test(ids[1]) && ids[1] !== 'login001', ids[1]);
check('编辑器里的文本与磁盘一致（不回写的话下次保存又写回旧的）', saved.text === onDisk, {
  editorLen: saved.text.length, diskLen: onDisk.length
});

/* 除了那一行 id，其余字节必须一模一样 */
const strip = (t) => t.replace(/^([ \t]*#\s*@interface[_-]id[ \t]+)[^\s]+/gim, '$1__ID__');
check('除 id 值外，其它行一个字节都没动', strip(onDisk) === strip(ORIGINAL), {
  disk: strip(onDisk).slice(0, 60), orig: strip(ORIGINAL).slice(0, 60)
});
check('行数没变', onDisk.split('\n').length === ORIGINAL.split('\n').length, onDisk.split('\n').length);

/* ---------- 3. 再保存一次：幂等 ---------- */
console.log('\n[幂等]');
await page.evaluate(async () => { await window.POLARIS_EDITOR.save(); await new Promise((r) => setTimeout(r, 400)); });
const again = fs.readFileSync(FILE, 'utf8');
check('连按两次保存，文件不再变化（不会每次换一个 id）', again === onDisk, {
  before: sha(onDisk), after: sha(again)
});

/* ---------- 4. 解析侧也跟着干净了 ---------- */
const after = await page.evaluate((text) => {
  const p = window.POLARIS_HTTP.parseHttpFile(text, { fileName: 'dup-save.http', path: '/x' });
  return { warnings: p.warnings, ids: p.requests.map((r) => r.interfaceId) };
}, again);
check('修好之后解析不再报重复', after.warnings.length === 0, after.warnings);
check('两段身份已经不同', new Set(after.ids).size === 2, after.ids);

check('全程没有脚本报错', errs.length === 0, errs.slice(0, 3));

await browser.close();
fs.rmSync(FILE, { force: true });
console.log('\n' + pass + ' 项通过，' + fail + ' 项失败');
process.exit(fail ? 1 : 0);
