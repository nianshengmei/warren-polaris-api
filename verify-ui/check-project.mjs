/* verify-ui/check-project.mjs — 侧栏「项目」：新建 / 手动关联 / 导入 / 换色 / 删除
 *
 * 跑：先起 dev-server（HOST=127.0.0.1 PORT=8899 node dev/dev-server.mjs），
 *     再 node verify-ui/check-project.mjs
 *
 * 用户 2026-12-21 的诉求：第一层既可以是 .http 也可以是项目；项目 = 磁盘上一个
 * 文件夹，里面挂多个 .http；项目登记写进 wpa-workspace.json；每项目一色可切换。
 * 新建项目只建空文件夹，之后一条条手动关联；导入项目才自动关联文件夹下所有 .http。
 * 真 Chrome + 真文件 + 真映射，逐项验：
 *   ① 第一层 .http / 文件夹 / 项目并存，项目有独立配色；
 *   ② 新建项目真建目录、写映射、空项目计数为 0；
 *   ③ 手动关联走系统选择器与「没有对话框时填路径」两条链路，不重复渲染；
 *   ④ 换色写回 json 且色条跟着变；折叠状态落盘；
 *   ⑤ 导入项目递归扫目录自动全挂（含子目录），且不动磁盘文件；
 *   ⑥ 删除项目只摘登记，文件退回根，磁盘一个字节都不删。
 */
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { WORK, CHROME } from './_env.mjs';

const BASE = 'http://127.0.0.1:8899';
const MAP = path.join(WORK, 'wpa-workspace.json');
const ROOT_HTTP = path.join(WORK, 'proj-root.http');
const FOLDER_HTTP = path.join(WORK, 'proj-folder.http');
const NEWDIR = path.join(WORK, '验收项目');
const NEW_A = path.join(NEWDIR, 'a.http');
const NEW_B = path.join(NEWDIR, 'b.http');
const IMPDIR = path.join(WORK, 'proj-import');
const IMP_A = path.join(IMPDIR, 'a.http');
const IMP_B = path.join(IMPDIR, 'b.http');
const IMP_C = path.join(IMPDIR, 'sub', 'c.http');

const httpText = (name, url) => [
  '# 项目验收', '# @file_id ' + name, '',
  '### ' + name, '# @interface_id ' + name,
  'GET ' + url, ''
].join('\n');
const TXT_ROOT = httpText('projroot', 'http://127.0.0.1:8899/api/echo?from=root');
const TXT_FOLDER = httpText('projfolder', 'http://127.0.0.1:8899/api/echo?from=folder');
const TXT_NEW_A = httpText('project-a', 'http://127.0.0.1:8899/api/echo?from=project-a');
const TXT_NEW_B = httpText('project-b', 'http://127.0.0.1:8899/api/echo?from=project-b');
const TXT_IMP_A = httpText('import-a', 'http://127.0.0.1:8899/api/echo?from=import-a');
const TXT_IMP_B = httpText('import-b', 'http://127.0.0.1:8899/api/echo?from=import-b');
const TXT_IMP_C = httpText('import-c', 'http://127.0.0.1:8899/api/echo?from=import-c');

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

const readMap = () => JSON.parse(fs.readFileSync(MAP, 'utf8'));
const waitMap = async (fn, ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if (fn(readMap())) return true; } catch (e) { /* 写盘中 */ }
    await new Promise(r => setTimeout(r, 120));
  }
  return false;
};
const waitSel = (sel, ms = 8000) => page.waitForFunction(
  (s) => !!document.querySelector(s), sel, { timeout: ms }
).then(() => true).catch(() => false);
const clickBar = (label) => page.evaluate((s) => {
  const b = [...document.querySelectorAll('#tree .pending-bar')].find(x => x.textContent.includes(s));
  if (b) b.click();
  return !!b;
}, label);
const clickProjectAct = (name, key) => page.evaluate(([n, k]) => {
  const sec = [...document.querySelectorAll('#tree .project')].find(x => {
    const e = x.querySelector('.pname'); return e && e.textContent === n;
  });
  if (!sec) return false;
  const b = [...sec.querySelectorAll('.project-head .gact button')].find(x => x.title.includes(k));
  if (b) b.click();
  return !!b;
}, [name, key]);
const askOk = async (value) => {
  await page.waitForSelector('#modalBg .modal input', { timeout: 8000 });
  await page.fill('#modalBg .modal input', value);
  await page.click('#modalBg .modal [data-act="ok"]');
};

/* ---------- 准备：干净映射 + 第一层的 .http / 逻辑文件夹 + 待导入目录 ---------- */
const mapBackup = fs.existsSync(MAP) ? fs.readFileSync(MAP, 'utf8') : null;
fs.writeFileSync(MAP, JSON.stringify({
  version: 1,
  folders: [{ name: '逻辑夹', collapsed: false, files: ['proj-folder.http'] }],
  projects: [],
  unfiled: ['proj-root.http']
}, null, 2) + '\n', 'utf8');
fs.writeFileSync(ROOT_HTTP, TXT_ROOT, 'utf8');
fs.writeFileSync(FOLDER_HTTP, TXT_FOLDER, 'utf8');
for (const d of [IMPDIR, path.join(IMPDIR, 'sub')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(IMP_A, TXT_IMP_A, 'utf8');
fs.writeFileSync(IMP_B, TXT_IMP_B, 'utf8');
fs.writeFileSync(IMP_C, TXT_IMP_C, 'utf8');
if (fs.existsSync(NEWDIR)) fs.rmSync(NEWDIR, { recursive: true, force: true });

const browser = await chromium.launch({ executablePath: CHROME, headless: true });
const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });

try {
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => !!window.POLARIS_DOCS && !!window.POLARIS_MAP, null, { timeout: 15000 });
  /* 首次要等 loadWorkspaceMap → refreshDocs → renderSidebarMapped 整条链跑完，
   * 光等对象挂载会撞上「树还是空的」那一帧。 */
  await page.waitForFunction(() => document.querySelectorAll('#tree .pending-bar').length >= 4, null, { timeout: 15000 });
  check('根区文件完成投影', await waitSel('#tree > .root-zone > .group'));

  console.log('\n[初始：第一层 .http 与文件夹]');
  /* 启动期示例 examples.http 也会挂到根，所以是「至少一条」而不是恰好一条 */
  check('第一层根区有散 .http 分组', await page.locator('#tree > .root-zone > .group').count() >= 1);
  check('第一层有逻辑文件夹', await page.locator('#tree > .folder').count() === 1);
  check('初始没有项目节点', await page.locator('#tree .project').count() === 0);
  check('底部有新建项目 / 导入项目两个入口', await page.locator('#tree .pending-bar.project-add').count() === 2);

  /* ---------- 1. 新建项目 ---------- */
  console.log('\n[新建项目]');
  check('点到新建项目按钮', await clickBar('新建项目'));
  await askOk('验收项目');
  check('磁盘上真建了同名文件夹', fs.existsSync(NEWDIR) && fs.statSync(NEWDIR).isDirectory());
  check('映射里写入 projects', await waitMap(m => (m.projects || []).length === 1));
  const m1 = readMap();
  check('项目 dir 是相对资源目录的文件夹名', m1.projects[0].dir === '验收项目', m1.projects[0].dir);
  check('项目自带颜色', /^#[0-9a-f]{6}$/.test(m1.projects[0].color), m1.projects[0].color);
  check('侧栏出现项目节点', await page.locator('#tree .project').count() === 1);
  check('项目名显示正确', (await page.locator('#tree .project .pname').textContent()) === '验收项目');
  check('空项目计数为 0', (await page.locator('#tree .project > .project-head .gcount').textContent()) === '0');
  const pc = await page.evaluate(() => document.querySelector('#tree .project').style.getPropertyValue('--pc'));
  check('节点带项目色变量', pc === m1.projects[0].color, { pc, color: m1.projects[0].color });
  const colors = await page.evaluate(() => ({
    p: getComputedStyle(document.querySelector('.project-head .pname')).color,
    f: getComputedStyle(document.querySelector('.folder-head .fname')).color
  }));
  check('项目名颜色与普通文件夹不同', colors.p !== colors.f, colors);
  check('项目体竖线用项目色', await page.evaluate(() => {
    const c = getComputedStyle(document.querySelector('.project-body')).borderLeftColor;
    return c && c !== 'rgba(0, 0, 0, 0)';
  }));

  /* ---------- 2. 手动关联：系统选择器主链路 ---------- */
  console.log('\n[手动关联 · 系统选择器]');
  fs.writeFileSync(NEW_A, TXT_NEW_A, 'utf8');
  await page.evaluate((p) => {
    window.__projOrigInvoke = window.DBXBridge.invoke;
    window.DBXBridge.invoke = (m, pp, o) => m === 'http/pickFile'
      ? Promise.resolve({ cancelled: false, path: p, dir: p, name: 'a.http' })
      : window.__projOrigInvoke(m, pp, o);
  }, NEW_A);
  check('点到项目头的 ＋', await clickProjectAct('验收项目', '关联一个 .http'));
  check('映射里关联了第一条', await waitMap(m => (m.projects || [])[0] && m.projects[0].files.length === 1));
  const m2 = readMap();
  check('关联写成相对路径', m2.projects[0].files[0] === '验收项目/a.http', m2.projects[0].files);
  check('关联后侧栏完成重渲染', await waitSel('#tree .project .project-body > .group'));
  check('侧栏项目下出现一个文件分组', await page.locator('#tree .project .project-body > .group').count() === 1);
  check('同一文件没有被重复渲染', await page.locator('#tree .group').filter({ hasText: 'project-a' }).count() === 1);
  check('项目计数变 1', (await page.locator('#tree .project > .project-head .gcount').textContent()) === '1');
  await page.locator('#tree .project .req-item .rn').first().click();
  await page.waitForTimeout(300);
  check('项目下的请求能载入接口页面', (await page.locator('#url').inputValue()).includes('from=project-a'), await page.locator('#url').inputValue());

  /* ---------- 3. 手动关联：没有系统对话框时填路径 ---------- */
  console.log('\n[手动关联 · 填路径降级]');
  fs.writeFileSync(NEW_B, TXT_NEW_B, 'utf8');
  await page.evaluate(() => {
    window.DBXBridge.invoke = (m, pp, o) => m === 'http/pickFile'
      ? Promise.resolve({ cancelled: true, unavailable: true })
      : window.__projOrigInvoke(m, pp, o);
  });
  check('再点项目头的 ＋', await clickProjectAct('验收项目', '关联一个 .http'));
  const asked = await page.waitForSelector('#modalBg .modal input', { timeout: 8000 }).then(() => true).catch(() => false);
  check('没有系统对话框时退回填路径', asked);
  if (asked) await askOk(NEW_B);
  check('第二条关联成功', await waitMap(m => m.projects[0].files.length === 2));
  check('侧栏等得到第二组', await page.waitForFunction(
    () => document.querySelectorAll('#tree .project .project-body > .group').length === 2,
    null, { timeout: 8000 }).then(() => true).catch(() => false));
  check('项目下两组文件', await page.locator('#tree .project .project-body > .group').count() === 2);
  await page.evaluate(() => { window.DBXBridge.invoke = window.__projOrigInvoke; });

  /* ---------- 4. 换色与折叠 ---------- */
  console.log('\n[换色 / 折叠]');
  const target = await page.evaluate(() => window.POLARIS_MAP.COLORS[3]);
  check('点到换色按钮', await clickProjectAct('验收项目', '更换项目配色'));
  check('弹出 6 色调色板', await page.locator('#tree .project .proj-palette .proj-swatch').count() === 6);
  await page.evaluate((c) => {
    const b = [...document.querySelectorAll('#tree .project .proj-swatch')].find(x => x.title === '把项目设成 ' + c);
    if (b) b.click();
  }, target);
  check('映射颜色已更新', await waitMap(m => m.projects[0].color === target));
  const pc2 = await page.evaluate(() => document.querySelector('#tree .project').style.getPropertyValue('--pc'));
  check('节点色条跟着变', pc2 === target, { pc2, target });
  await page.evaluate(() => document.querySelector('#tree .project .project-head').click());
  check('点项目头折叠并落盘', await waitMap(m => m.projects[0].collapsed === true));
  check('折叠后项目体隐藏', await page.evaluate(() => getComputedStyle(document.querySelector('#tree .project .project-body')).display === 'none'));
  await page.evaluate(() => document.querySelector('#tree .project .project-head').click());
  check('再点展开', await waitMap(m => m.projects[0].collapsed === false));

  /* ---------- 5. 导入项目：自动关联文件夹下全部 ---------- */
  console.log('\n[导入项目]');
  check('点到导入项目按钮', await clickBar('导入项目'));
  await askOk(IMPDIR);
  check('映射多出导入项目', await waitMap(m => (m.projects || []).length === 2));
  const mi = readMap();
  const imp = mi.projects.find(p => p.name === 'proj-import');
  check('导入项目自动关联 3 个 .http', !!imp && imp.files.length === 3, imp && imp.files);
  check('子目录里的 .http 也被关联', !!imp && imp.files.some(f => f.includes('sub')), imp && imp.files);
  check('导入项目 dir 指向真实文件夹', !!imp && path.resolve(WORK, imp.dir) === IMPDIR, imp && imp.dir);
  check('两个项目颜色不同', mi.projects[0].color !== mi.projects[1].color, mi.projects.map(p => p.color));
  check('侧栏等得到第二个项目', await page.waitForFunction(() => document.querySelectorAll('#tree .project').length === 2, null, { timeout: 8000 }).then(() => true).catch(() => false));
  check('侧栏出现两个项目', await page.locator('#tree .project').count() === 2);
  check('导入项目下等得到 3 组', await page.waitForFunction(() => { const s = [...document.querySelectorAll('#tree .project')].find(x => x.querySelector('.pname') && x.querySelector('.pname').textContent === 'proj-import'); return !!s && s.querySelectorAll('.project-body > .group').length === 3; }, null, { timeout: 8000 }).then(() => true).catch(() => false));
  check('导入项目下 3 个文件分组', await page.locator('#tree .project').filter({ hasText: 'proj-import' }).locator('.project-body > .group').count() === 3);
  check('磁盘上的导入文件一个字节没动',
    fs.readFileSync(IMP_A, 'utf8') === TXT_IMP_A && fs.readFileSync(IMP_B, 'utf8') === TXT_IMP_B && fs.readFileSync(IMP_C, 'utf8') === TXT_IMP_C);

  /* ---------- 6. 删除项目只摘登记 ---------- */
  console.log('\n[删除项目]');
  check('点到删除按钮', await clickProjectAct('proj-import', '删除项目'));
  await page.click('#modalBg .modal [data-act="ok"]');
  check('映射里项目被删', await waitMap(m => (m.projects || []).length === 1));
  const md = readMap();
  check('3 个文件退回根', md.unfiled.filter(f => f.includes('proj-import')).length === 3, md.unfiled);
  check('磁盘项目文件夹仍在', fs.existsSync(IMPDIR) && fs.statSync(IMPDIR).isDirectory());
  check('磁盘文件仍在', fs.existsSync(IMP_A) && fs.existsSync(IMP_B) && fs.existsSync(IMP_C));
  check('侧栏等得到只剩一个项目', await page.waitForFunction(() => document.querySelectorAll('#tree .project').length === 1, null, { timeout: 8000 }).then(() => true).catch(() => false));
  check('侧栏只剩一个项目', await page.locator('#tree .project').count() === 1);

  check('全程没有 JS 报错', errs.length === 0, errs.slice(0, 4));
} finally {
  await browser.close();
  /* 恢复现场：映射按原样写回，本次造出来的目录与文件清掉 */
  if (mapBackup != null) fs.writeFileSync(MAP, mapBackup, 'utf8');
  else if (fs.existsSync(MAP)) fs.unlinkSync(MAP);
  for (const f of [ROOT_HTTP, FOLDER_HTTP]) if (fs.existsSync(f)) fs.unlinkSync(f);
  for (const d of [NEWDIR, IMPDIR]) if (fs.existsSync(d)) fs.rmSync(d, { recursive: true, force: true });
}

console.log('\n' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
