// Implementation of shot.sh (usage there). Drives Chrome over --remote-debugging-pipe, because --window-size
// cannot go below 500 px and crops phone widths. Fresh browser and profile per budget; both are gone afterwards.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const chrome = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const timeout = Number(process.env.SHOT_TIMEOUT || 180), limit = Math.min(timeout * 1000, 2 ** 31 - 1); // ms; setTimeout's maximum
const [url, prefix, w, h, ...rest] = process.argv.slice(2);
const sizes = [w || '1280', h || '800'], budgets = rest.length ? rest : ['4000'];
if (!url || !prefix || ![...sizes, ...budgets].every((n) => /^\d+$/.test(n) && Number.isSafeInteger(Number(n)) && Number(n) > 0) || !Number.isFinite(timeout) || !(timeout > 0)) {
  console.error('usage: shot.sh <url> <out-prefix> [width=1280] [height=800] [budget-ms...=4000]  (positive integers; SHOT_TIMEOUT in seconds)');
  process.exit(2);
}
const [width, height] = sizes.map(Number);

let signal, abort = () => {};
for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, () => { signal ??= name; abort(`interrupted by ${name}`); });

// CDP client over the browser's fd 3 (in) and 4 (out): NUL-delimited JSON.
function connect(child, onEvent, fail) {
  const [, , , input, output] = child.stdio, waiting = new Map();
  let id = 0, parts = [];
  for (const pipe of [input, output]) pipe.on('error', () => {}); // EPIPE etc.: the exit event or the timeout gives the reason
  output.on('data', (chunk) => {
    try {
      for (let end; (end = chunk.indexOf(0)) >= 0; chunk = chunk.subarray(end + 1)) {
        const message = JSON.parse(Buffer.concat([...parts, chunk.subarray(0, end)]).toString());
        parts = [];
        if (!message.id) { onEvent(message); continue; }
        const { resolve, reject } = waiting.get(message.id);
        waiting.delete(message.id);
        if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
      }
      if (chunk.length) parts.push(chunk);
    } catch (e) { fail(`invalid browser reply: ${e.message}`); }
  });
  return (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    input.write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}

async function capture(child, budget, fail) {
  let blank, committed = false, onLoad;
  const loaded = new Promise((resolve) => { onLoad = resolve; });
  const send = connect(child, ({ method, params, sessionId }) => {
    // Only a load event after the page has replaced the initial about:blank counts.
    if (method === 'Page.frameNavigated' && !params.frame.parentId && params.frame.loaderId !== blank) committed = true;
    if (method === 'Page.loadEventFired' && committed) onLoad();
    // An open alert/confirm/prompt blocks the page.
    if (method === 'Page.javascriptDialogOpening') send('Page.handleJavaScriptDialog', { accept: true }, sessionId).catch(() => {});
  }, fail);
  // A page can start a download by itself, which would land in the user's ~/Downloads.
  await send('Browser.setDownloadBehavior', { behavior: 'deny' });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  blank = (await page('Page.getFrameTree')).frameTree.frame.loaderId;
  await page('Page.enable');
  const { errorText } = await page('Page.navigate', { url });
  if (errorText) throw new Error(`navigation failed: ${errorText}`);
  await loaded;
  await sleep(budget);
  const png = Buffer.from((await page('Page.captureScreenshot', { format: 'png' })).data, 'base64');
  if (!png.length) throw new Error('empty screenshot');
  return png;
}

// Kill the whole process group (Chrome helpers, children of a CHROME wrapper script) until it is empty:
// one signal can miss a process that is being forked. ESRCH = empty; macOS says EPERM when only zombies are left.
async function stop(child, exited) {
  for (let tries = 0; child?.pid && tries < 250; tries++) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { break; }
    await sleep(20);
  }
  await exited;
}

async function shoot(budget) {
  if (budget >= limit) throw new Error(`budget does not fit in SHOT_TIMEOUT (${timeout} s)`);
  // Also Chrome's temp dir, so a killed browser leaves nothing elsewhere. Short path: its socket path is limited to ~104 chars.
  const profile = fs.mkdtempSync('/tmp/shot-');
  let child, timer, exited;
  try {
    let fail;
    const failed = new Promise((_, reject) => { fail = (reason) => reject(new Error(reason)); });
    abort = fail;
    timer = setTimeout(() => fail(`timed out after ${timeout} s`), limit);
    child = spawn(chrome, ['--headless=new', '--remote-debugging-pipe', `--user-data-dir=${profile}`, '--no-first-run', '--hide-scrollbars', '--mute-audio',
      '--disable-background-networking', '--disable-component-update', 'about:blank'],
      { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: profile, MAC_CHROMIUM_TMPDIR: profile } });
    exited = new Promise((resolve) => {
      child.once('error', (e) => { fail(`cannot start browser: ${e.message}`); resolve(); });
      child.once('exit', (code, sig) => { fail(`browser exited early (${sig ?? `code ${code}`})`); resolve(); });
    });
    return await Promise.race([failed, capture(child, budget, fail)]);
  } finally {
    clearTimeout(timer);
    await stop(child, exited);
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}

let failures = 0;
for (const budget of budgets) {
  if (signal) break;
  const file = `${prefix}-${budget}.png`;
  try {
    fs.rmSync(file, { force: true });
    fs.accessSync(path.dirname(file), fs.constants.W_OK);
    fs.writeFileSync(file, await shoot(Number(budget)));
  } catch (e) {
    failures++;
    console.error(`fail ${url} ${budget}: ${e.message}`.replace(/\s+/g, ' '));
    try { fs.rmSync(file, { force: true }); } catch {} // the reason above already covers an unwritable path
  }
}
process.exit(signal ? 128 + os.constants.signals[signal] : failures ? 1 : 0);
