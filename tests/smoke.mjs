#!/usr/bin/env node
/* Browser smoke test: drives a real headless Chrome through both modes.

     node tests/smoke.mjs            both modes
     node tests/smoke.mjs server     only the self-hosted mode
     node tests/smoke.mjs demo       only the demo
     DEMO_URL=https://... node tests/smoke.mjs demo    a published demo page

   Needs Node 22+ (built-in WebSocket), Python 3 and Chrome or Chromium
   (set CHROME=/path/to/browser to choose one). No npm packages.

   Server mode starts the real server on a free loopback port with an empty
   temporary data folder, then sets a password and pattern, creates, edits and
   deletes entries, locks and unlocks, exports and imports. Demo mode serves
   app/ under a sub-path, like GitHub Pages. Both fail on any console error,
   uncaught exception, or request to another host.

   SHOTS=/some/folder saves screenshots of the main screens there. */
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync, statSync} from 'node:fs';
import {createServer} from 'node:http';
import {createServer as createTcp} from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {openBackup} from '../tools/open-backup.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PASSWORD = 'smoke test password';
const PATTERN = [0, 3, 6, 7, 8];          // an "L"
const WRONG = [2, 1, 0, 3];
const cleanups = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = msg => console.log('  ' + msg);

function assert(cond, msg) { if (!cond) throw new Error('Assertion failed: ' + msg); }

function findChrome() {
  const names = [process.env.CHROME, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean);
  for (const name of names) {
    const found = spawnSync('sh', ['-c', 'command -v "$0"', name], {encoding: 'utf8'}).stdout.trim();
    if (found) return found;
  }
  throw new Error('No Chrome or Chromium found. Set CHROME=/path/to/browser.');
}

const freePort = () => new Promise((resolve, reject) => {
  const s = createTcp();
  s.on('error', reject);
  s.listen(0, '127.0.0.1', () => { const {port} = s.address(); s.close(() => resolve(port)); });
});

/* ---------- Chrome over the DevTools protocol ---------- */
class Browser {
  static async launch() {
    const profile = mkdtempSync(path.join(tmpdir(), 'lifeos-chrome-'));
    const args = ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run',
      '--no-default-browser-check', '--disable-gpu', '--disable-extensions', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--window-size=1280,900', 'about:blank'];
    if (process.env.CHROME_NO_SANDBOX) args.unshift('--no-sandbox');
    const proc = spawn(findChrome(), args, {stdio: ['ignore', 'ignore', 'pipe']});
    cleanups.push(() => { proc.kill('SIGKILL'); try { rmSync(profile, {recursive: true, force: true}); } catch (e) {} });
    const url = await new Promise((resolve, reject) => {
      let buf = '';
      const timer = setTimeout(() => reject(new Error('Chrome did not start: ' + buf.slice(-400))), 20000);
      proc.stderr.on('data', chunk => {
        buf += chunk;
        const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      proc.on('exit', code => reject(new Error('Chrome exited early (' + code + '): ' + buf.slice(-400))));
    });
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools socket failed')); });
    return new Browser(ws);
  }

  constructor(ws) {
    this.ws = ws; this.next = 1; this.waiting = new Map(); this.listeners = [];
    ws.onmessage = ev => {
      const msg = JSON.parse(ev.data);
      if (msg.id) {
        const w = this.waiting.get(msg.id); this.waiting.delete(msg.id);
        if (w) msg.error ? w.reject(new Error(w.method + ': ' + msg.error.message)) : w.resolve(msg.result);
      } else this.listeners.forEach(fn => fn(msg));
    };
  }

  send(method, params = {}, sessionId) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, {resolve, reject, method});
      this.ws.send(JSON.stringify(sessionId ? {id, method, params, sessionId} : {id, method, params}));
    });
  }

  async page(origin) {
    const {targetId} = await this.send('Target.createTarget', {url: 'about:blank'});
    const {sessionId} = await this.send('Target.attachToTarget', {targetId, flatten: true});
    const page = new Page(this, sessionId, origin);
    this.listeners.push(msg => { if (msg.sessionId === sessionId) page.event(msg.method, msg.params); });
    for (const domain of ['Page', 'Runtime', 'Log', 'Network', 'DOM']) await page.cdp(domain + '.enable');
    return page;
  }
}

class Page {
  constructor(browser, sessionId, origin) {
    this.browser = browser; this.sessionId = sessionId; this.origin = origin;
    this.problems = [];      // console errors and exceptions
    this.failed = [];        // HTTP responses with an error status
    this.outside = [];       // requests that left the origin
    this.requests = [];
  }

  cdp(method, params) { return this.browser.send(method, params, this.sessionId); }

  event(method, p) {
    if (method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'assert')) {
      this.problems.push('console.' + p.type + ': ' + p.args.map(a => a.value ?? a.description ?? '').join(' '));
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      this.problems.push('exception: ' + (d.exception?.description || d.text));
    } else if (method === 'Log.entryAdded' && p.entry.level === 'error') {
      if (p.entry.source === 'network' && /status of \d+/.test(p.entry.text)) this.failed.push(p.entry.text + ' ' + (p.entry.url || ''));
      else this.problems.push('log: ' + p.entry.text + ' ' + (p.entry.url || ''));
    } else if (method === 'Network.requestWillBeSent') {
      const url = p.request.url;
      this.requests.push(p.request.method + ' ' + url);
      if (!url.startsWith(this.origin + '/') && !/^(data|blob|about):/.test(url)) this.outside.push(url);
    } else if (method === 'Input.dragIntercepted') {
      if (this.onDrag) this.onDrag(p.data);
    } else if (method === 'Network.loadingFailed' && !p.canceled) {
      this.problems.push('request failed: ' + p.errorText + ' ' + (p.blockedReason || ''));
    }
  }

  /* Everything since the last check must be clean; `allowed` lists the HTTP statuses that were provoked on purpose. */
  check(label, allowed = []) {
    const bad = this.failed.filter(t => !allowed.some(code => t.includes('status of ' + code)));
    const all = [...this.problems, ...bad, ...this.outside.map(u => 'request to another host: ' + u)];
    this.problems = []; this.failed = []; this.outside = [];
    if (all.length) throw new Error(label + ': the browser reported problems:\n    ' + all.join('\n    '));
    log('ok  ' + label);
  }

  async eval(expression) {
    const r = await this.cdp('Runtime.evaluate', {expression, awaitPromise: true, returnByValue: true});
    if (r.exceptionDetails) throw new Error('eval failed: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) + '\n    in: ' + expression.slice(0, 200));
    return r.result.value;
  }

  async wait(expression, what, timeout = 10000) {
    const end = Date.now() + timeout;
    for (;;) {
      if (await this.eval('Promise.resolve(' + expression + ').then(v=>!!v)')) return;
      if (Date.now() > end) {
        const gate = await this.eval(`document.getElementById('gate')?.innerText.slice(0,200)||''`);
        const status = await this.eval(`document.getElementById('status')?.innerText||''`);
        throw new Error('Timed out waiting for ' + (what || expression) + '\n    status: ' + status + ' | gate: ' + JSON.stringify(gate) + '\n    problems: ' + JSON.stringify(this.problems.concat(this.failed)));
      }
      await sleep(60);
    }
  }

  async goto(url) { await this.cdp('Page.navigate', {url}); await this.wait(`document.readyState==='complete'`, 'page load'); }
  async reload() { await this.cdp('Page.reload'); await sleep(150); await this.wait(`document.readyState==='complete'`, 'reload'); }

  async point(selector) {
    await this.wait(`document.querySelector(${JSON.stringify(selector)})`, selector);
    return this.eval(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});el.scrollIntoView({block:'center',inline:'center'});const r=el.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,left:r.left,top:r.top,width:r.width,height:r.height};})()`);
  }

  async mouse(type, x, y, extra = {}) { await this.cdp('Input.dispatchMouseEvent', {type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra}); }

  async click(selector) {
    const p = await this.point(selector);
    await this.mouse('mouseMoved', p.x, p.y, {buttons: 0});
    await this.mouse('mousePressed', p.x, p.y);
    await this.mouse('mouseReleased', p.x, p.y);
  }

  /* A real drag with the mouse: press at `from`, pull until the browser starts the drag, carry it over the points
     given, and let go at the last one. `during` is evaluated in the page while the item is still held; its value is
     returned. `shot` names a screenshot of that moment. */
  async drag(from, points, during, shot) {
    // headless Chrome reports no mouse (hover: none), and for such a device the style sheet lets nothing be dragged
    await this.eval(`(()=>{const s=document.createElement('style');s.id='smoke-mouse';s.textContent='[draggable="true"]{-webkit-user-drag:element!important}';document.head.appendChild(s);})()`);
    await this.cdp('Input.setInterceptDrags', {enabled: true});
    const started = new Promise((resolve, reject) => { this.onDrag = resolve; setTimeout(() => reject(new Error('the drag did not start')), 5000); });
    await this.mouse('mouseMoved', from.x, from.y, {buttons: 0});
    await this.mouse('mousePressed', from.x, from.y);
    for (let i = 1; i <= 4; i++) await this.mouse('mouseMoved', from.x + 4 * i, from.y + i);
    const data = await started;
    this.onDrag = null;
    await this.cdp('Input.dispatchDragEvent', {type: 'dragEnter', x: points[0].x, y: points[0].y, data});
    for (const p of points) {
      await this.cdp('Input.dispatchDragEvent', {type: 'dragOver', x: p.x, y: p.y, data});
      await sleep(180);                     // the others move aside before the next place is worked out
    }
    const seen = during ? await this.eval(during) : undefined;
    if (shot) await this.shot(shot);
    const last = points[points.length - 1];
    // a mouse that rests keeps reporting where it is; what has moved under it in the meantime must accept it too
    await this.cdp('Input.dispatchDragEvent', {type: 'dragOver', x: last.x, y: last.y, data});
    await this.cdp('Input.dispatchDragEvent', {type: 'drop', x: last.x, y: last.y, data});
    await this.mouse('mouseReleased', last.x, last.y);
    await this.cdp('Input.setInterceptDrags', {enabled: false});
    await this.eval(`document.getElementById('smoke-mouse')?.remove()`);
    return seen;
  }

  async type(selector, text) {
    await this.click(selector);
    await this.wait(`document.activeElement===document.querySelector(${JSON.stringify(selector)})`, 'focus on ' + selector);
    await this.cdp('Input.insertText', {text});
  }

  async press(key) {
    const code = {Enter: 13, Escape: 27}[key];
    const base = {key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code};
    await this.cdp('Input.dispatchKeyEvent', {type: 'keyDown', ...base, text: key === 'Enter' ? '\r' : undefined});
    await this.cdp('Input.dispatchKeyEvent', {type: 'keyUp', ...base});
  }

  async dots(selector, seq) {
    const r = await this.point(selector);
    return seq.map(i => ({x: r.left + (50 + 100 * (i % 3)) / 300 * r.width, y: r.top + (50 + 100 * Math.floor(i / 3)) / 300 * r.height}));
  }

  /* Draw a pattern with the mouse. */
  async draw(selector, seq) {
    const pts = await this.dots(selector, seq);
    await this.mouse('mouseMoved', pts[0].x, pts[0].y, {buttons: 0});
    await this.mouse('mousePressed', pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) {
      for (let s = 1; s <= 4; s++) {
        await this.mouse('mouseMoved', pts[i - 1].x + (pts[i].x - pts[i - 1].x) * s / 4, pts[i - 1].y + (pts[i].y - pts[i - 1].y) * s / 4);
      }
    }
    const last = pts[pts.length - 1];
    await this.mouse('mouseReleased', last.x, last.y);
  }

  /* Draw a pattern with a finger. */
  async swipe(selector, seq) {
    const pts = await this.dots(selector, seq);
    const touch = (type, p) => this.cdp('Input.dispatchTouchEvent', {type, touchPoints: p ? [{x: Math.round(p.x), y: Math.round(p.y)}] : []});
    await touch('touchStart', pts[0]);
    for (let i = 1; i < pts.length; i++) {
      for (let s = 1; s <= 4; s++) {
        await touch('touchMove', {x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * s / 4, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * s / 4});
      }
    }
    await touch('touchEnd');
  }

  /* One finger: press on an element, optionally hold, optionally move, lift. `x` and `y` set where on the element. */
  async finger(selector, {dx = 0, dy = 0, hold = 0, x, y} = {}) {
    const p = await this.point(selector);
    const from = {x: x == null ? p.x : p.left + x, y: y == null ? p.y : p.top + y};
    const touch = (type, at) => this.cdp('Input.dispatchTouchEvent', {type, touchPoints: at ? [{x: Math.round(at.x), y: Math.round(at.y)}] : []});
    await touch('touchStart', from);
    if (hold) await sleep(hold);
    if (dx || dy) for (let i = 1; i <= 8; i++) { await touch('touchMove', {x: from.x + dx * i / 8, y: from.y + dy * i / 8}); await sleep(16); }
    await touch('touchEnd');
    await sleep(60);
  }
  tap(selector) { return this.finger(selector); }
  hold(selector) { return this.finger(selector, {hold: 650}); }

  ready() { return this.wait(`!document.getElementById('gate').classList.contains('show')&&/\\b(ok|warn)\\b/.test(document.getElementById('status').className)&&document.getElementById('nav').children.length>0`, 'the app to be open'); }
  saved() { return this.wait(`document.getElementById('status').classList.contains('ok')`, 'status "Saved"'); }
  gate(selector) { return this.wait(`document.querySelector('#gate.show ${selector}')`, 'gate ' + selector); }
  toast(text) { return this.wait(`document.getElementById('toast').classList.contains('show')&&document.getElementById('toast').textContent.includes(${JSON.stringify(text)})`, 'toast "' + text + '"'); }
  api(pathname) { return this.eval(`fetch(${JSON.stringify(pathname)},{cache:'no-store'}).then(async r=>({status:r.status,body:await r.json()}))`); }
  async shot(name) {
    if (!process.env.SHOTS) return;
    mkdirSync(process.env.SHOTS, {recursive: true});
    await sleep(250);
    const {data} = await this.cdp('Page.captureScreenshot', {format: 'png'});
    writeFileSync(path.join(process.env.SHOTS, name + '.png'), Buffer.from(data, 'base64'));
  }
  async relock(seconds) {   // Settings > Security > "Lock again"
    await this.wait(`document.querySelector('[data-change="sec-relock"]')`, 'the "Lock again" setting');
    await this.eval(`(()=>{const s=document.querySelector('[data-change="sec-relock"]');s.value='${seconds}';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await this.wait(`fetch('api/auth/state').then(r=>r.json()).then(s=>s.relock===${seconds})`, 'the re-lock setting to be saved');
    await this.wait(`document.querySelector('[data-change="sec-relock"]')?.value==='${seconds}'`, 'the setting to show');
  }
  visibility(state) { return this.eval(`(()=>{Object.defineProperty(document,'visibilityState',{value:'${state}',configurable:true});document.dispatchEvent(new Event('visibilitychange'));})()`); }
}

/* ---------- the two servers ---------- */
async function startLifeOS() {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'lifeos-smoke-data-'));
  const port = await freePort();
  const proc = spawn('python3', ['-m', 'lifeos'], {cwd: path.join(ROOT, 'server'),
    env: {...process.env, LIFEOS_DATA: dataDir, LIFEOS_PORT: String(port), PYTHONDONTWRITEBYTECODE: '1'}, stdio: ['ignore', 'pipe', 'pipe']});
  let out = '';
  proc.stdout.on('data', c => { out += c; }); proc.stderr.on('data', c => { out += c; });
  cleanups.push(() => { proc.kill('SIGTERM'); try { rmSync(dataDir, {recursive: true, force: true}); } catch (e) {} });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/api/health'); if (r.ok) return {base, output: () => out}; } catch (e) {}
    await sleep(100);
  }
  throw new Error('The Life OS server did not start:\n' + out);
}

/* A static file server for app/ under /life-os/, the way GitHub Pages publishes a project site. */
async function startStatic() {
  const types = {'.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2',
    '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain'};
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/life-os/')) { res.writeHead(404); res.end('not found'); return; }
    let rel = decodeURIComponent(url.pathname.slice('/life-os/'.length)) || 'index.html';
    const file = path.join(ROOT, 'app', rel);
    if (rel.includes('..') || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, {'Content-Type': types[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache'});
    res.end(readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

async function downloads(browser, page) {
  const dir = mkdtempSync(path.join(tmpdir(), 'lifeos-smoke-dl-'));
  cleanups.push(() => { try { rmSync(dir, {recursive: true, force: true}); } catch (e) {} });
  await browser.send('Browser.setDownloadBehavior', {behavior: 'allow', downloadPath: dir});
  const seen = new Set();
  return async () => {
    for (let i = 0; i < 100; i++) {
      const files = readdirSync(dir).filter(f => /\.(json|csv)$/.test(f) && !seen.has(f));   // Chrome may drop files of its own here
      if (files.length) { seen.add(files[0]); await sleep(100); return path.join(dir, files[0]); }
      await sleep(100);
    }
    throw new Error('No file was downloaded');
  };
}

const todayISO = `(()=>{const d=new Date();if(d.getHours()<4)d.setDate(d.getDate()-1);return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');})()`;

/* ---------- server mode ---------- */
async function serverMode(browser) {
  console.log('Server mode');
  const {base} = await startLifeOS();
  const page = await browser.page(base);
  const nextDownload = await downloads(browser, page);

  await page.goto(base + '/');
  await page.gate('form[data-gate="setup"]');
  assert(await page.eval(`document.getElementById('app').innerHTML===''`), 'nothing is rendered behind the setup screen');
  await page.type('#gate [data-g="pw"]', PASSWORD);
  await page.type('#gate [data-g="pw2"]', PASSWORD);
  await page.click('#gate [data-action="gate-pat-open"]');
  await page.draw('#gate .pgrid', PATTERN);
  await page.wait(`/again/.test(document.getElementById('gate').textContent)`, 'the prompt to repeat the pattern');
  await page.draw('#gate .pgrid', PATTERN);
  await page.wait(`/Pattern ready/.test(document.getElementById('gate').textContent)`, 'the pattern to be accepted');
  assert(await page.eval(`document.querySelector('#gate [data-g="pw"]').value`) === PASSWORD, 'the password survives the redraw');
  await page.shot('server-1-setup');
  await page.click('#gate button[type="submit"]');
  await page.ready();
  assert(await page.eval(`document.getElementById('status').classList.contains('ok')`), 'status is "Saved"');
  const cookies = (await page.cdp('Network.getCookies', {urls: [base + '/']})).cookies.filter(c => c.name === 'lifeos_session');
  assert(cookies.length === 1 && cookies[0].httpOnly && cookies[0].secure && cookies[0].sameSite === 'Strict', 'session cookie is HttpOnly, Secure, SameSite=Strict');
  assert(await page.eval(`document.cookie`) === '', 'the cookie is not readable by scripts');
  assert(await page.eval(`document.fonts.check('20px "Material Symbols Outlined"')&&document.documentElement.classList.contains('ico')`), 'icon font loaded from this origin');
  await page.eval(`document.fonts.ready`);
  assert(await page.eval(`document.fonts.check('15px "Instrument Sans"')`), 'text font loaded from this origin');
  page.check('set a password and a pattern, first load');

  /* create */
  const today = await page.eval(todayISO);
  await page.click('.side .rcur');  /* the rating sits beside the focus as a small picker that opens on hover or focus */
  await page.click('.side .rb[data-n="4"]');
  await page.type('.side textarea[data-field="recap"]', 'Smoke test recap');
  await page.click(`.side .pband[data-drop="slot:${today}:m"] .pplus`);
  await page.wait(`document.activeElement?.matches('.side .pin .ntodo .kcard.open .tte')`, 'the + of the morning opens a new to-do card in place, the title ready');
  await page.cdp('Input.insertText', {text: 'Smoke task'});
  await page.press('Enter');
  assert(await page.eval(`!document.querySelector('.side .padd')`), 'the day has no separate add row');
  await page.click('.side .ebox[data-at$=":people"] .ebh');
  assert(await page.eval(`!!document.querySelector('.side .spin input[data-enter="ent-who"]')&&!!document.querySelector('.side .spin input[data-enter="ent-pnote"]')`), 'who and what show at once');
  await page.type('.side input[data-enter="ent-who"]', 'Smoke friend');
  await page.press('Enter');
  await page.wait(`document.activeElement===document.querySelector('.side input[data-enter="ent-pnote"]')`, 'Enter on who moves on to what you did');
  await page.cdp('Input.insertText', {text: 'Coffee'});
  await page.press('Enter');
  await page.wait(`document.querySelector('.side input[data-scope="ppl"][data-field="activity"]')?.value==='Coffee'`, 'the people row added with who and what');
  await sleep(900);                         // the typing debounce
  await page.saved();
  let data = (await page.api('api/data')).body;
  assert(data.days[today] && data.days[today].rating === 4 && data.days[today].recap === 'Smoke test recap', 'day entry created on the server');
  let tasks = Object.values(data.tasks);
  assert(tasks.length === 1 && tasks[0].title === 'Smoke task' && tasks[0].plannedFor === today, 'task created on the server');
  assert(Object.keys(data.people_log).length === 1 && Object.values(data.people_log)[0].people === 'Smoke friend' && Object.values(data.people_log)[0].activity === 'Coffee', 'people row created on the server');
  await page.shot('server-2-calendar');
  /* the day reads from top to bottom: focus, plan, the day's own log, and only then sport and people; a past day too */
  const dayOrder = `(()=>{const e=document.querySelector('.side .editor'),all=[...e.querySelectorAll('*')],o=['.rmini','[data-field="focus"]','.pbands','textarea[data-field="recap"]','textarea[data-field="memory"]','.ebox[data-at$=":sport"]','.ebox[data-at$=":people"]'].map(q=>all.indexOf(e.querySelector(q)));return o.every((x,i)=>x>=0&&(!i||x>o[i-1]));})()`;
  assert(await page.eval(dayOrder), 'today: rating, then focus, plan, journal, then sport and people');
  await page.click('.side [data-action="ed-prev"]');
  await page.wait(`document.querySelector('.side .editor').dataset.date<${JSON.stringify(today)}`, 'the day before');
  assert(await page.eval(dayOrder), 'a past day keeps the same order');
  await sleep(350);                         // the day slides in
  await page.click('.side [data-action="ed-next"]');
  await page.wait(`document.querySelector('.side .editor').dataset.date===${JSON.stringify(today)}`, 'today again');
  await sleep(350);
  page.check('create a day entry, a task and a people row');

  /* edit */
  await page.type('.side textarea[data-field="recap"]', ', edited');
  await page.click('.side .pchip .pst[data-action="plan-toggle"]');
  await sleep(900);
  await page.saved();
  data = (await page.api('api/data')).body;
  assert(data.days[today].recap === 'Smoke test recap, edited', 'recap edited on the server');
  assert(Object.values(data.tasks)[0].status === 'done' && Object.values(data.tasks)[0].doneOn === today, 'task marked done on the server');
  page.check('edit the entry and the task');

  /* A week's plan is still being made until the week before it is closed, at the latest until its Monday is over, and
     what is shifted until then is not logged. Closing last week here makes this week's plan stand on every weekday. */
  const weekClosed = `/^Week \\d+ is closed\\./.test(document.querySelector('#sheet .hint')?.textContent||'')`;
  await page.click('[data-nav="review"]');
  await page.click('[data-action="rv-kind"][data-k="week"]');
  await page.click('[data-action="rv-prev"]');
  await page.click('[data-action="rv-close"]');
  await page.wait(weekClosed, 'last week closed');
  await page.click('#sheet .acts [data-action="sheet-close"]');
  await page.click('[data-action="rv-this"]');
  await page.click('[data-nav="calendar"]');
  await page.wait(`document.querySelector('.side .pbands')&&!document.querySelector('#sheet .sheet')`, 'the calendar again');

  /* the plan: a session is planned, placed in a part of the day, ticked into the sport log,
     and something else is moved to tomorrow, which asks why */
  const drag = (from, to) => page.eval(`(()=>{const a=document.querySelector(${JSON.stringify(from)}),b=document.querySelector(${JSON.stringify(to)});if(!a||!b)return false;const dt=new DataTransfer();a.dispatchEvent(new DragEvent('dragstart',{bubbles:true,cancelable:true,dataTransfer:dt}));b.dispatchEvent(new DragEvent('dragover',{bubbles:true,cancelable:true,dataTransfer:dt}));b.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));a.dispatchEvent(new DragEvent('dragend',{bubbles:true}));return true;})()`);
  const planKind = kind => page.click(`.side .pin [data-action="plan-kind-pick"][data-v="${kind}"]`);
  const tomorrow = await page.eval(`(()=>{const [y,m,d]=${JSON.stringify(today)}.split('-').map(Number);const t=new Date(y,m-1,d+1);return t.getFullYear()+'-'+String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0');})()`);
  await page.click(`.side .pband[data-drop="slot:${today}:a"] .pl`);   // the part of the day itself takes a new item
  await planKind('sport');
  await page.type('.side .pin input', 'Running');
  await page.press('Enter');
  await planKind('people');
  await page.type('.side .pin input', 'Dinner out');
  await page.press('Enter');
  await page.wait(`document.querySelectorAll('.side .pband[data-drop$=":a"] .pchip[draggable]').length===2`, 'the two items in the afternoon');
  await page.press('Escape');
  await page.wait(`!document.querySelector('.side .pin')`, 'Escape closes the new item');

  /* an item that is dragged takes its place among the others while it is held: they make room, and it lands where
     it was shown, also behind the last one */
  const aft = `.side .pband[data-drop="slot:${today}:a"]`;
  const order = `[...document.querySelectorAll('${aft} .pchip[draggable] .ptt')].map(e=>e.textContent).join(' | ')`;
  const chipAt = (title, edge) => page.eval(`(()=>{const c=[...document.querySelectorAll('${aft} .pchip[draggable]')].find(c=>c.querySelector('.ptt').textContent===${JSON.stringify(title)}),r=c.getBoundingClientRect(),t=c.querySelector('.ptt').getBoundingClientRect();return {x:${edge === 'grip' ? 't.left+t.width/2' : edge === 'left' ? 'r.left+5' : 'r.right-5'},y:r.top+r.height/2};})()`);
  assert(await page.eval(order) === 'Running | Dinner out', 'the afternoon as it was planned: ' + await page.eval(order));
  let held = await page.drag(await chipAt('Running', 'grip'), [await chipAt('Dinner out', 'right')], `({order:${order},held:document.querySelector('${aft} .pchip.drg .ptt')?.textContent,first:Math.round(document.querySelector('${aft} .pchip[draggable]').getBoundingClientRect().left-document.querySelector('${aft} .pc').getBoundingClientRect().left)})`, 'server-2e-drag-held');
  assert(held.order === 'Dinner out | Running' && held.held === 'Running' && held.first === 0, 'while it is held, the item shows behind the other one, which has moved up to make room: ' + JSON.stringify(held));
  await page.wait(`${order}==='Dinner out | Running'&&!document.querySelector('.pchip.drg')`, 'let go behind the last item, it stays there');
  await page.saved();
  let placed = Object.values((await page.api('api/data')).body.plan).filter(r => r.date === today && r.part === 'a').sort((a, b) => a.order - b.order).map(r => r.title);
  assert(placed.join(' | ') === 'Dinner out | Running', 'the order reached the server: ' + placed.join(' | '));
  held = await page.drag(await chipAt('Running', 'grip'), [await chipAt('Dinner out', 'left')], order);
  assert(held === 'Running | Dinner out', 'held over the front half of the first item, it shows before it: ' + held);
  await page.wait(`${order}==='Running | Dinner out'&&!document.querySelector('.pchip.drg')`, 'and lands there');
  await page.saved();
  assert(!(await page.eval(`document.getElementById('why').classList.contains('show')`)), 'a new order within a part of the day asks nothing');
  /* a fixed time comes before the order: an item without one is never shown ahead of it, wherever it is held */
  const dinnerRow = Object.values((await page.api('api/data')).body.plan).find(r => r.title === 'Dinner out');
  const elsewhere = async doc => {
    assert(await page.eval(`fetch('api/data/plan/${dinnerRow.id}',{method:'PUT',headers:{'X-LifeOS':'1','Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(doc)})}).then(r=>r.status)`) === 200, 'the item changed on the server');
    await page.visibility('hidden');
    await page.visibility('visible');
  };
  await elsewhere({...dinnerRow, time: '19:00'});
  await page.wait(`document.querySelector('${aft} .pchip small')?.textContent==='19:00'&&${order}==='Dinner out | Running'`, 'the item with a time comes first');
  held = await page.drag(await chipAt('Running', 'grip'), [await chipAt('Dinner out', 'left')], order);
  assert(held === 'Dinner out | Running', 'held in front of an item with a fixed time, it still shows behind it: ' + held);
  await page.wait(`${order}==='Dinner out | Running'&&!document.querySelector('.pchip.drg')`, 'and that is where it lands');
  await page.saved();
  await elsewhere(dinnerRow);
  await page.wait(`!document.querySelector('${aft} .pchip small')&&${order}==='Running | Dinner out'`, 'without the time, the order as it was');
  /* into another part of the day, between the items that are there or behind them; let go beside the part, it lands
     where it was last shown */
  const mor = `.side .pband[data-drop="slot:${today}:m"]`;
  const names = band => page.eval(`[...document.querySelectorAll('${band} .pchip[draggable] .ptt')].map(e=>e.textContent).join(' | ')`);
  const inBand = (band, edge) => page.eval(`(()=>{const b=document.querySelector('${band}').getBoundingClientRect(),c=document.querySelector('${band} .pc').getBoundingClientRect();return ${edge === 'start' ? '{x:c.left+3,y:c.top+14}' : edge === 'end' ? '{x:c.right-60,y:c.top+14}' : '{x:b.left+b.width/2,y:b.bottom+3}'};})()`);
  assert(await names(mor) === '', 'nothing in the morning yet');
  await page.drag(await chipAt('Dinner out', 'grip'), [await inBand(mor, 'end')]);
  await page.wait(`!document.querySelector('.pchip.drg')`, 'the item let go');
  assert(await names(mor) === 'Dinner out' && await page.eval(order) === 'Running', 'an empty part of the day takes the item: ' + await names(mor));
  held = await page.drag(await chipAt('Running', 'grip'), [await inBand(mor, 'start')], `[...document.querySelectorAll('${mor} .pchip[draggable] .ptt')].map(e=>e.textContent).join(' | ')`);
  assert(held === 'Running | Dinner out', 'held at the start of another part, it shows in front of what is there: ' + held);
  await page.wait(`!document.querySelector('.pchip.drg')`, 'the item let go');
  assert(await names(mor) === 'Running | Dinner out' && await page.eval(order) === '', 'and lands there: ' + await names(mor));
  const back = async title => {
    const from = await page.eval(`(()=>{const t=[...document.querySelectorAll('${mor} .pchip[draggable] .ptt')].find(e=>e.textContent===${JSON.stringify(title)}).getBoundingClientRect();return {x:t.left+t.width/2,y:t.top+t.height/2};})()`);
    await page.drag(from, [await inBand(aft, 'end'), await inBand(aft, 'beside')]);
    await page.wait(`!document.querySelector('.pchip.drg')`, 'the item let go');
  };
  await back('Running');
  assert(await names(mor) === 'Dinner out' && await page.eval(order) === 'Running', 'let go just beside the part it was shown in, the item lands in it: ' + await page.eval(order));
  await back('Dinner out');
  assert(await names(mor) === '' && await page.eval(order) === 'Running | Dinner out', 'the afternoon as it was: ' + await page.eval(order));
  await page.saved();
  placed = Object.values((await page.api('api/data')).body.plan).filter(r => r.date === today && r.part === 'a').sort((a, b) => a.order - b.order).map(r => r.title);
  assert(placed.join(' | ') === 'Running | Dinner out' && !(await page.eval(`document.getElementById('why').classList.contains('show')`)), 'the server has the same order, and moving within a day asks nothing: ' + placed.join(' | '));
  page.check('a dragged item makes the others move aside and lands where it is shown');
  assert(await drag('.side .pband[data-drop$=":a"] .pchip[draggable]', `.side .pband[data-drop="slot:${today}:e"]`), 'drag onto the evening');
  await page.wait(`document.querySelector('.side .pband[data-drop$=":e"] .pchip')&&!document.getElementById('why').classList.contains('show')`, 'the session in the evening, with no question asked');
  await page.click('.side .pband[data-drop$=":e"] .pchip .pst');
  await page.wait(`document.querySelector('.side select[data-change="act-sport"]')?.value==='Running'`, 'the ticked session in the sport log');
  assert(await drag('.side .pband[data-drop$=":a"] .pchip[draggable]', `.cell[data-date="${tomorrow}"]`), 'drag onto tomorrow');
  await page.wait(`document.getElementById('why').classList.contains('show')`, 'the question why');
  await page.click('#why [data-v="Weather"]');
  await page.wait(`!document.getElementById('why').classList.contains('show')&&document.querySelector('.side .pchip.ghost')`, 'the reason taken, a trace left on the day');
  await page.saved();
  data = (await page.api('api/data')).body;
  const planned = Object.values(data.plan), logged = Object.values(data.plan_log), run = planned.find(x => x.kind === 'sport'), dinner = planned.find(x => x.kind === 'people'), smoke = planned.find(x => x.kind === 'task');
  assert(smoke && smoke.date === today && smoke.part === 'm' && data.tasks[smoke.ref].plannedFor === today, 'the task added in the morning is planned there');
  assert(planned.length === 3 && run.title === 'Running' && run.date === today && run.part === 'e' && run.status === 'done', 'the session is planned, placed and done on the server');
  assert(Object.keys(data.activities).length === 1 && data.activities[run.link].sport === 'Running' && data.activities[run.link].date === today, 'ticking it wrote the sport session it links to');
  assert(dinner.date === tomorrow && dinner.status === 'planned', 'the other item moved to tomorrow');
  const places = logged.filter(l => l.kind === 'place'), place = places.find(l => l.to.part === 'e'), move = logged.find(l => l.kind === 'move');
  assert(logged.length === 6 && places.length === 5 && places.every(l => l.reason === '') && place.planId === run.id, 'placing was logged without a reason: the session into the evening, and the two items dragged into the morning and back');
  assert(move.planId === dinner.id && move.reason === 'Weather' && move.timing === 'day' && move.from.date === today && move.to.date === tomorrow, 'moving was logged with its reason');
  const week = Object.values(data.periods).find(p => p.kind === 'week' && p.start <= today && p.end >= today);
  assert(week && Number.isFinite(week.planAt) && Array.isArray(week.planBase), 'the week has a committed plan');
  await page.click('.side [data-action="act-del"]');
  await page.wait(`document.querySelectorAll('.side .pchip.done').length===1`, 'the session back to planned once its log row is gone');
  await page.click('.side .pband[data-drop$=":e"] .pchip .ptt');
  await page.wait(`document.querySelector('.side .pband[data-drop$=":e"] .pmenu')&&!document.querySelector('#sheet .sheet')`, 'a small menu under the item, not a sheet');
  await page.click('.side .pmenu [data-action="plan-part"][data-v="m"]');
  await page.wait(`document.querySelector('.side .pband[data-drop$=":m"] .pmenu')`, 'the item and its menu moved to the morning');
  await page.click('.side .plab');
  await page.wait(`!document.querySelector('.side .pmenu')`, 'a click elsewhere closes the menu');
  page.check('plan, place, tick, move with a reason, the item menu');

  /* planning: next week is laid out in this week's review. Until that review is closed the plan is still being made:
     shifting an item from day to day is not logged, asks nothing and leaves no trace. Once it stands, a move asks why,
     takes a reason typed in and offers it again; re-planned ahead of its day, the item leaves no trace on that day. */
  const plus = (iso, n) => { const [y, m, d] = iso.split('-').map(Number), t = new Date(y, m - 1, d + n); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
  const nextMon = plus(today, 7 - (new Date(...today.split('-').map((x, i) => i === 1 ? x - 1 : Number(x))).getDay() + 6) % 7);
  const slot = (d, part) => `.pgrid7 .wb[data-drop="slot:${plus(nextMon, d)}:${part}"]`;
  await page.saved();
  const logsBefore = Object.keys((await page.api('api/data')).body.plan_log).length;
  await page.click('[data-nav="review"]');
  await page.wait(`document.querySelector(${JSON.stringify(slot(1, 'm'))})&&document.querySelector('[data-action="rv-close"]')`, 'this week\'s review, with next week to plan');
  await page.click(`.ptray .pplus[data-at="w:${nextMon}"]`);
  await page.click('.ptray .pin [data-action="plan-kind-pick"][data-v="event"]');
  await page.type('.ptray .pin input', 'Plan ahead');
  await page.press('Enter');
  await page.press('Escape');
  await page.wait(`document.querySelector('.ptray .pchip[draggable]')&&!document.querySelector('.ptray .pin')`, 'an item for sometime next week');
  /* in the week the items of a part of a day stand one above the other: one that is dragged there shows above or
     below the others, they make room, and it lands where it was shown */
  await page.click(`.ptray .pplus[data-at="w:${nextMon}"]`);
  await page.type('.ptray .pin input', 'Plan more');
  await page.press('Enter');
  await page.press('Escape');
  await page.wait(`document.querySelectorAll('.ptray .pchip[draggable]').length===2&&!document.querySelector('.ptray .pin')`, 'a second item for sometime next week');
  await page.eval(`document.querySelector('.ptray').scrollIntoView({block:'center'})`);
  const chipIn = (root, title, fy = 0.5) => page.eval(`(()=>{const c=[...document.querySelectorAll(${JSON.stringify(root + ' .pchip[draggable]')})].find(c=>c.querySelector('.ptt').textContent===${JSON.stringify(title)}),r=c.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height*${fy}};})()`);
  const cell = sel => page.eval(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,seen:r.top>=0&&r.bottom<=innerHeight};})()`);
  const tue = `[...document.querySelectorAll(${JSON.stringify(slot(1, 'm') + ' .pchip[draggable] .ptt')})].map(e=>e.textContent).join(' | ')`;
  const let_go = () => page.wait(`!document.querySelector('.pchip.drg')`, 'the item let go');
  assert((await cell(slot(1, 'm'))).seen && (await cell('.ptray')).seen, 'Tuesday and the tray are both on the screen');
  await page.drag(await chipIn('.ptray', 'Plan ahead'), [await cell(slot(1, 'm'))]);
  await let_go();
  assert(await page.eval(tue) === 'Plan ahead' && await page.eval(`document.querySelectorAll('.ptray .pchip[draggable]').length`) === 1, 'dragged from the tray, placed on Tuesday morning: ' + await page.eval(tue));
  let stacked = await page.drag(await chipIn('.ptray', 'Plan more'), [await chipIn(slot(1, 'm'), 'Plan ahead', 0.2)], `({order:${tue},small:document.querySelector(${JSON.stringify(slot(1, 'm') + ' .pchip.drg')})?.classList.contains('sm')})`, 'server-2f-drag-held-week');
  assert(stacked.order === 'Plan more | Plan ahead' && stacked.small === true, 'held over the upper half of an item in the week, it shows above it, at the size of the week: ' + JSON.stringify(stacked));
  await let_go();
  assert(await page.eval(tue) === 'Plan more | Plan ahead', 'and lands above it: ' + await page.eval(tue));
  stacked = await page.drag(await chipIn(slot(1, 'm'), 'Plan more'), [await chipIn(slot(1, 'm'), 'Plan ahead', 0.8)], tue);
  assert(stacked === 'Plan ahead | Plan more', 'held over the lower half, it shows below: ' + stacked);
  await let_go();
  assert(await page.eval(tue) === 'Plan ahead | Plan more', 'and lands below: ' + await page.eval(tue));
  await page.drag(await chipIn(slot(1, 'm'), 'Plan more'), [await cell('.ptray')]);
  await let_go();
  assert(await page.eval(tue) === 'Plan ahead' && await page.eval(`document.querySelector('.ptray .pchip[draggable] .ptt')?.textContent`) === 'Plan more', 'dragged back to the tray, it is for sometime that week again');
  await page.wait(`document.querySelector(${JSON.stringify(slot(1, 'm') + ' .pchip')})`, 'placed on Tuesday');
  assert(await drag(slot(1, 'm') + ' .pchip[draggable]', slot(3, 'a')), 'drag on to Thursday afternoon');
  await page.wait(`document.querySelector(${JSON.stringify(slot(3, 'a') + ' .pchip')})`, 'shifted to Thursday');
  await sleep(300);
  assert(await page.eval(`!document.getElementById('why').classList.contains('show')&&!document.querySelector('.pgrid7 .pchip.ghost')`), 'shifting while planning asks nothing and leaves no trace');
  await page.saved();
  assert(Object.keys((await page.api('api/data')).body.plan_log).length === logsBefore, 'and nothing of it is logged');
  await page.click('[data-action="rv-close"]');
  await page.wait(weekClosed, 'this week closed, which commits the plan of the next');
  await page.click('#sheet .acts [data-action="sheet-close"]');
  await page.wait(`!document.querySelector('#sheet .sheet')&&document.querySelector('[data-action="rv-reopen"]')`, 'the review again');
  assert(await drag(slot(3, 'a') + ' .pchip[draggable]', slot(4, 'e')), 'drag on to Friday evening');
  await page.wait(`document.getElementById('why').classList.contains('show')`, 'once the plan stands, a move asks why');
  await page.click('#why [data-action="plan-why-own"]');
  await page.wait(`document.activeElement===document.querySelector('#why input')`, 'a field for a reason of your own');
  await page.type('#why input', 'Dentist');
  await page.click('.rv-head h1');
  await sleep(200);
  assert(await page.eval(`document.querySelector('#why.show input')?.value==='Dentist'`), 'the field and its text stay when something else is pressed');
  await page.shot('server-2a-why-own');
  await page.click('#why input');
  await page.press('Enter');
  await page.wait(`!document.getElementById('why').classList.contains('show')`, 'the typed reason taken');
  assert(await page.eval(`!document.querySelector('.pgrid7 .pchip.ghost')`), 're-planned ahead of its day, the item leaves no trace on the day it left');
  await page.click(slot(4, 'e') + ' .pchip .ptt');
  await page.wait(`document.querySelector('#sheet .tpb[data-f="why"] .tag')?.textContent==='Dentist'&&!document.querySelector('select[data-change="plan-why-set"]')`, 'the reason as a tag in the history of the item');
  await page.click('#sheet .tpb[data-f="why"]');
  await page.wait(`document.querySelector('#sheet .tpw.on .pop .pt.on')?.textContent==='Dentist'&&document.querySelector('#sheet .tpw.on .pop input[data-enter="plan-why"]')`, 'pressed, it opens a small menu: the reasons, the typed one among them, and a field for another');
  const inSheet = await page.eval(`(()=>{const sh=document.querySelector('#sheet .sheet'),a=sh.getBoundingClientRect(),b=sh.querySelector('.tpw.on .pop').getBoundingClientRect();return sh.scrollWidth<=sh.clientWidth+1&&b.left>=a.left&&b.right<=a.right&&b.top>=a.top&&b.bottom<=a.bottom+1?'':JSON.stringify({sw:sh.scrollWidth,cw:sh.clientWidth,sheet:[a.left,a.top,a.right,a.bottom].map(Math.round),menu:[b.left,b.top,b.right,b.bottom].map(Math.round),cls:sh.querySelector('.tpw.on .pop').className});})()`);
  assert(inSheet === '', 'the menu lies inside the sheet, whole, and the sheet does not scroll sideways: ' + inSheet);
  await page.shot('server-2b-reason-menu');
  await page.click('#sheet .tpw.on .pop .pt[data-v="Weather"]');
  await page.wait(`document.querySelector('#sheet .tpb[data-f="why"] .tag')?.textContent==='Weather'&&!document.querySelector('#sheet .pop')`, 'another reason chosen from the menu');
  await page.click('#sheet .tpb[data-f="why"]');
  await page.type('#sheet .tpw.on .pop input', 'Dentist again');
  await page.press('Enter');
  await page.wait(`document.querySelector('#sheet .tpb[data-f="why"] .tag')?.textContent==='Dentist again'&&!document.querySelector('#sheet .pop')`, 'or typed into the menu');
  await page.press('Escape');
  await page.wait(`!document.querySelector('#sheet .sheet')`, 'the item closed');
  await page.click('.pdev .tpb[data-f="why"]');
  await page.wait(`[...document.querySelectorAll('.pdev .tpw.on .pop .pt')].some(b=>b.dataset.v==='Dentist again')`, 'a reason typed once is offered again, here for what changed this week');
  await page.shot('server-2c-what-changed');
  await page.press('Escape');
  await page.saved();
  data = (await page.api('api/data')).body;
  const ahead = Object.values(data.plan_log).filter(l => l.title === 'Plan ahead');
  assert(ahead.length === 1 && ahead[0].kind === 'move' && ahead[0].timing === 'ahead' && ahead[0].reason === 'Dentist again' && ahead[0].from.date === plus(nextMon, 3) && ahead[0].to.date === plus(nextMon, 4), 'only the move made after the commit is in the log, with the typed reason: ' + JSON.stringify(ahead));
  await page.click('[data-action="rv-reopen"]');
  await page.saved();
  await page.click('[data-nav="calendar"]');
  await page.wait(`document.querySelector('.side .pbands')`, 'the calendar again');
  page.check('planning is not logged; a later move asks why and takes a typed reason');

  /* the data survives a reload, and comes back from the server */
  await page.reload();
  await page.ready();
  await page.wait(`document.querySelector('.side .rb.on[data-n="4"]')&&document.querySelector('.side textarea[data-field="recap"]').value==='Smoke test recap, edited'`, 'the saved entry after a reload');
  page.check('reload shows the saved data');

  /* a change made elsewhere shows up when the tab becomes visible again */
  await page.eval(`fetch('api/data/tasks/t_elsewhere',{method:'PUT',headers:{'X-LifeOS':'1','Content-Type':'application/json'},body:JSON.stringify({id:'t_elsewhere',title:'Added on the phone',description:'',status:'todo',priority:'none',area:'',plannedFor:${JSON.stringify(today)},doneOn:null,subtasks:[],createdAt:Date.now()})}).then(r=>r.status)`);
  await page.visibility('hidden');
  await page.visibility('visible');
  await page.wait(`[...document.querySelectorAll('.side .pchip .ptt')].some(e=>e.textContent==='Added on the phone')`, 'the task written by another device');
  page.check('refresh on becoming visible');

  /* three priorities: a to-do still marked urgent from before sits under High */
  await page.eval(`fetch('api/data/tasks/t_urgent',{method:'PUT',headers:{'X-LifeOS':'1','Content-Type':'application/json'},body:JSON.stringify({id:'t_urgent',title:'Marked urgent long ago',description:'',status:'todo',priority:'urgent',area:'',plannedFor:null,doneOn:null,subtasks:[],createdAt:Date.now()})}).then(r=>r.status)`);
  await page.visibility('hidden');
  await page.visibility('visible');
  await page.click('[data-nav="tasks"]');
  await page.click('[data-action="task-view"][data-v="priority"]');
  await page.wait(`[...document.querySelectorAll('.kcol[data-drop="prio:high"] .kcard')].some(e=>e.textContent.includes('Marked urgent long ago'))&&!document.querySelector('.kcol[data-drop="prio:urgent"]')`, 'a to-do marked urgent shows under High, and there is no Urgent column');
  await page.click('[data-nav="calendar"]');
  await page.wait(`document.querySelector('.side .editor')`, 'the calendar again');
  page.check('an older urgent to-do counts as high');

  /* delete */
  await page.click('.side [data-action="ppl-del"]');
  await page.eval(`[...document.querySelectorAll('.side .pchip .ptt')].find(e=>e.textContent.includes('Smoke task')).click()`);
  await page.click('.side .pmenu [data-action="plan-open"]');
  await page.click('#sheet [data-action="task-open"]');
  await page.click('#sheet [data-action="task-del"]');
  await page.wait(`!document.querySelector('#sheet .sheet')`, 'the sheets to close');
  await page.saved();
  data = (await page.api('api/data')).body;
  assert(Object.keys(data.people_log).length === 0, 'people row deleted on the server');
  assert(Object.values(data.tasks).every(t => t.title !== 'Smoke task'), 'task deleted on the server');
  page.check('delete the people row and the task');

  /* every view renders */
  for (const view of ['review', 'tasks', 'calendar']) {
    await page.click(`[data-nav="${view}"]`);
    await page.wait(`location.hash==='#${view}'&&document.getElementById('app').children.length>0`, view + ' view');
  }
  await page.click('[data-action="rv-kind"][data-k="month"]').catch(() => {});
  page.check('calendar, review and tasks views');

  /* the map is saved like everything else: the text about me, an island where it was put, an item on it */
  const press = async (x, y) => { await page.mouse('mouseMoved', x, y, {buttons: 0}); await page.mouse('mousePressed', x, y); await page.mouse('mouseReleased', x, y); };
  await page.click('[data-nav="map"]');
  await page.wait(`location.hash==='#map'&&document.querySelectorAll('#gmap .gn').length===1&&document.querySelector('#gmap .gn.me')`, 'an empty map: me alone');
  await sleep(300);
  await page.click('#gmap .gn.me');
  await page.wait(`document.querySelector('#gcard textarea[data-field="notes"]')`, 'the card of me');
  await sleep(350);
  await page.type('#gcard textarea[data-field="notes"]', 'Smoke test about me');
  await page.click('#gcard [data-action="goal-close"]');
  await page.wait(`!document.getElementById('gcard')`, 'the card closed');
  const spot = await page.eval(`(()=>{const b=document.getElementById('gmap').getBoundingClientRect();return {x:b.left+b.width/2+260,y:b.top+b.height/2-120};})()`);
  await press(spot.x, spot.y);
  await page.click('#gadd [data-action="map-new"][data-v="area"]');
  await page.wait(`document.activeElement?.matches('#gcard input[data-field="title"]')`, 'a new island, its name ready');
  await page.cdp('Input.insertText', {text: 'Smoke area'});
  await page.press('Enter');
  await page.wait(`!document.getElementById('gcard')&&document.querySelector('#gmap .gn.hub .gl')?.textContent==='Smoke area'`, 'the island on the map');
  assert(await page.eval(`(()=>{const r=document.querySelector('#gmap .gn.hub .bub').getBoundingClientRect();return Math.abs(r.left+r.width/2-${spot.x})<3&&Math.abs(r.top+r.height/2-${spot.y})<3;})()`), 'the island sits where the map was pressed');
  await page.click('#gmap .gn.hub');
  await page.wait(`document.querySelector('#gcard .gkadd[data-v="item"]')`, 'the card of the island');
  await sleep(350);                         // a card pops in: nothing in it is pressed before it stands still
  await page.click('#gcard .gkadd[data-v="item"]');
  await page.wait(`document.activeElement?.matches('#gcard input[data-field="title"]')&&document.querySelectorAll('#gmap .gn.it').length===1`, 'an item on the island, its title ready');
  await page.cdp('Input.insertText', {text: 'Smoke item'});
  await sleep(350);
  await page.type('#gcard input[data-field="why"]', 'To see it saved');
  await page.click('#gcard [data-action="goal-close"]');
  await sleep(900);                         // the typing debounce
  await page.saved();
  let goals = Object.values((await page.api('api/data')).body.goals), area = goals.find(g => g.kind === 'area'), item = goals.find(g => g.kind === 'item');
  assert(goals.length === 3 && goals.some(g => g.id === 'me' && g.kind === 'me' && g.notes === 'Smoke test about me'), 'the text about me reached the server: ' + JSON.stringify(goals));
  assert(area && area.title === 'Smoke area' && area.parent === null && /^#[0-9A-F]{6}$/i.test(area.color) && area.x > 0 && area.y < 0, 'the island reached the server with its place, to the right of me and above: ' + JSON.stringify(area));
  assert(item && item.title === 'Smoke item' && item.parent === area.id && item.why === 'To see it saved' && Array.isArray(item.links), 'the item reached the server: ' + JSON.stringify(item));
  await page.reload();
  await page.ready();
  await page.wait(`location.hash==='#map'&&document.querySelector('#gmap .gn.hub .gl')?.textContent==='Smoke area'&&document.querySelector('#gmap .gn.it.full text:not(.gi)')?.textContent==='Smoke item'`, 'the map after a reload');
  await page.shot('server-2d-map');
  await page.click('#gmap .gn.hub');
  await page.wait(`document.querySelector('#gcard [data-action="goal-del"]')`, 'the card of the island again');
  await sleep(350);
  await page.click('#gcard [data-action="goal-del"]');
  await page.wait(`/the 1 thing in it/.test(document.querySelector('#gcard [data-action="goal-del"]')?.textContent||'')`, 'deleting an island says what goes with it and asks once more');
  await page.click('#gcard [data-action="goal-del"]');
  await page.wait(`!document.getElementById('gcard')&&document.querySelectorAll('#gmap .gn').length===1`, 'the island and its item gone');
  await page.saved();
  goals = Object.values((await page.api('api/data')).body.goals);
  assert(goals.length === 1 && goals[0].id === 'me', 'the island and its item deleted on the server: ' + JSON.stringify(goals));
  page.check('the map: saved, loaded again, deleted');

  /* export downloads a real file; importing it back goes through the server in one request */
  await page.click('#gear');
  await page.wait(`[...document.querySelectorAll('.sec h2')].some(h=>h.textContent==='Security')`, 'the Security section');
  await page.eval(`document.querySelector('.sec .devrow').scrollIntoView({block:'center'})`);
  await page.shot('server-3-settings-security');
  const hint = await page.eval(`document.querySelector('.schema .hint').textContent`);
  assert(/on your own server/.test(hint), 'storage hint describes server mode: ' + hint);
  const side = async (percent, zoom) => {
    await page.eval(`(()=>{const r=document.querySelector('input[data-theme="side"]');r.value='${percent}';r.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await page.wait(`getComputedStyle(document.documentElement).getPropertyValue('--side-z').trim()==='${zoom}'`, 'the day panel at ' + percent + ' percent');
    await sleep(700);
    await page.saved();
    assert(Number((await page.api('api/data')).body.settings.main.theme.side) === percent, 'the size of the day panel is saved with the theme');
  };
  assert(await page.eval(`document.querySelector('input[data-theme="side"]').value`) === '92', 'the day panel starts a little smaller than drawn');
  await side(100, '1');
  await side(92, '0.92');
  await page.click('.schema details > summary');
  await page.click('[data-action="export-all"]');
  const file = await nextDownload();
  const exported = JSON.parse(readFileSync(file, 'utf8'));
  assert(/^life-os-\d{4}-\d\d-\d\d\.json$/.test(path.basename(file)), 'export file name: ' + path.basename(file));
  assert(Object.keys(exported).length === 12 && exported.days[today].rating === 4, 'export holds the twelve collections');
  const {result} = await page.cdp('Runtime.evaluate', {expression: `document.querySelector('input[data-import="__all"]')`});
  const before = page.requests.length;
  await page.cdp('DOM.setFileInputFiles', {files: [file], objectId: result.objectId});
  await page.toast('Imported ' + Object.values(exported).reduce((n, c) => n + Object.keys(c).length, 0) + ' rows');
  const sent = page.requests.slice(before).filter(r => r.includes('/api/'));
  assert(sent.length === 1 && sent[0] === 'POST ' + base + '/api/import', 'import is one request: ' + JSON.stringify(sent));
  assert(JSON.stringify((await page.api('api/data')).body) === JSON.stringify(exported), 'export, import, export gives the same data');
  page.check('export to a file and import it again');

  /* encrypted backup: the password is checked by the server, the file is sealed in the browser */
  const openDialog = async () => {
    if (!(await page.eval(`document.querySelector('.schema details').open`))) await page.click('.schema details > summary');
    await page.click('[data-action="backup-open"]');
    await page.wait(`!!document.querySelector('#sheet [data-sk="pw"]')`, 'the backup dialog');
  };
  await openDialog();
  await page.type('#sheet [data-sk="pw"]', 'not the password');
  await page.click('[data-action="backup-go"]');
  await page.toast('Wrong password.');
  await page.click('#sheet [data-action="sheet-close"]');
  await openDialog();
  await page.type('#sheet [data-sk="pw"]', PASSWORD);
  await page.press('Enter');
  const backupFile = await nextDownload();
  assert(/^life-os-backup-\d{4}-\d\d-\d\d-\d{4}\.json$/.test(path.basename(backupFile)), 'backup file name: ' + path.basename(backupFile));
  await page.wait(`!document.querySelector('#sheet [data-sk="pw"]')`, 'the backup dialog to close');
  const sealed = readFileSync(backupFile, 'utf8');
  const envelope = JSON.parse(sealed);
  assert(envelope.lifeos_backup === 1 && envelope.kdf === 'PBKDF2-HMAC-SHA256' && envelope.cipher === 'AES-256-GCM' && envelope.iterations >= 600000, 'backup header: ' + sealed.slice(0, 160));
  const locked = Buffer.from(envelope.data, 'base64');
  assert(!locked.includes('"days"') && !locked.includes(today) && !sealed.includes('"days"'), 'the backup file shows nothing of its contents');
  assert(JSON.stringify(JSON.parse(openBackup(envelope, PASSWORD))) === JSON.stringify(exported), 'the backup opens with the password and holds the same data as the export');
  let opened = true;
  try { openBackup(envelope, 'not the password'); } catch (e) { opened = false; }
  assert(!opened, 'a wrong password must not open the backup');
  const tampered = Object.assign({}, envelope, {data: envelope.data.slice(0, 40) + (envelope.data[40] === 'A' ? 'B' : 'A') + envelope.data.slice(41)});
  opened = true;
  try { openBackup(tampered, PASSWORD); } catch (e) { opened = false; }
  assert(!opened, 'a changed backup file must not open');
  /* importing the encrypted file asks for its password first */
  const pickFile = async file => {                      // the page is drawn again after every dialog, so look the input up each time
    const picker = await page.cdp('Runtime.evaluate', {expression: `document.querySelector('input[data-import="__all"]')`});
    await page.cdp('DOM.setFileInputFiles', {files: [file], objectId: picker.result.objectId});
  };
  const beforeImport = page.requests.length;
  await pickFile(backupFile);
  await page.wait(`document.querySelector('#sheet h2')?.textContent==='Open backup'`, 'the dialog that asks for the backup password');
  await page.type('#sheet [data-sk="pw"]', 'not the password');
  await page.click('[data-action="backup-go"]');
  await page.toast('That password does not open this backup.');
  assert(!page.requests.slice(beforeImport).some(r => r.includes('/api/')), 'a wrong backup password sends nothing to the server');
  await page.click('#sheet [data-action="sheet-close"]');
  await pickFile(backupFile);
  await page.wait(`document.querySelector('#sheet h2')?.textContent==='Open backup'`, 'the dialog again');
  await page.type('#sheet [data-sk="pw"]', PASSWORD);
  await page.click('[data-action="backup-go"]');
  await page.toast('Imported ' + Object.values(exported).reduce((n, c) => n + Object.keys(c).length, 0) + ' rows');
  assert(JSON.stringify((await page.api('api/data')).body) === JSON.stringify(exported), 'importing the backup gives the same data');
  page.check('encrypted backup: save, open outside the app, import', [403]);

  /* closing a week offers the backup; "Not now" leaves the week closed */
  await page.click('[data-nav="review"]');
  await page.click('[data-action="rv-kind"][data-k="week"]');
  await page.click('[data-action="rv-close"]');
  await page.wait(`/^Week \\d+ is closed\\./.test(document.querySelector('#sheet .hint')?.textContent||'')`, 'the backup offer after closing a week');
  await page.shot('server-3b-close-week-backup');
  await page.click('#sheet .acts [data-action="sheet-close"]');
  await page.wait(`!document.querySelector('#sheet [data-sk="pw"]')&&!!document.querySelector('[data-action="rv-reopen"]')`, 'the closed week without the dialog');
  await page.saved();
  assert(Object.values((await page.api('api/data')).body.periods).some(p => p.closedAt), 'the week is closed on the server');
  await page.click('[data-action="rv-reopen"]');
  await page.saved();
  await page.click('[data-action="rv-kind"][data-k="month"]');
  await page.click('[data-action="rv-close"]');
  await page.wait(`!!document.querySelector('[data-action="rv-reopen"]')`, 'the closed month');
  assert(!(await page.eval(`!!document.querySelector('#sheet [data-sk="pw"]')`)), 'closing a month does not offer a backup');
  await page.click('[data-action="rv-reopen"]');
  await page.saved();
  await page.click('#gear');
  await page.wait(`[...document.querySelectorAll('.sec h2')].some(h=>h.textContent==='Security')`, 'the Security section again');
  page.check('closing a week offers a backup');

  /* settings: all fonts come from this origin */
  await page.click('[data-action="font-toggle"]');
  await page.wait(`document.querySelectorAll('link[id^="font-"]').length===8`, 'the font stylesheets');
  await page.click('[data-font="Lora"]');
  await page.eval(`document.fonts.ready`);
  await page.wait(`document.fonts.check('15px "Lora"')`, 'the Lora font');
  await page.click('[data-action="font-toggle"]');
  await page.click('[data-font="Instrument Sans"]');
  await page.saved();
  page.check('font picker loads local fonts only');

  /* what is typed into an add field but not added yet is kept while the app is open (a task there is a to-do card at once, so an event) */
  const security = () => page.wait(`[...document.querySelectorAll('.sec h2')].some(h=>h.textContent==='Security')`, 'Settings');
  await page.click('[data-nav="calendar"]');
  await page.click(`.side .pband[data-drop="slot:${today}:m"] .pplus`);
  await page.click('.side .pin [data-action="plan-kind-pick"][data-v="event"]');
  await page.wait(`document.querySelector('.side .pin input[data-enter="plan-add"][data-kind="event"]')&&!document.querySelector('.side .pin .ntodo')`, 'the field takes an event, and the empty to-do card is gone');
  await page.type('.side .pin input', 'A draft that is not added');
  await page.click('#gear');
  await security();
  await page.click('[data-nav="calendar"]');
  await page.wait(`document.querySelector('.side .pin input')?.value==='A draft that is not added'`, 'the draft kept across views');
  await page.click('#gear');
  await security();
  page.check('a draft survives a change of view');

  /* lock when leaving the app; unlocking brings the data back */
  await page.relock(0);
  await page.click('[data-nav="map"]');
  await page.click('#gmap .gn.me');
  await page.wait(`document.querySelector('#gcard textarea[data-field="notes"]')?.value==='Smoke test about me'`, 'the map, the card of me open on it');
  await page.visibility('hidden');
  await page.gate('.pgrid[data-pat="unlock"]');
  await page.visibility('visible');
  await page.shot('server-4-locked');
  assert(await page.eval(`document.getElementById('app').innerHTML===''&&document.getElementById('sheet').innerHTML===''`), 'no data is left in the page while locked');
  assert(!(await page.eval(`document.documentElement.outerHTML`)).includes('Smoke test about me'), 'nothing of the map is left in the page while locked');
  assert(!(await page.eval(`document.body.innerText`)).includes('Smoke test recap'), 'no journal text is visible while locked');
  assert(!(await page.eval(`document.documentElement.outerHTML`)).includes('A draft that is not added'), 'nothing typed is left in the page while locked');
  await page.wait(`fetch('api/auth/state').then(r=>r.json()).then(s=>s.locked===true)`, 'the server to report the session as locked');
  await page.draw('#gate .pgrid', PATTERN);
  await page.ready();
  await page.wait(`location.hash==='#map'&&document.querySelector('#gmap .gn.me')&&!document.getElementById('gcard')`, 'the map after unlocking; the card that was open went with the data');
  await page.click('#gear');
  await page.wait(`location.hash==='#settings'&&document.querySelector('[data-change="sec-relock"]')?.value==='0'`, 'settings after unlocking');
  await page.click('[data-nav="calendar"]');
  await page.wait(`document.querySelector('.side .pin input')?.value===''`, 'the draft was dropped when the device locked');
  await page.press('Escape');
  await page.click('#gear');
  await security();
  page.check('lock on leaving, unlock with the pattern');

  await page.reload();                      // "when I leave": a fresh page starts locked
  await page.gate('.pgrid[data-pat="unlock"]');
  await page.cdp('Emulation.setTouchEmulationEnabled', {enabled: true});
  await page.swipe('#gate .pgrid', PATTERN);
  await page.ready();
  await page.cdp('Emulation.setTouchEmulationEnabled', {enabled: false});
  await page.click('[data-nav="calendar"]');
  await page.wait(`document.querySelector('.side .rb.on[data-n="4"]')`, 'the data after unlocking by touch');
  page.check('fresh page starts locked; unlock by touch');

  /* refused attempts: these provoke 4xx answers on purpose */
  await page.click('#gear');
  await page.relock(300);
  await page.eval(`fetch('api/auth/lock',{method:'POST',headers:{'X-LifeOS':'1'}}).then(r=>r.status)`);
  assert((await page.api('api/data')).status === 423, 'a locked session gets no data');
  await page.reload();
  await page.gate('.pgrid[data-pat="unlock"]');
  await page.draw('#gate .pgrid', WRONG);
  await page.wait(`/Wrong pattern\\. 4 tries left/.test(document.getElementById('gmsg').textContent)`, 'the wrong-pattern message');
  await page.shot('server-5-wrong-pattern');
  await sleep(750);
  await page.click('#gate [data-action="gate-use-password"]');
  await page.gate('form[data-gate="login"]');
  await page.type('#gate [data-g="pw"]', 'not the password');
  await page.press('Enter');
  await page.wait(`/Wrong password/.test(document.getElementById('gmsg').textContent)`, 'the wrong-password message');
  await page.shot('server-6-login');
  await page.click('#gate [data-action="gate-use-quick"]');
  await page.gate('.pgrid[data-pat="unlock"]');
  await page.draw('#gate .pgrid', PATTERN);
  await page.ready();
  page.check('wrong pattern and wrong password are refused', [403, 423]);

  /* change the pattern and the password, then sign out and back in */
  await page.click('#gear');
  await page.click('[data-action="sec-pattern"]');
  await page.type('#sheet [data-sk="cur"]', PASSWORD);
  const second = [2, 5, 8, 7, 6];
  await page.draw('#sheet .pgrid', second);
  await page.wait(`/again/.test(document.querySelector('#sheet .sheet').textContent)`, 'the prompt to repeat the new pattern');
  await page.shot('server-7-pattern-sheet');
  await page.draw('#sheet .pgrid', second);
  await page.wait(`/Pattern ready/.test(document.querySelector('#sheet .sheet').textContent)`, 'the new pattern to be accepted');
  assert(await page.eval(`document.querySelector('#sheet [data-sk="cur"]').value`) === PASSWORD, 'the typed password survives the sheet redraw');
  await page.click('#sheet [data-action="sec-pattern-save"]');
  await page.toast('Pattern saved');
  const newPassword = PASSWORD + ' two';
  await page.click('[data-action="sec-password"]');
  await page.type('#sheet [data-sk="cur"]', PASSWORD);
  await page.type('#sheet [data-sk="p1"]', newPassword);
  await page.type('#sheet [data-sk="p2"]', newPassword);
  await page.click('#sheet [data-action="sec-password-save"]');
  await page.toast('Password changed');
  await page.click('[data-action="sec-signout"]');
  await page.gate('form[data-gate="login"]');
  assert(await page.eval(`document.getElementById('app').innerHTML===''`), 'nothing is rendered after signing out');
  await page.type('#gate [data-g="pw"]', newPassword);
  await page.press('Enter');
  await page.ready();
  await page.eval(`fetch('api/auth/lock',{method:'POST',headers:{'X-LifeOS':'1'}}).then(r=>r.status)`);
  await page.reload();
  await page.gate('.pgrid[data-pat="unlock"]');
  await page.draw('#gate .pgrid', second);
  await page.ready();
  page.check('change pattern and password, sign out, sign in');

  const manifest = await page.cdp('Page.getAppManifest');
  assert(manifest.url.endsWith('/manifest.webmanifest') && !manifest.errors.length, 'manifest loads without errors');
  assert(JSON.parse(manifest.data).name === 'Life OS' && JSON.parse(manifest.data).display === 'standalone', 'manifest names the app and opens it standalone');
  const install = (await page.cdp('Page.getInstallabilityErrors')).installabilityErrors.map(e => e.errorId);
  log('installability: ' + (install.length ? install.join(', ') : 'no errors'));
  assert(!page.requests.some(r => r.includes('demo.js')), 'server mode never asks for the demo data');
  page.check('web app manifest');
}

/* ---------- demo mode ---------- */
async function demoMode(browser) {
  console.log('Demo mode');
  const live = process.env.DEMO_URL;                    // test a published demo instead of the local files
  const origin = live ? new URL(live).origin : await startStatic();
  const base = live || origin + '/life-os/';
  const page = await browser.page(origin);
  const nextDownload = await downloads(browser, page);
  await page.goto(base);
  await page.ready();
  assert(await page.eval(`document.getElementById('status').textContent`) === 'Example data', 'status says "Example data"');
  const banner = await page.eval(`document.querySelector('.banner.demo')?.innerText||''`);
  assert(/Example data/.test(banner) && /not saved|Nothing you change here is saved/.test(banner), 'banner explains the demo: ' + banner);
  assert(await page.eval(`!!document.querySelector('.banner.demo a[href^="https://github.com/"]')`), 'banner links to the repository');
  assert(await page.eval(`!document.getElementById('gate').classList.contains('show')`), 'no login in demo mode');
  const rated = await page.eval(`document.querySelectorAll('.mblock .cell.rated:not(.out)').length`);
  assert(rated >= 40, 'the calendar shows rated days: ' + rated);
  assert(await page.eval(`document.querySelectorAll('.side .hb').length`) >= 5, 'habits in the day editor');
  await page.eval(`document.fonts.ready`);
  assert(await page.eval(`document.fonts.check('15px "Instrument Sans"')&&document.fonts.check('20px "Material Symbols Outlined"')`), 'fonts load under a sub-path');
  await page.shot('demo-1-calendar');
  /* the day's Tasks row: + Add opens the new to-do card in place, as on the board; one closed without a title is dropped */
  const dayChips = `document.querySelectorAll('.side .ptasks .pchip').length`;
  const chips0 = await page.eval(dayChips);
  const dayCard = '.side .ptasks .ntodo .kcard.open .tte';
  await page.click('.side .ptasks .tadd');
  await page.wait(`document.activeElement===document.querySelector(${JSON.stringify(dayCard)})&&!document.querySelector('#sheet .sheet')`, '+ Add in the Tasks row opens a new to-do card in place, the title ready');
  await page.cdp('Input.insertText', {text: 'Smoke day task'});
  await page.press('Escape');               // the first Escape leaves the title, the second closes the card
  await page.press('Escape');
  await page.wait(`!document.querySelector('.side .ptasks .ntodo')&&[...document.querySelectorAll('.side .ptasks .pchip .ptt')].some(e=>e.textContent==='Smoke day task')`, 'Escape closes the card, and the new to-do sits in the day’s Tasks row');
  await page.click('.side .ptasks .tadd');
  await page.wait(`document.activeElement===document.querySelector(${JSON.stringify(dayCard)})`, 'another new to-do card');
  await page.press('Escape');
  await page.press('Escape');
  await page.wait(`!document.querySelector('.side .ptasks .ntodo')&&${dayChips}===${chips0 + 1}`, 'a new to-do closed without a title is dropped');
  /* the to-dos of the day are put in sequence the same way as the items in a part of it: the one that is dragged
     takes its place while it is held, and stays there */
  await page.click('.side .ptasks .tadd');
  await page.wait(`document.activeElement===document.querySelector(${JSON.stringify(dayCard)})`, 'a card for a second to-do');
  await page.cdp('Input.insertText', {text: 'Smoke day task two'});
  await page.press('Escape');
  await page.press('Escape');
  const rowNames = `[...document.querySelectorAll('.side .ptasks .pchip[draggable] .ptt')].map(e=>e.textContent)`;
  await page.wait(`!document.querySelector('.side .ptasks .ntodo')&&${rowNames}.includes('Smoke day task two')`, 'a second to-do in the Tasks row');
  const rowChip = (title, edge) => page.eval(`(()=>{const c=[...document.querySelectorAll('.side .ptasks .pchip[draggable]')].find(c=>c.querySelector('.ptt').textContent===${JSON.stringify(title)}),r=c.getBoundingClientRect(),t=c.querySelector('.ptt').getBoundingClientRect();return ${edge === 'grip' ? '{x:t.left+t.width/2,y:t.top+t.height/2}' : edge === 'left' ? '{x:r.left+5,y:r.top+r.height/2}' : '{x:r.right-5,y:r.top+r.height/2}'};})()`);
  const row0 = await page.eval(rowNames);
  assert(row0.length >= 2 && row0[row0.length - 1] === 'Smoke day task two', 'the new to-do is the last of the row: ' + row0.join(' | '));
  const rowFront = ['Smoke day task two', ...row0.slice(0, -1)].join(' | ');
  let rowHeld = await page.drag(await rowChip('Smoke day task two', 'grip'), [await rowChip(row0[0], 'left')], `${rowNames}.join(' | ')`);
  assert(rowHeld === rowFront, 'held over the front of the first to-do, it shows before it: ' + rowHeld);
  await page.wait(`${rowNames}.join(' | ')===${JSON.stringify(rowFront)}&&!document.querySelector('.pchip.drg')`, 'and lands there');
  rowHeld = await page.drag(await rowChip('Smoke day task two', 'grip'), [await rowChip(row0[row0.length - 2], 'right')], `${rowNames}.join(' | ')`);
  assert(rowHeld === row0.join(' | '), 'held behind the last to-do, it shows there: ' + rowHeld);
  await page.wait(`${rowNames}.join(' | ')===${JSON.stringify(row0.join(' | '))}&&!document.querySelector('.pchip.drg')`, 'and lands there');
  page.check('the day’s Tasks row takes a new task for the day, and a to-do is dragged into its place');
  /* a session asks for the sport and the note at once, and the sport list leads ran, running and jog to one sport */
  const acts0 = await page.eval(`document.querySelectorAll('.side [data-change="act-sport"]').length`);
  await page.click('.side .ebox[data-at$=":sport"] .ebh');
  assert(await page.eval(`!!document.querySelector('.side .spin input[data-enter="ent-sport"]')&&!!document.querySelector('.side .spin input[data-enter="ent-note"]')`), 'the sport and the note show at once');
  await page.type('.side input[data-enter="ent-sport"]', 'ran');
  await page.wait(`document.querySelector('.side .sac .sacI.on')?.dataset.v==='Running'`, 'ran is offered as Running');
  await page.shot('demo-1e-sport-list');
  await page.press('Enter');
  await page.wait(`document.activeElement.matches('.side input[data-enter="ent-note"]')&&document.querySelector('.side input[data-enter="ent-sport"]').value==='Running'`, 'the sport chosen moves on to the note');
  await page.cdp('Input.insertText', {text: 'Easy 5k'});
  await page.press('Enter');
  await page.wait(`document.querySelectorAll('.side [data-change="act-sport"]').length===${acts0 + 1}&&[...document.querySelectorAll('.side input[data-scope="act"][data-field="note"]')].some(e=>e.value==='Easy 5k')`, 'the session saved as Running with its note');
  page.check('a session takes its sport from the list and its note at once');
  /* the rating opens as a small picker beside the focus: five colours and the core-memory star as a sixth option */
  await page.eval(`document.querySelector('.side .rmini').focus()`);
  assert(await page.eval(`document.querySelectorAll('.side .rpop .rb').length===5&&!!document.querySelector('.side .rpop .core-btn')&&getComputedStyle(document.querySelector('.side .rpop')).display==='flex'`), 'the rating picker holds 1 to 5 and the star');
  await page.shot('demo-1d-rating');
  await page.eval(`document.activeElement.blur()`);
  /* a wide window shows one month whole: it fills the calendar, the calendar ends with the window, no other month shows,
     and no day or line of a day is cut, however low or tall the window is */
  const monthFits = `(()=>{const cs=document.getElementById('calscroll').getBoundingClientRect(),b=[...document.querySelectorAll('.mblock')].filter(x=>{const r=x.getBoundingClientRect();return r.bottom>cs.top+1&&r.top<cs.bottom-1;});if(b.length!==1)return 'months in view: '+b.length;const r=b[0].getBoundingClientRect();if(Math.abs(r.top-cs.top)>1||Math.abs(r.bottom-cs.bottom)>1)return 'the month does not fill the calendar';if(cs.bottom>window.innerHeight)return 'the calendar ends below the window';if(document.documentElement.scrollHeight>window.innerHeight)return 'the page scrolls';const cut=[...b[0].querySelectorAll('.cell')].find(c=>{const q=c.getBoundingClientRect();return q.bottom>cs.bottom+.5||[...c.children].some(k=>k.offsetParent&&k.getBoundingClientRect().bottom>q.bottom-.5);});return cut?'cut: '+cut.dataset.date:'';})()`;
  const sized = async (width, height) => { await page.cdp('Emulation.setDeviceMetricsOverride', {width, height, deviceScaleFactor: 1, mobile: false}); await sleep(500); return page.eval(monthFits); };
  let fit = await page.eval(monthFits);
  assert(fit === '', 'one whole month in the calendar: ' + fit);
  fit = await sized(1280, 560);
  assert(fit === '', 'in a low window too: ' + fit);
  assert(await page.eval(`[...document.querySelectorAll('.mblock .cell')].every(c=>c.querySelector('.c-top').getBoundingClientRect().height>=24)`), 'a low day still shows its number and rating');
  await page.shot('demo-1c-month-low');
  fit = await sized(1280, 1300);
  assert(fit === '', 'and in a tall one: ' + fit);
  const shownMonth = `(()=>{const cs=document.getElementById('calscroll').getBoundingClientRect();return [...document.querySelectorAll('.mblock')].find(x=>Math.abs(x.getBoundingClientRect().top-cs.top)<2)?.dataset.month||'';})()`;
  const month0 = await page.eval(shownMonth);
  const cal = await page.point('#calscroll');
  const [y0, m0] = month0.split('-').map(Number), month1 = m0 === 12 ? `${y0 + 1}-01` : `${y0}-${String(m0 + 1).padStart(2, '0')}`;
  /* one swipe: its start, then the glide straight after it, with no pause a trackpad would not make */
  await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: cal.x, y: cal.y, deltaX: 0, deltaY: 8});
  for (let i = 0; i < 6; i++) { await sleep(30); await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: cal.x, y: cal.y, deltaX: 0, deltaY: 6 - i}); }
  await page.wait(`${shownMonth}===${JSON.stringify(month1)}`, 'the very start of a scroll down shows the next month');
  await sleep(350);
  assert(await page.eval(shownMonth) === month1, 'the glide after it does not run on through the months');
  await sleep(350);
  await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: cal.x, y: cal.y, deltaX: -8, deltaY: 0});
  await page.wait(`${shownMonth}===${JSON.stringify(month0)}`, 'a sideways swipe does the same, back to the month before');
  await sleep(350);
  await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: cal.x, y: cal.y, deltaX: 0, deltaY: 120});
  await page.wait(`${shownMonth}>${JSON.stringify(month0)}`, 'one notch of a mouse wheel shows the next month');
  await sleep(400);
  fit = await page.eval(monthFits);
  assert(fit === '', 'whole again after the wheel: ' + fit);
  await page.cdp('Emulation.clearDeviceMetricsOverride');
  await sleep(500);
  await page.click('[data-action="cal-today"]');
  await page.wait(`document.querySelector('.mblock .cell.today')&&document.querySelector('[data-action="cal-today"]').hidden`, 'this month again');
  assert(await page.eval(`document.querySelectorAll('.side .pbands .pband').length===3&&document.querySelectorAll('.side .pchip').length>=2`), 'the day editor shows the plan in three parts of the day');
  assert(await page.eval(`[...document.querySelectorAll('.side .pband .pl')].every(e=>e.querySelector('.ms')&&e.textContent.trim()===e.querySelector('.ms').textContent.trim())`), 'the parts of the day are icons, with no word or status beside them');
  /* on the day beside the calendar a sideways swipe of the wheel turns the day; up and down only scroll it */
  const sideDay = `document.querySelector('.side .editor').dataset.date`;
  const day0 = await page.eval(sideDay);
  const side = await page.point('.side .editor');
  await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: side.x, y: side.y, deltaX: 0, deltaY: 40});
  await sleep(350);
  assert(await page.eval(sideDay) === day0, 'scrolling the day up or down keeps the day');
  await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: side.x, y: side.y, deltaX: 8, deltaY: 0});
  await page.wait(`${sideDay}>${JSON.stringify(day0)}`, 'a sideways swipe on the day turns to the next day');
  await sleep(350);
  await page.cdp('Input.dispatchMouseEvent', {type: 'mouseWheel', x: side.x, y: side.y, deltaX: -8, deltaY: 0});
  await page.wait(`${sideDay}===${JSON.stringify(day0)}`, 'and back');
  await sleep(350);
  assert(await page.eval(`!document.querySelector('.mlabel')&&!document.querySelector('.calhead button[data-action="cal-mode"]')`), 'one month title, no separate mode button');
  assert(await page.eval(`(()=>{const a=document.querySelector('.calhead .cal-nav').getBoundingClientRect(),b=document.querySelector('.calhead .tools').getBoundingClientRect();return Math.abs((a.top+a.bottom)/2-(b.top+b.bottom)/2)<8;})()`), 'the month title and the filters share one row');
  await page.click('.cal-title');
  await page.wait(`document.querySelectorAll('.wblock[data-week] .wcard .wplan .pchip').length>=10&&document.querySelector('.ptray')`, 'the week view with the plan and its tray');
  const bandTops = sel => `(()=>{const b=[...document.querySelectorAll('.wblock')].find(x=>x.getBoundingClientRect().left>=0&&x.getBoundingClientRect().left<200);return [0,1,2].every(i=>new Set([...b.querySelectorAll('${sel}')].map(w=>Math.round(w.querySelectorAll('.wb')[i].getBoundingClientRect().top))).size===1);})()`;
  assert(await page.eval(bandTops('.wcard')), 'each part of the day starts at the same height across the week');
  await page.eval(`[...document.querySelectorAll('.wblock')].find(x=>x.getBoundingClientRect().left>=0&&x.getBoundingClientRect().left<200).querySelector('.ptray .lbl').click()`);
  await page.wait(`document.activeElement&&document.activeElement.matches('.ptray .pin .ntodo .kcard.open .tte')`, 'a new to-do card for sometime this week, the title ready');
  await page.cdp('Input.insertText', {text: 'Repot the plants'});
  await page.press('Escape');
  await page.press('Escape');
  await page.wait(`!document.querySelector('.ptray .ntodo')&&[...document.querySelectorAll('.ptray .pchip .ptt')].some(e=>e.textContent==='Repot the plants')`, 'the task floating in the week');
  await page.shot('demo-1b-week');
  await page.click('.cal-title');
  await page.wait(`document.querySelector('.mblock')`, 'the month view again');
  page.check('demo opens with example data');

  await page.click('[data-nav="review"]');
  await page.wait(`document.querySelectorAll('.rvc').length===7`, 'the review cards');
  await page.click('[data-action="rv-prev"]');
  await page.wait(`/Closed/.test(document.querySelector('.rv-head').textContent)`, 'last week to be a closed review');
  for (const key of ['rating', 'habits', 'sport', 'people', 'tasks', 'journal', 'intent']) {
    await page.click(`.rvc[data-rvm="${key}"]`);
    await page.wait(`document.querySelector('#rvdock .dk-b').children.length>0`, 'review detail ' + key);
  }
  assert(/^\d+%/.test(await page.eval(`document.querySelector('.rvc[data-rvm="tasks"] .v').textContent`)), 'last week shows how much of its plan was done');
  await page.click('[data-action="rv-next"]');
  await page.wait(`document.querySelectorAll('.pgrid7 .pday').length===7&&document.querySelector('.rvbox .ptray .pplus')&&!document.querySelector('.rvbox .ptray select')`, 'the plan for next week in this week’s review, with nothing but a faint plus to add');
  assert(await page.eval(`[0,1,2,3].every(i=>new Set([...document.querySelectorAll('.pgrid7 .pday')].map(d=>Math.round(d.querySelectorAll('.wb')[i].getBoundingClientRect().top))).size===1)`), 'next week’s parts of the day line up across the days');
  await page.click('.rvbox .ptray .pplus');
  await page.wait(`document.activeElement&&document.activeElement.matches('.rvbox .ptray .pin .ntodo .kcard.open .tte')`, 'adding to next week in place, a new to-do card');
  await page.shot('demo-2b-review-plan');
  await page.press('Escape');
  await page.press('Escape');
  await page.wait(`!document.querySelector('.rvbox .ntodo')`, 'the empty card closed');
  await page.click('[data-action="rv-prev"]');
  await page.wait(`/Closed/.test(document.querySelector('.rv-head').textContent)`, 'last week again');
  await page.shot('demo-2-review-week');
  await page.click('[data-action="rv-kind"][data-k="month"]');
  await page.wait(`document.querySelector('.rvmonth')`, 'the month review');
  await page.shot('demo-3-review-month');
  await page.click('[data-nav="tasks"]');
  await page.wait(`document.querySelector('.seg3 [data-v="priority"].on')&&document.querySelector('.kcard')&&!document.getElementById('task-new')&&document.querySelectorAll('.kan .kcol').length===4&&document.querySelectorAll('.kan .kadd').length===4`, 'the to-dos open on the priority board, four columns (none, low, medium, high), each with its own add field and none on top');
  await page.click('[data-action="task-view"][data-v="list"]');
  await page.wait(`document.querySelectorAll('.trk').length>=8`, 'the task list');
  await page.click('.tgroup .trk:not(.sub)');
  await page.wait(`document.querySelector('.tgroup .trk.open .topen .tpb[data-f="status"]')&&document.querySelector('.tgroup .trk.open .topen [data-action="task-del"] svg')&&document.querySelector('.tgroup .trk.open + .tdet .tdl')&&!document.querySelector('#sheet .sheet')&&!document.querySelector('.pop.open')`, 'a task opens in place: its status, when it was added and the bin join its title line, a labelled description below');
  await page.click('.tgroup .trk.open .tpb[data-f="priority"]');
  await page.wait(`document.querySelectorAll('.pop.open').length===1&&document.activeElement.matches('.pop.open .pt')`, 'the priority tag opens a small menu, focused');
  await page.shot('demo-4-tasks');
  await page.click('.pop.open .pt[data-v="low"]');
  await page.wait(`!document.querySelector('.pop.open')&&document.querySelector('.tgroup .trk.open .tpb[data-f="priority"] .tag.pr')`, 'the priority chosen, the menu closed');
  await page.click('.tgroup .trk.open .tpb[data-f="area"]');
  await page.click('h1');
  await page.wait(`!document.querySelector('.pop.open')`, 'a click elsewhere closes the menu');
  await page.click('h1');
  await page.wait(`!document.querySelector('.trk.open')&&!document.querySelector('.tdet')`, 'a click outside folds the open to-do back up');
  await page.click('[data-action="task-view"][data-v="status"]');
  await page.click('.kcard');
  await page.wait(`document.querySelector('.kcard.open + .tdet.card')&&document.querySelector('.kcard.open > [data-action="task-del"] svg')&&!document.querySelector('.tdet.card [data-action="task-del"]')&&!document.querySelector('#sheet .sheet')`, 'a card opens in place in its column, the bin faint beside its title');
  await page.shot('demo-4b-tasks-columns');
  await page.click('.kadd[data-k="status:waiting"]');
  await sleep(150);                         // another to-do was open: nothing drawn after the press may take the cursor away
  await page.wait(`document.activeElement?.matches('.kcol[data-drop="status:waiting"] .kcard.open .tte')&&!!document.querySelector('.kcol[data-drop="status:waiting"] .kcard.open + .tdet.card')`, '+ Add opens a new to-do in full in its column, the title ready');
  await page.cdp('Input.insertText', {text: 'Smoke waiting task'});
  await page.click('h1');
  await page.wait(`!document.querySelector('.kcard.open')&&[...document.querySelectorAll('.kcol[data-drop="status:waiting"] .kcard')].some(e=>e.textContent.includes('Smoke waiting task'))`, 'the new to-do keeps its title and stays in the column');
  const cards0 = await page.eval(`document.querySelectorAll('.kcard').length`);
  await page.click('.kadd[data-k="status:paused"]');
  await page.wait(`document.querySelectorAll('.kcard').length===${cards0 + 1}`, 'another new to-do opened');
  await page.click('.kadd[data-k="status:stuck"]');
  await page.wait(`document.querySelectorAll('.kcard').length===${cards0 + 1}&&!!document.querySelector('.kcol[data-drop="status:stuck"] .kcard.open')`, '+ Add in another column drops the new to-do still without a title');
  await page.click('h1');
  await page.wait(`document.querySelectorAll('.kcard').length===${cards0}`, 'a new to-do left without a title is dropped');
  await page.eval(`document.activeElement.blur()`);
  await page.click('[data-action="task-view"][data-v="list"]');
  await page.click('#gear');
  await page.wait(`document.querySelectorAll('.tile').length>=6`, 'the habits in Settings');
  assert(await page.eval(`![...document.querySelectorAll('.sec h2')].some(h=>h.textContent==='Security')`), 'no Security section in the demo');
  assert(/Nothing is saved/.test(await page.eval(`document.querySelector('.schema .hint').textContent`)), 'storage hint describes the demo');
  page.check('review, tasks and settings views');

  /* the map: me in the middle and an island for every area. A node opens its card beside it, the empty map takes
     something new where it is pressed, a node stays where it is dragged, and the same rows read as a list */
  await page.click('[data-nav="map"]');
  await page.wait(`location.hash==='#map'&&document.documentElement.classList.contains('mapv')&&document.querySelectorAll('#gmap .gn.me').length===1&&document.querySelectorAll('#gmap .gn.hub').length===8&&document.querySelectorAll('#gmap .gn.it').length===14&&document.querySelectorAll('#gmap .gx').length===2`, 'the map: me, six islands with two parts inside them, fourteen items and two connections');
  await sleep(300);
  assert(await page.eval(`(()=>{const b=document.getElementById('gmap').getBoundingClientRect();return Math.round(b.bottom)===innerHeight&&b.left===0&&Math.round(b.right)===document.documentElement.clientWidth&&document.documentElement.scrollHeight<=innerHeight&&!document.querySelector('.banner.demo')&&[...document.querySelectorAll('#gmap .gn .bub')].every(g=>{const r=g.getBoundingClientRect();return r.left>=b.left&&r.right<=b.right&&r.top>=b.top&&r.bottom<=b.bottom;});})()`), 'the map takes the whole window under the bar, and all of it is in view');
  assert(await page.eval(`(()=>{const r=n=>document.querySelector('#gmap .gn[data-n="'+n+'"] .bub circle').getBoundingClientRect().width;return r('me')>r('g_music')&&r('g_music')>r('g_piano')&&r('g_piano')>r('g_repertoire')&&r('g_repertoire')>r('g_piano_01');})()`), 'the deeper an area sits, the smaller its hub');
  await page.shot('demo-4c-map');
  await page.click('#gmap .gn.it[data-n="g_engineering_03"]');
  await page.wait(`document.querySelector('#gcard input[data-field="title"]')?.value==='Jazz piano trainer app'&&document.querySelector('#gcard .glinks .chip.on')?.textContent==='Finish what I start'&&document.querySelector('#gmap .gn.on')?.dataset.n==='g_engineering_03'`, 'an item opens its card, with what it connects to');
  await sleep(350);
  assert(await page.eval(`(()=>{const c=document.getElementById('gcard').getBoundingClientRect(),n=document.querySelector('#gmap .gn.on .bub').getBoundingClientRect(),b=document.getElementById('gmap').getBoundingClientRect();return (c.left>=n.right||c.right<=n.left)&&c.left>=b.left&&c.right<=b.right&&c.top>=b.top&&c.bottom<=b.bottom;})()`), 'the card floats beside its node, inside the map');
  await page.shot('demo-4d-map-card');
  await page.press('Escape');
  await page.wait(`!document.getElementById('gcard')&&!document.querySelector('#gmap .gn.on')`, 'Escape closes the card');
  const corner = await page.eval(`(()=>{const b=document.getElementById('gmap').getBoundingClientRect();return {x:b.left+40,y:b.top+40};})()`);
  const press = async (x, y) => { await page.mouse('mouseMoved', x, y, {buttons: 0}); await page.mouse('mousePressed', x, y); await page.mouse('mouseReleased', x, y); };
  await press(corner.x, corner.y);
  await page.wait(`document.getElementById('gpin')&&document.querySelector('#gadd .gto [data-action="map-new"][data-v="item"]')&&document.querySelector('#gadd .gto.new [data-action="map-new"][data-v="area"]')&&document.querySelector('#gmap .gn.aim')`, 'a press on the empty map offers an item for the hubs nearby, or a new island, there');
  await page.shot('demo-4e-map-add');
  await page.click('#gadd [data-action="map-new"][data-v="area"]');
  await page.wait(`document.activeElement?.matches('#gcard input[data-field="title"]')&&document.querySelectorAll('#gmap .gn.hub').length===9&&!document.getElementById('gadd')`, 'a new island with its name ready to type');
  await page.press('Escape');
  await page.wait(`!document.getElementById('gcard')&&document.querySelectorAll('#gmap .gn.hub').length===8`, 'closed without a word, it is no island');
  await press(corner.x, corner.y);
  await page.click('#gadd [data-action="map-new"][data-v="area"]');
  await page.wait(`document.activeElement?.matches('#gcard input[data-field="title"]')`, 'the new island again');
  await page.cdp('Input.insertText', {text: 'Smoke island'});
  await page.press('Enter');
  await page.wait(`!document.getElementById('gcard')&&[...document.querySelectorAll('#gmap .gn.hub.d0 .gl')].filter(t=>t.textContent==='Smoke island').length===1`, 'Enter closes the card and the island keeps its name');
  const hub = await page.eval(`(()=>{const g=[...document.querySelectorAll('#gmap .gn.hub')].find(x=>x.querySelector('.gl').textContent==='Smoke island'),r=g.querySelector('.bub').getBoundingClientRect();return {id:g.dataset.n,x:r.left+r.width/2,y:r.top+r.height/2};})()`);
  assert(Math.abs(hub.x - corner.x) < 3 && Math.abs(hub.y - corner.y) < 3, 'the island sits where the map was pressed: ' + JSON.stringify([hub, corner]));
  await page.mouse('mouseMoved', hub.x, hub.y, {buttons: 0});
  await page.mouse('mousePressed', hub.x, hub.y);
  for (let i = 1; i <= 6; i++) await page.mouse('mouseMoved', hub.x + 15 * i, hub.y + 10 * i);
  await page.mouse('mouseReleased', hub.x + 90, hub.y + 60);
  await sleep(150);
  const moved = await page.eval(`(()=>{const r=document.querySelector('#gmap .gn[data-n="${hub.id}"] .bub').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,card:!!document.getElementById('gcard'),add:!!document.getElementById('gadd')};})()`);
  assert(Math.abs(moved.x - hub.x - 90) < 3 && Math.abs(moved.y - hub.y - 60) < 3 && !moved.card && !moved.add, 'a dragged island stays where it is let go, and the drag opens nothing: ' + JSON.stringify(moved));
  await page.click('#gmap .gn.me');
  await page.type('#gcard textarea[data-field="notes"]', '-');
  await page.cdp('Input.insertText', {text: ' '});
  await page.cdp('Input.insertText', {text: 'calm'});
  await page.press('Enter');
  await page.cdp('Input.insertText', {text: 'curious'});
  await page.press('Enter');
  await page.press('Enter');
  assert(await page.eval(`document.querySelector('#gcard textarea[data-field="notes"]').value`) === '· calm\n· curious\n', 'a text box keeps a list: "- " starts it, Enter carries it on, Enter on an empty line ends it');
  await page.click('#gcard [data-action="goal-close"]');
  await page.click('.gtools [data-action="map-mode"][data-v="list"]');
  await page.wait(`!document.documentElement.classList.contains('mapv')&&!document.getElementById('gmap')&&document.querySelectorAll('#glist .gsec').length===8&&document.querySelectorAll('#glist .gblk.sub').length===2&&document.querySelectorAll('#glist .grow').length===14&&document.querySelector('.banner.demo')`, 'the same rows as a list: a card for me and one per island, the parts of an area set in under it');
  assert(await page.eval(`document.querySelector('#glist .gsec .gabout')?.textContent.trim()==='· calm\\n· curious'`), 'what was written about me shows under it');
  await page.click('#glist .grow[data-id="g_sport_03"]');
  await page.wait(`document.querySelector('#gdet input[data-field="title"]')?.value==='Dancing'&&!document.querySelector('#glist .grow[data-id="g_sport_03"]')&&document.querySelectorAll('#glist .grow').length===13&&!document.querySelector('#sheet .sheet')`, 'a row opens in place');
  await page.shot('demo-4f-map-list');
  await page.click('h1');
  await page.wait(`!document.getElementById('gdet')&&document.querySelectorAll('#glist .grow').length===14`, 'a press outside folds it back up');
  await page.click('#glist .gkadd[data-v="item"][data-id="g_languages"]');
  await page.wait(`document.activeElement?.matches('#gdet input[data-field="title"]')`, 'an item added in place, its title ready');
  await page.cdp('Input.insertText', {text: 'Smoke item'});
  await page.press('Enter');
  await page.wait(`!document.getElementById('gdet')&&document.querySelector('#glist .gblk [data-id="g_languages"]').closest('.gblk').querySelector('.grow span:not(.ms)')?.textContent==='Smoke item'`, 'the item under its area');
  await page.click('[data-action="map-mode"][data-v="map"]');
  await page.wait(`document.querySelectorAll('#gmap .gn.it').length===15&&document.querySelectorAll('#gmap .gn.hub').length===9`, 'the map again, with what was added in the list');
  await page.click('[data-nav="calendar"]');
  await page.wait(`!document.documentElement.classList.contains('mapv')&&document.querySelector('.side .editor')`, 'the calendar again, at its own width');
  page.check('the map: nodes, cards, adding, dragging, and the list');

  /* sport and people: a press outside the open box closes an empty one and saves what was typed into it */
  await page.click('.side .ebox[data-at$=":people"] .ebh');
  await page.wait(`document.activeElement?.matches('.side input[data-enter="ent-who"]')`, 'the people box open, the cursor in it');
  await page.click('.brand');
  await page.wait(`!document.querySelector('.side input[data-enter="ent-who"]')`, 'an empty box closes when something else is pressed');
  await page.click('.side .ebox[data-at$=":people"] .ebh');
  await page.type('.side input[data-enter="ent-who"]', 'Outside friend');
  await page.click('.brand');
  await page.wait(`!document.querySelector('.side input[data-enter="ent-who"]')&&[...document.querySelectorAll('.side input[data-scope="ppl"][data-field="people"]')].some(i=>i.value==='Outside friend')`, 'a name that was typed is saved as a row when something else is pressed');
  page.check('a press outside an open sport or people box');

  /* changes work but are not saved */
  await page.click('[data-nav="tasks"]');
  await page.click('[data-action="task-view"][data-v="list"]');
  await page.click('.ladd');
  await page.wait(`document.activeElement?.matches('.tpanel .ntodo .kcard.open .tte')&&!document.getElementById('task-new')`, 'the list’s + Add opens a new to-do card on top, the title ready');
  await page.cdp('Input.insertText', {text: 'A change that is not kept'});
  await page.press('Escape');
  await page.press('Escape');
  await page.wait(`!document.querySelector('.ntodo')&&[...document.querySelectorAll('.tte')].some(e=>e.textContent==='A change that is not kept')`, 'the new task');
  await page.click('#gear');
  await page.click('.schema details > summary');
  await page.click('[data-action="export-all"]');
  const exported = JSON.parse(readFileSync(await nextDownload(), 'utf8'));
  assert(Object.keys(exported).length === 12 && Object.values(exported.tasks).some(t => t.title === 'A change that is not kept'), 'export works in the demo');
  await page.click('[data-action="backup-open"]');
  await page.type('#sheet [data-sk="pw"]', 'any password works here');
  await page.click('[data-action="backup-go"]');
  const demoBackup = JSON.parse(readFileSync(await nextDownload(), 'utf8'));
  assert(JSON.stringify(JSON.parse(openBackup(demoBackup, 'any password works here'))) === JSON.stringify(exported), 'an encrypted backup works in the demo');
  assert(!page.requests.some(r => r.includes('/api/')), 'the demo never calls the API');
  await page.reload();
  await page.ready();
  await page.click('[data-nav="tasks"]');
  await page.click('[data-action="task-view"][data-v="list"]');
  await page.wait(`document.querySelectorAll('.trk').length>=8`, 'the task list after a reload');
  assert(await page.eval(`![...document.querySelectorAll('.tte')].some(e=>e.textContent==='A change that is not kept')`), 'changes are gone after a reload');
  page.check('edits are not saved');

  /* phone size: the day is a page, the date and the compass on top, the sections in a bar at the bottom */
  await page.cdp('Emulation.setDeviceMetricsOverride', {width: 390, height: 844, deviceScaleFactor: 3, mobile: true});
  await page.goto(base);
  await page.ready();
  await page.wait(`document.querySelector('#app .tday .thead .tdt')&&document.querySelector('.tabs .on')?.dataset.nav==='today'`, 'a phone opens on today');
  await page.click('.banner.demo [data-action="banner-off"]');
  await page.wait(`!document.querySelector('.banner.demo')`, 'the banner to hide');
  assert(await page.eval(`(()=>{const b=document.querySelector('.topbar');return b.getBoundingClientRect().height===0&&getComputedStyle(b).visibility==='hidden';})()`), 'no bar at the top of a phone');
  assert(await page.eval(`(()=>{const hd=document.querySelector('.thead');return hd.getBoundingClientRect().top===0&&hd.getBoundingClientRect().height<=96&&hd.querySelectorAll('button,input,a').length===3&&document.getElementById('cpanel').children.length===0;})()`), 'the top holds the date, the focus and the closed compass, and nothing else');
  assert(await page.eval(`[...document.querySelectorAll('.tabs [data-nav]')].map(x=>x.dataset.nav).join()==='today,calendar,tasks,review'&&!!document.querySelector('.tabs .fab')`), 'the sections are a bar at the bottom, quick add in its middle');
  assert(await page.eval(`document.querySelectorAll('.tday .pband.now').length===1&&document.querySelectorAll('.tday .pchip.rw [data-action="plan-toggle"]').length>=2&&!document.querySelector('.tday .pchip[draggable]')`), 'the plan is rows that tick, with the part of the day it is now marked');
  assert(await page.eval(`!!document.querySelector('.tday .pband.due .pchip.rw .tpb')&&document.querySelectorAll('.tday .hb').length>=5&&!!document.querySelector('.tday .jrow textarea[data-field="recap"]')`), 'to-dos that are due, the habits and the journal follow the plan');
  assert(await page.eval(`(()=>{const all=[...document.querySelectorAll('.tday .editor *')],at=q=>all.indexOf(document.querySelector('.tday .editor '+q)),o=['.rating','.hrow'].concat(['recap','highlight','lowlight','learnings','memory'].map(f=>'.jrow textarea[data-field="'+f+'"]'),['.ebox[data-at$=":sport"]','.ebox[data-at$=":people"]']).map(at);return o.every((v,i)=>v>=0&&(!i||v>o[i-1]));})()`), 'the day’s own log runs: rating, habits, recap, highlight, lowlight, drifts, memory, and only then sport and people');
  await page.shot('demo-5-phone-today');

  /* the compass: one line until it is opened */
  await page.click('.thead .cbtn');
  await page.wait(`document.querySelector('.thead.open')&&document.querySelectorAll('#cpanel .ctile').length===6&&document.querySelector('#cpanel .cint .pst')&&getComputedStyle(document.getElementById('cpanel')).visibility==='visible'`, 'the compass opened: the week’s intentions and how the week stands');
  await sleep(400);                         // the panel unrolls; what is not shown yet cannot be pressed
  await page.shot('demo-5b-phone-compass');
  await page.click('#cpanel .cint:not(.done) .pst');
  await page.wait(`document.querySelector('#cpanel .cint.done')&&document.querySelector('.thead.open')`, 'an intention ticked, the compass still open');
  await page.click('#cpanel .chandle');
  await page.wait(`!document.querySelector('.thead.open')`, 'the compass closed');

  /* a field that is open stays open, with what was typed, whatever else is pressed */
  const noon = '.tday .pband[data-drop$=":a"]';
  await page.click(noon + ' .pplus');
  await page.wait(`document.activeElement===document.querySelector('.tday .pin input')`, 'typing straight into the afternoon');
  await page.cdp('Input.insertText', {text: 'Buy bread'});
  await page.click('.tday .plab');
  await sleep(150);
  assert(await page.eval(`document.querySelector('.tday .pin input')?.value==='Buy bread'`), 'pressing elsewhere leaves the field and its text');
  await page.click('.tday .hb:not([disabled])');
  await page.wait(`document.querySelector('.tday .pin input')?.value==='Buy bread'`, 'the text survives the page being drawn again');
  await page.shot('demo-5c-phone-add-in-place');
  await page.click('.tday .pin .pinx');
  await page.wait(`!document.querySelector('.tday .pin')`, 'its own cross closes the field');
  await page.click(noon + ' .pplus');
  await page.wait(`document.activeElement&&document.activeElement.matches('.tday .pin input')&&document.activeElement.value==='Buy bread'`, 'opened again, the text is still there');
  await page.press('Enter');
  await page.wait(`[...document.querySelectorAll('${noon} .pchip.rw .ptt')].some(e=>e.textContent==='Buy bread')&&document.querySelector('.tday .pin input')?.value===''`, 'Enter adds the item and empties the field');
  await page.press('Enter');
  await page.wait(`!document.querySelector('.tday .pin')`, 'Enter in the empty field closes it');
  page.check('phone: today, the compass, a field that stays');

  /* by touch: a row swiped right is done, swiped left it moves to tomorrow; a hold shows what a mouse sees by hovering */
  await page.cdp('Emulation.setTouchEmulationEnabled', {enabled: true});
  const doneRows = await page.eval(`document.querySelectorAll('${noon} .pchip.rw.done').length`);
  await page.finger(noon + ' .pchip.rw[data-sw]', {dx: 140});
  await page.wait(`document.querySelectorAll('${noon} .pchip.rw.done').length===${doneRows + 1}&&document.querySelector('.tabs .on')?.dataset.nav==='today'`, 'a row swiped right is done, and the page stays');
  const overdue = `+(document.querySelector('.tday .pband.due .pmeta')?.textContent.match(/(\\d+) overdue/)||[0,0])[1]`;  // the band shows four rows; its count holds them all
  const late = await page.eval(overdue);
  assert(late >= 1, 'the demo has overdue to-dos');
  await page.finger('.tday .pband.due .pchip.rw[data-sw]', {dx: -140});
  await page.wait(`document.getElementById('why').classList.contains('show')&&${overdue}===${late - 1}`, 'a to-do swiped left moves to tomorrow, and the page asks why');
  await page.tap('#why [data-action="plan-why-own"]');
  await page.wait(`document.activeElement===document.querySelector('#why.own input')`, 'on a phone too the question takes a reason of your own');
  await page.type('#why input', 'Rain check');
  await page.tap('.tday .plab');
  await sleep(200);
  assert(await page.eval(`(()=>{const w=document.getElementById('why'),r=w.getBoundingClientRect();return w.querySelector('input')?.value==='Rain check'&&r.left>=0&&r.right<=window.innerWidth&&r.bottom<=document.getElementById('tabs').getBoundingClientRect().top;})()`), 'the field stays with its text when something else is pressed, above the bar and inside the screen');
  await page.shot('demo-5g-phone-why-own');
  await page.tap('#why [data-action="plan-why-ok"]');
  await page.wait(`!document.getElementById('why').classList.contains('show')`, 'the reason taken');
  const habit = await page.eval(`document.querySelector('.tday .hb').getAttribute('aria-pressed')`);
  await page.hold('.tday .hb');
  await page.wait(`document.getElementById('hover').classList.contains('show')&&document.querySelectorAll('#hover .hpk i').length===28`, 'holding a habit shows its last four weeks');
  assert(await page.eval(`document.querySelector('.tday .hb').getAttribute('aria-pressed')`) === habit, 'a hold is not a tap');
  await page.shot('demo-5d-phone-habit-held');

  /* quick add: stays until it is closed; held, the button offers its other kinds */
  await page.tap('.tabs .fab');
  await page.wait(`document.activeElement&&document.activeElement.matches('#quick input')`, 'quick add with the cursor in it');
  await page.cdp('Input.insertText', {text: 'Renew the passport'});
  await page.tap('.tday .plab');
  await sleep(150);
  assert(await page.eval(`document.querySelector('#quick input')?.value==='Renew the passport'`), 'quick add stays, with its text, when the page is pressed');
  await page.shot('demo-5e-phone-quick-add');
  await page.tap('#quick input');
  await page.wait(`document.activeElement===document.querySelector('#quick input')`, 'the cursor back in quick add');
  await page.press('Enter');
  await page.toast('Added to To-dos');
  await page.press('Enter');
  await page.wait(`!document.querySelector('#quick .qa')`, 'Enter in the empty field closes quick add');
  await sleep(400);                         // the bar slides back
  await page.hold('.tabs .fab');
  await page.wait(`document.querySelectorAll('.fabw .pop [data-action="quick-kind"]').length===3&&!document.querySelector('#quick .qa')`, 'holding the button offers a sport session or a note');
  await page.tap('.fabw .pop [data-v="note"]');
  await page.wait(`document.activeElement&&document.activeElement.matches('#quick input[placeholder="A note for today"]')`, 'quick add for a note');
  await page.cdp('Input.insertText', {text: 'A note from the smoke test'});
  await page.press('Enter');
  await page.wait(`document.querySelector('.tday textarea[data-field="recap"]').value.endsWith('A note from the smoke test')`, 'the note joined today’s recap');
  await sleep(350);                         // the panel is still sliding up; a finger on a moving button misses it
  await page.tap('#quick [data-action="quick-close"]');
  await page.wait(`!document.querySelector('#quick .qa')`, 'quick add closed');
  await sleep(400);

  /* the date: swiped it changes the day, pressed it comes back, held it opens Settings */
  await page.finger('.thead .tdt', {dx: -130});
  await page.wait(`document.querySelector('.tdt.off small')?.textContent==='tomorrow'`, 'swiping the date goes to the next day');
  await page.tap('.thead .tdt');
  await page.wait(`document.querySelector('.tdt')&&!document.querySelector('.tdt.off')`, 'pressing the date comes back to today');
  await page.hold('.thead .tdt');
  await page.wait(`location.hash==='#settings'&&document.querySelectorAll('.tile').length>=6`, 'holding the date opens Settings');
  await page.eval(`document.querySelector('.schema details').open=true`);
  await page.tap('[data-action="backup-open"]');
  await page.wait(`document.activeElement===document.querySelector('#sheet [data-sk="pw"]')`, 'the backup dialog');
  await page.cdp('Input.insertText', {text: 'typed, not sent'});
  await sleep(300);
  await page.tap('.sheet-bg');
  await sleep(250);
  assert(await page.eval(`document.querySelector('#sheet [data-sk="pw"]')?.value==='typed, not sent'`), 'a sheet with a password typed into it stays when the page beside it is pressed');
  await page.tap('#sheet [data-action="sheet-close"]');
  await page.wait(`!document.querySelector('#sheet .sheet')`, 'its own cross closes it');
  await page.tap('.tabs [data-nav="tasks"]');
  await page.wait(`[...document.querySelectorAll('.kcard,.trk')].some(e=>e.textContent.includes('Renew the passport'))`, 'the task from quick add in To-dos, on the priority board');
  await page.shot('demo-5d-phone-todos');

  /* a sideways swipe leads to the page beside it, in the order of the bar; a swipe along a title moves in time instead */
  await page.finger('.panel .head', {dx: -130});
  await page.wait(`location.hash==='#review'&&document.querySelector('.tabs .on')?.dataset.nav==='review'&&document.querySelector('.rv-head h1')`, 'a swipe to the left leads from To-dos to Review');
  await sleep(350);
  await page.finger('.rvh', {dx: -130});
  await sleep(350);
  assert(await page.eval(`location.hash==='#review'&&!document.getElementById('app').style.transform`), 'past the last page there is nothing: the page comes back');
  const period = await page.eval(`document.querySelector('.rv-head h1').textContent`);
  await page.finger('.rv-head h1', {dx: 130});
  await page.wait(`location.hash==='#review'&&document.querySelector('.rv-head h1').textContent!==${JSON.stringify(period)}`, 'a swipe along the title of the review shows the week before');
  await sleep(350);
  await page.finger('.rvh', {dx: 130});
  await page.wait(`location.hash==='#tasks'&&document.querySelector('.panel .head')`, 'a swipe to the right leads back to To-dos');
  await sleep(350);
  await page.finger('.panel .head', {dx: -46, hold: 400});
  await page.wait(`location.hash==='#review'`, 'a short swipe is enough to turn the page, however slow');
  await sleep(350);
  await page.finger('.rvh', {dx: 64, dy: 48});
  await page.wait(`location.hash==='#tasks'&&document.querySelector('.panel .head')`, 'and a slanted one turns it too');
  await sleep(350);
  await page.finger('.panel .head', {dx: 130});
  await page.wait(`location.hash==='#calendar'&&document.querySelector('.mblock .cell.today')`, 'and on to the calendar');
  await sleep(350);

  /* the calendar shows one month, with the days around it that complete its weeks; it fits the screen and never scrolls */
  assert(await page.eval(`(()=>{const c=[...document.querySelectorAll('.mblock .cell')],m=c.filter(x=>!x.classList.contains('out')),ym=m[0].dataset.date.slice(0,7);return document.querySelectorAll('.mblock').length===1&&c.length%7===0&&c.length<=42&&m.every(x=>x.dataset.date.slice(0,7)===ym)&&m.length===new Date(Number(ym.slice(0,4)),Number(ym.slice(5)),0).getDate()&&c[0].dataset.date<=ym+'-01'&&c[0].classList.contains('out')===(c[0].dataset.date<ym+'-01');})()`), 'one month, whole weeks, the days of the months around it dimmed');
  assert(await page.eval(`document.documentElement.scrollHeight<=window.innerHeight&&[...document.querySelectorAll('.mblock .cell')].pop().getBoundingClientRect().bottom<=document.getElementById('tabs').getBoundingClientRect().top`), 'the month fits between the title and the bar');
  const month = await page.eval(`document.querySelector('.mblock').dataset.month`);
  const mid = '.mblock .cell:nth-of-type(18)';
  await page.finger(mid, {dy: -80});
  await page.wait(`document.querySelectorAll('.mblock').length===1&&document.querySelector('.mblock').dataset.month>${JSON.stringify(month)}`, 'a swipe up shows the next month');
  await sleep(350);
  assert(await page.eval(`document.documentElement.scrollHeight<=window.innerHeight`), 'whatever its number of weeks, the month fits');
  await page.finger(mid, {dy: 80});
  await page.wait(`document.querySelector('.mblock').dataset.month===${JSON.stringify(month)}`, 'a swipe down the one before');
  await sleep(350);
  await page.finger('.cal-title', {dx: 130});
  await page.wait(`location.hash==='#calendar'&&document.querySelector('.mblock').dataset.month<${JSON.stringify(month)}`, 'a swipe along the title moves in time too');
  await page.tap('[data-action="cal-today"]');
  await page.wait(`document.querySelector('.mblock').dataset.month===${JSON.stringify(month)}&&document.querySelector('.mblock .cell.today')`, 'back in this month');
  await page.eval(`document.querySelector('.cal-nav').dispatchEvent(new WheelEvent('wheel',{deltaX:120,bubbles:true,cancelable:true}))`);
  await page.wait(`document.querySelector('.mblock').dataset.month>${JSON.stringify(month)}`, 'in a narrow window a sideways trackpad swipe on the title turns the month');
  await page.tap('[data-action="cal-today"]');
  await page.wait(`document.querySelector('.mblock').dataset.month===${JSON.stringify(month)}`, 'this month again');
  await page.tap('.cal-title');
  await page.wait(`document.querySelectorAll('.wblock').length===1&&document.querySelectorAll('.wblock .wcard').length===7`, 'the week view shows one week');
  assert(await page.eval(`(()=>{const w=[...document.querySelectorAll('.wblock .wcard')].map(c=>Math.round(c.getBoundingClientRect().width));return w.every(x=>x===w[0]);})()`), 'the cards of the week are equally wide, the selected one too');
  await page.tap('.cal-title');
  await page.wait(`document.querySelector('.mblock .cell.today')`, 'the month again');
  await page.finger(mid, {dx: 130});
  await page.wait(`location.hash==='#today'&&document.querySelector('.tday .tdt')&&!document.querySelector('.tdt.off')`, 'a swipe to the right on the month leads to today');
  await sleep(350);
  await page.finger('.tday .plab', {dx: -130});
  await page.wait(`location.hash==='#calendar'&&document.querySelector('.mblock .cell.today')`, 'and one to the left back to the calendar');
  await sleep(350);
  await page.shot('demo-5f-phone-calendar');
  await page.hold('.mblock .cell.today');
  await page.wait(`document.getElementById('hover').classList.contains('show')`, 'holding a day shows its preview');
  assert(await page.eval(`!document.querySelector('#sheet .sheet')`), 'holding a day does not open it');
  await page.hold('.chip[data-fx-cat="habits"]');
  await page.wait(`document.querySelector('.pop.hold .pt')&&!document.getElementById('hover').classList.contains('show')`, 'holding a filter shows its tags');
  await page.tap('.pop.hold .pt');
  await page.wait(`document.querySelector('.grid.fx')&&!document.querySelector('.pop.hold')`, 'a tag chosen by touch');
  await page.tap('.chip.fx');
  await page.wait(`!document.querySelector('.grid.fx')`, 'the filter cleared');
  page.check('phone: swipes, holds and quick add');

  /* a day opened from the calendar is a sheet with the same rows; a short pull anywhere on it hides it, once it is scrolled to its top */
  await page.tap('.mblock .cell.today');
  await page.wait(`document.querySelector('#sheet .editor .pbands')&&document.querySelector('#sheet .pchip.rw')`, 'the day sheet on a phone, with the plan');
  await page.shot('demo-6-phone-day');
  await page.eval(`document.querySelector('#sheet .sheet').scrollTop=240`);
  await page.finger('#sheet .sheet', {dy: 70, y: 420});
  await sleep(300);
  assert(await page.eval(`!!document.querySelector('#sheet .sheet')&&!document.querySelector('#sheet .sheet').style.transform`), 'scrolled down, a pull scrolls the day and does not hide it');
  await page.eval(`document.querySelector('#sheet .sheet').scrollTop=0`);
  await page.finger('#sheet .sheet', {dy: 70, y: 420});
  await page.wait(`!document.querySelector('#sheet .sheet')`, 'a short pull in the middle of the sheet hides the day');
  await page.cdp('Emulation.setTouchEmulationEnabled', {enabled: false});
  await page.eval(`document.querySelector('.mblock .cell.today').click()`);
  await page.wait(`document.querySelector('#sheet .editor .pbands')`, 'the day sheet again');
  await page.click('#sheet .pband[data-drop$=":m"] .pl');
  await page.wait(`document.activeElement===document.querySelector('#sheet .pin input')`, 'typing straight into the morning');
  await page.shot('demo-6b-phone-day-add');
  await page.press('Escape');
  await page.wait(`!document.querySelector('#sheet .pin')&&document.querySelector('#sheet .sheet')`, 'Escape closes the new item, not the day');
  await page.click('#sheet .pband .pchip .ptt');
  await page.wait(`document.querySelector('#sheet .pmenu')&&document.querySelectorAll('#sheet .sheet').length===1`, 'the item menu inside the day sheet');
  await page.shot('demo-6c-phone-day-menu');
  const sessions = await page.eval(`document.querySelectorAll('#sheet [data-change="act-sport"]').length`);
  await page.click('#sheet .ebox[data-at$=":sport"] .ebh');
  await page.type('#sheet input[data-enter="ent-sport"]', 'Climbing');
  await page.press('Enter');
  await page.wait(`document.activeElement.matches('#sheet .spin input[data-enter="ent-note"]')`, 'the sport chosen, then the note of the session');
  await page.cdp('Input.insertText', {text: 'Smoke session'});
  await page.press('Enter');
  await page.wait(`document.querySelectorAll('#sheet [data-change="act-sport"]').length===${sessions + 1}&&[...document.querySelectorAll('#sheet input[data-scope="act"][data-field="note"]')].some(e=>e.value==='Smoke session')`, 'the session added with its sport and its note');
  await page.shot('demo-6d-phone-day-sport');
  await page.click('#sheet [data-action="sheet-close"]');
  await page.wait(`!document.querySelector('#sheet .sheet')`, 'the sheet closed');
  page.check('phone: the day sheet');
  await page.cdp('Emulation.clearDeviceMetricsOverride');
}

/* ---------- run ---------- */
const which = process.argv[2] || 'all';
let failed = false;
try {
  const browser = await Browser.launch();
  if (which === 'all' || which === 'server') await serverMode(browser);
  if (which === 'all' || which === 'demo') await demoMode(browser);
  console.log('Smoke test passed.');
} catch (err) {
  failed = true;
  console.error('\nSmoke test FAILED\n  ' + (err && err.message || err));
} finally {
  for (const fn of cleanups.reverse()) { try { fn(); } catch (e) {} }
}
process.exit(failed ? 1 : 0);
