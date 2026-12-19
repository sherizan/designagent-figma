import { spawn, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { WebSocket } from 'ws';

// Capture a running web page (localhost or public) as one self-contained static HTML
// document that html_to_design can render. The page is loaded in the Chrome-family
// browser already installed, headless, with a throwaway profile (never the user's),
// driven over the DevTools protocol. Logged-in pages are out of reach by design.

const BROWSER_NAMES = 'Google Chrome, Microsoft Edge or Brave';

function macAndWindowsCandidates(): string[] {
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ];
  }
  if (process.platform === 'win32') {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env['LOCALAPPDATA']];
    const rel = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe'
    ];
    return roots.filter((r): r is string => Boolean(r)).flatMap((r) => rel.map((p) => join(r, p)));
  }
  const names = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser'];
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  return names.flatMap((n) => dirs.map((d) => join(d, n)));
}

/** The browser to drive: DESIGNAGENT_BROWSER if set, else the first installed Chrome-family browser. */
export function findBrowser(): string | null {
  const override = process.env.DESIGNAGENT_BROWSER;
  if (override) return existsSync(override) ? override : null;
  return macAndWindowsCandidates().find((p) => existsSync(p)) ?? null;
}

// Runs inside the captured page. Freezes it into static HTML: inlines images, keeps
// layout-relevant CSS, and applies the fixes the html_to_design importer needs.
const SERIALIZE = `(async () => {
  const MAX_IMAGES = 40, MAX_BYTES = 4 * 1024 * 1024;
  const abs = (u, base) => { try { return new URL(u, base).href; } catch { return u; } };
  const cache = new Map();
  let budget = MAX_IMAGES;
  const toDataUrl = async (url) => {
    if (!/^https?:/i.test(url)) return null;
    if (cache.has(url)) return cache.get(url);
    if (budget <= 0) return null;
    budget--;
    let out = null;
    try {
      const res = await fetch(url);
      const type = res.headers.get('content-type') || '';
      if (res.ok && type.startsWith('image/')) {
        const blob = await res.blob();
        if (blob.size <= MAX_BYTES) {
          out = await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => resolve(null); r.readAsDataURL(blob); });
        }
      }
    } catch {}
    cache.set(url, out);
    return out;
  };

  // Viewport heights would balloon in the importer's tall render frame: freeze vh to px,
  // in declaration values only (Tailwind class names contain "vh" too).
  const vh = window.innerHeight / 100;
  const freeze = (v) => v.replace(/(-?\\d*\\.?\\d+)(d|s|l)?vh\\b/g, (m, n) => (parseFloat(n) * vh).toFixed(2) + 'px');
  const walk = (rules) => { for (const r of Array.from(rules)) {
    if (r.style) for (let i = 0; i < r.style.length; i++) { const p = r.style[i]; const v = r.style.getPropertyValue(p); if (/vh\\b/.test(v)) r.style.setProperty(p, freeze(v), r.style.getPropertyPriority(p)); }
    if (r.cssRules) walk(r.cssRules);
  } };
  let css = '';
  for (const sheet of Array.from(document.styleSheets)) {
    const base = sheet.href || location.href;
    let text = '';
    try { walk(sheet.cssRules); text = Array.from(sheet.cssRules).map((r) => r.cssText).join('\\n'); }
    catch { try { text = freeze(await (await fetch(sheet.href)).text()); } catch {} }
    text = text.replace(/url\\((['"]?)(?!data:|#|about:)([^'")]+)\\1\\)/g, (m, q, u) => 'url("' + abs(u.trim(), base) + '")');
    const media = sheet.media && sheet.media.mediaText;
    if (media && media !== 'all') text = '@media ' + media + '{' + text + '}';
    css += text + '\\n';
  }
  // Drop @font-face: Figma uses its own installed fonts, and the font files only bloat the payload.
  css = css.replace(/@font-face\\s*{[^}]*}/g, '');
  const cssUrls = Array.from(new Set(Array.from(css.matchAll(/url\\("(https?:[^"]+)"\\)/g)).map((m) => m[1])));
  for (const u of cssUrls) { const d = await toDataUrl(u); if (d) css = css.split('url("' + u + '")').join('url("' + d + '")'); }
  // The importer measures synchronously, so anything mid-animation would read as invisible.
  css += '*,*::before,*::after{animation:none!important;transition:none!important}\\n';

  const live = Array.from(document.querySelectorAll('img'));
  const clone = document.documentElement.cloneNode(true);
  const imgs = Array.from(clone.querySelectorAll('img'));
  for (let i = 0; i < imgs.length; i++) {
    const img = imgs[i];
    const src = live[i] && (live[i].currentSrc || live[i].src);
    img.removeAttribute('srcset'); img.removeAttribute('loading'); img.removeAttribute('sizes');
    if (!src) continue;
    img.setAttribute('src', (await toDataUrl(src)) || src);
  }
  clone.querySelectorAll('picture source').forEach((n) => n.remove());
  clone.querySelectorAll('script,noscript,template,style,link').forEach((n) => n.remove());
  // A collapsed <details> keeps only its summary.
  clone.querySelectorAll('details:not([open])').forEach((d) => Array.from(d.children).forEach((c) => { if (c.tagName !== 'SUMMARY') c.remove(); }));
  // The importer starts below <body>: carry the body's background and padding on a wrapper frame.
  const cb = clone.querySelector('body');
  if (cb) {
    const bs = getComputedStyle(document.body);
    const wrap = document.createElement('div');
    wrap.setAttribute('data-name', 'Page');
    const layout = bs.display === 'flex' ? 'display:flex;flex-direction:' + bs.flexDirection : 'display:block';
    wrap.setAttribute('style', 'background-color:' + bs.backgroundColor + ';padding:' + bs.padding + ';min-height:' + window.innerHeight + 'px;' + layout + ';color:' + bs.color + ';font-family:' + bs.fontFamily);
    while (cb.firstChild) wrap.appendChild(cb.firstChild);
    cb.appendChild(wrap);
  }
  const style = document.createElement('style');
  style.textContent = css + 'html,body{margin:0!important;padding:0!important}';
  (clone.querySelector('head') || clone).appendChild(style);
  return JSON.stringify({ html: '<!doctype html>' + clone.outerHTML, title: document.title, height: document.documentElement.scrollHeight });
})()`;

// Walk the page once so lazy images and scroll-triggered content load, then return to the top.
const SETTLE = `(async () => {
  try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]); } catch {}
  const step = innerHeight * 0.8;
  const end = Math.min(document.documentElement.scrollHeight, 20000);
  for (let y = 0; y < end; y += step) { scrollTo(0, y); await new Promise((r) => setTimeout(r, 100)); }
  scrollTo(0, 0);
  await new Promise((r) => setTimeout(r, 600));
})()`;

type CdpMessage = { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string }; sessionId?: string };

class Cdp {
  private seq = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners: Array<{ method: string; resolve: () => void }> = [];

  constructor(private readonly ws: WebSocket) {
    ws.on('message', (data) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(String(data)) as CdpMessage;
      } catch {
        return;
      }
      if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        if (!p) return;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      } else if (msg.method) {
        this.listeners = this.listeners.filter((l) => {
          if (l.method !== msg.method) return true;
          l.resolve();
          return false;
        });
      }
    });
    ws.on('close', () => {
      for (const p of this.pending.values()) p.reject(new Error('The browser closed unexpectedly.'));
      this.pending.clear();
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  once(method: string): Promise<void> {
    return new Promise((resolve) => this.listeners.push({ method, resolve }));
  }
}

function waitForDevtools(chrome: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error('The browser did not start within 15s.')), 15000);
    chrome.stderr?.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    chrome.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('The browser exited before it was ready.'));
    });
    chrome.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

// Only http(s), and never link-local / cloud metadata hosts (169.254.0.0/16, fe80::/10).
// Loopback and private LAN addresses stay allowed: capturing a local dev server is the point.
function isLinkLocal(address: string): boolean {
  const a = address.toLowerCase();
  return /^169\.254\./.test(a) || /^fe[89ab][0-9a-f]:/.test(a) || /^::ffff:169\.254\./.test(a);
}

export async function assertCapturableUrl(raw: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http:// and https:// pages can be captured, not ${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (/^metadata(\.google)?\.internal$/i.test(host)) {
    throw new Error(`Refusing to capture ${raw}: cloud metadata host.`);
  }
  let addrs: Array<{ address: string }> = [];
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    return; // unresolvable: the browser will report the load error itself
  }
  if (addrs.some((x) => isLinkLocal(x.address))) {
    throw new Error(`Refusing to capture ${raw}: link-local address.`);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function capturePage(
  url: string,
  opts: { width: number; height?: number; timeoutMs?: number }
): Promise<{ html: string; title: string; height: number }> {
  await assertCapturableUrl(url);
  const browser = findBrowser();
  if (!browser) {
    throw new Error(`Capturing a URL needs ${BROWSER_NAMES} installed (or DESIGNAGENT_BROWSER pointing at one).`);
  }
  const width = Math.round(opts.width);
  const height = Math.round(opts.height ?? 800);
  const profile = mkdtempSync(join(tmpdir(), 'da-capture-'));
  let chrome: ChildProcess | null = null;
  let ws: WebSocket | null = null;
  let timer: NodeJS.Timeout | undefined;
  const work = async (): Promise<{ html: string; title: string; height: number }> => {
    chrome = spawn(
      browser,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--hide-scrollbars',
        '--mute-audio',
        `--window-size=${width},${height}`,
        'about:blank'
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    const wsUrl = await waitForDevtools(chrome);
    const socket = new WebSocket(wsUrl, { perMessageDeflate: false, maxPayload: 256 * 1024 * 1024 });
    ws = socket;
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const cdp = new Cdp(socket);
    const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const s = <T = Record<string, unknown>>(m: string, p: Record<string, unknown> = {}): Promise<T> => cdp.send<T>(m, p, sessionId);
    await s('Page.enable');
    await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 600 });
    await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    const loaded = cdp.once('Page.loadEventFired');
    const nav = await s<{ errorText?: string }>('Page.navigate', { url });
    if (nav.errorText) {
      throw new Error(`Could not load ${url}: ${nav.errorText}`);
    }
    // A page that never fires load (a hung request, a long poll) is captured as it stands.
    await Promise.race([loaded, sleep(15000)]);
    // A redirect must not leave http(s) or land on a link-local host.
    const landed = await s<{ result: { value?: string } }>('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    if (landed.result.value && landed.result.value !== url) {
      await assertCapturableUrl(landed.result.value);
    }
    await s('Runtime.evaluate', { expression: SETTLE, awaitPromise: true });
    const res = await s<{ result: { value?: string }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', {
      expression: SERIALIZE,
      awaitPromise: true,
      returnByValue: true
    });
    if (!res.result.value) {
      throw new Error(`Could not read ${url}: ${res.exceptionDetails?.text ?? 'the page returned nothing'}`);
    }
    return JSON.parse(res.result.value) as { html: string; title: string; height: number };
  };
  try {
    const limit = opts.timeoutMs ?? 30000;
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Capturing ${url} took longer than ${limit / 1000}s.`)), limit);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    try {
      (ws as WebSocket | null)?.terminate();
    } catch {
      // already gone
    }
    const proc = chrome as ChildProcess | null;
    if (proc && proc.exitCode === null) {
      const exited = new Promise<void>((r) => proc.once('exit', () => r()));
      proc.kill();
      await Promise.race([exited, sleep(3000)]);
      if (proc.exitCode === null) proc.kill('SIGKILL');
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // best effort: the OS temp dir is cleaned eventually
    }
  }
}
