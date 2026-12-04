/* verify-ui 的公共路径与浏览器定位。
 *
 * 这些脚本**不进 CI**：它们要一个真的 Chrome（页面挂在真实的 iframe / 真实的
 * 文件系统 / 真实的 TCP 端口上，桩测不出「身份文件真的落盘」「端口真的在听」
 * 「指纹真的比对」这类事）。所以它们随仓库走，方便别人核对与复跑，
 * 但不想让每次 push 都依赖一台带浏览器的机器。
 *
 * 覆盖项（默认值在下面）：
 *   WPA_ROOT    插件仓库根目录      默认 = 本目录的上一级
 *   WPA_WORK    验收用的工作区目录  默认 = 仓库的兄弟目录 dev-workspace
 *   WPA_CHROME  Chrome 可执行文件   默认 = 各平台常见安装路径
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = process.env.WPA_ROOT
  ? path.resolve(process.env.WPA_ROOT)
  : path.resolve(HERE, '..');
export const WORK = process.env.WPA_WORK
  ? path.resolve(process.env.WPA_WORK)
  : path.resolve(ROOT, '..', 'dev-workspace');

const CHROME_CANDIDATES = [
  process.env.WPA_CHROME,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
].filter(Boolean);

export const CHROME = CHROME_CANDIDATES.find((p) => {
  try { return fs.statSync(p).isFile(); } catch (e) { return false; }
});

if (!CHROME) {
  console.error('找不到 Chrome。装一个，或者用 WPA_CHROME=/path/to/chrome 指定。');
  process.exit(2);
}
