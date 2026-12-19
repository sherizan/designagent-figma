import { spawn, type ChildProcess } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { isIP } from 'node:net';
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
  // Image inlining: each fetch times out, a few run at once, the whole phase has a deadline,
  // and only real images count against the budget (fonts and misses don't).
  const MAX_IMAGES = 60, MAX_BYTES = 4 * 1024 * 1024, MAX_TOTAL = 20 * 1024 * 1024;
  const PHASE_END = Date.now() + 10000;
  let images = 0, total = 0;
  const cache = new Map();
  const abs = (u, base) => { try { return new URL(u, base).href; } catch { return u; } };
  const fetchImage = async (url) => {
    if (!/^https?:/i.test(url)) return null;
    if (images >= MAX_IMAGES || total >= MAX_TOTAL || Date.now() > PHASE_END) return null;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(500, Math.min(3000, PHASE_END - Date.now()))) });
      const type = res.headers.get('content-type') || '';
      if (!res.ok || !type.startsWith('image/')) return null;
      const blob = await res.blob();
      if (blob.size > MAX_BYTES || total + blob.size > MAX_TOTAL || images >= MAX_IMAGES) return null;
      images++; total += blob.size;
      return await new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(r.result); r.onerror = () => resolve(null); r.readAsDataURL(blob); });
    } catch { return null; }
  };
  const toDataUrl = (url) => { if (!cache.has(url)) cache.set(url, fetchImage(url)); return cache.get(url); };
  const inlineAll = async (urls) => {
    const list = Array.from(new Set(urls));
    let next = 0;
    const worker = async () => { while (next < list.length) { await toDataUrl(list[next++]); } };
    await Promise.all(Array.from({ length: 6 }, worker));
  };
  const URL_RE = /url\\((['"]?)(?!data:|#|about:)([^'")]+)\\1\\)/g;
  const absolutize = (text, base) => text.replace(URL_RE, (m, q, u) => 'url("' + abs(u.trim(), base) + '")');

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
    catch { try { text = await (await fetch(sheet.href, { signal: AbortSignal.timeout(3000) })).text(); } catch {} }
    text = absolutize(text, base);
    const media = sheet.media && sheet.media.mediaText;
    if (media && media !== 'all') text = '@media ' + media + '{' + text + '}';
    css += text + '\\n';
  }
  // Keep @font-face: frameworks ship metric-matched fallbacks (next/font's "Geist Fallback" is
  // local Arial resized to Geist's metrics), so text measures right even when the web font can't load.
  // Its src urls are not images, so they're left out of inlining.
  const cssForImages = css.replace(/@font-face\\s*{[^}]*}/g, '');
  const cssUrls = Array.from(cssForImages.matchAll(/url\\("(https?:[^"]+)"\\)/g)).map((m) => m[1]);
  // The importer measures synchronously, so anything mid-animation would read as invisible;
  // and html/body heights must not resolve against its 4000px render frame.
  css += '*,*::before,*::after{animation:none!important;transition:none!important}\\nhtml,body{height:auto!important}\\n';

  // Mark live elements we need to rewrite in the clone (same document order there).
  const liveAll = Array.from(document.querySelectorAll('*'));
  liveAll.forEach((el, i) => {
    const cs = getComputedStyle(el);
    if (cs.position === 'fixed') {
      const r = el.getBoundingClientRect();
      el.setAttribute('data-da-fixed', Math.round(r.top) + ',' + Math.round(r.left) + ',' + Math.round(r.width));
    }
  });
  const live = Array.from(document.querySelectorAll('img'));
  const clone = document.documentElement.cloneNode(true);

  // Inline style attributes: freeze vh and absolutize url() like stylesheet rules.
  const styled = Array.from(clone.querySelectorAll('[style]'));
  for (const el of styled) {
    const v = el.getAttribute('style') || '';
    el.setAttribute('style', absolutize(freeze(v), location.href));
  }
  const inlineUrls = styled.flatMap((el) => Array.from((el.getAttribute('style') || '').matchAll(/url\\("(https?:[^"]+)"\\)/g)).map((m) => m[1]));

  // Fixed elements become absolute at their scroll-0 spot, so a bottom banner doesn't land at
  // the bottom of the importer's 4000px frame.
  clone.querySelectorAll('[data-da-fixed]').forEach((el) => {
    const [top, left, width] = (el.getAttribute('data-da-fixed') || '0,0,0').split(',');
    el.removeAttribute('data-da-fixed');
    el.setAttribute('style', (el.getAttribute('style') || '') + ';position:absolute;top:' + top + 'px;left:' + left + 'px;width:' + width + 'px;bottom:auto;right:auto');
  });
  document.querySelectorAll('[data-da-fixed]').forEach((el) => el.removeAttribute('data-da-fixed'));

  // <img> first, so a page full of CSS images can't starve the visible ones.
  const imgs = Array.from(clone.querySelectorAll('img'));
  const imgSrcs = imgs.map((img, i) => live[i] && (live[i].currentSrc || live[i].src)).filter(Boolean);
  await inlineAll(imgSrcs);
  await inlineAll(inlineUrls.concat(cssUrls));
  for (let i = 0; i < imgs.length; i++) {
    const img = imgs[i];
    const src = live[i] && (live[i].currentSrc || live[i].src);
    img.removeAttribute('srcset'); img.removeAttribute('loading'); img.removeAttribute('sizes');
    if (!src) continue;
    img.setAttribute('src', (await toDataUrl(src)) || src);
  }
  const swap = async (text) => {
    for (const u of Array.from(new Set(Array.from(text.matchAll(/url\\("(https?:[^"]+)"\\)/g)).map((m) => m[1])))) {
      const d = await toDataUrl(u);
      if (d) text = text.split('url("' + u + '")').join('url("' + d + '")');
    }
    return text;
  };
  for (const el of styled) el.setAttribute('style', await swap(el.getAttribute('style') || ''));
  // Only the image part of the stylesheet is swapped; @font-face src urls stay as they are.
  css = await swap(css);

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
    wrap.setAttribute('style', 'position:relative;background-color:' + bs.backgroundColor + ';padding:' + bs.padding + ';min-height:' + window.innerHeight + 'px;' + layout + ';color:' + bs.color + ';font-family:' + bs.fontFamily);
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
  private handlers = new Map<string, (params: Record<string, unknown>, sessionId?: string) => void>();

  on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): void {
    this.handlers.set(method, handler);
  }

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
        this.handlers.get(msg.method)?.(msg.params ?? {}, msg.sessionId);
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

// Address policy. "blocked" is never reachable (link-local incl. cloud metadata, unspecified);
// "private" (loopback, LAN, CGNAT, ULA) is fine for a local dev server but must not be reached
// from a public page; "public" is everything else.
export type AddressClass = 'blocked' | 'private' | 'public';

function classifyIPv4(ip: string): AddressClass {
  const o = ip.split('.').map(Number);
  const [a = 0, b = 0] = o;
  if (a === 0 || (a === 169 && b === 254)) return 'blocked';
  if (a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)) {
    return 'private';
  }
  return 'public';
}

export function classifyAddress(address: string): AddressClass {
  const ip = address.replace(/^\[|\]$/g, '').toLowerCase();
  const family = isIP(ip);
  if (family === 4) return classifyIPv4(ip);
  if (family !== 6) return 'blocked'; // unparseable: fail closed
  // IPv4-mapped (dotted or hex) and NAT64 forms carry an IPv4 address in the last 32 bits.
  const dotted = /^(?:::ffff:|64:ff9b::)(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (dotted?.[1]) return classifyIPv4(dotted[1]);
  const hex = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (hex?.[1] && hex[2]) {
    const hi = parseInt(hex[1], 16);
    const lo = parseInt(hex[2], 16);
    return classifyIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (ip === '::') return 'blocked';
  if (/^fe[89ab][0-9a-f]?:/.test(ip)) return 'blocked'; // fe80::/10 link-local
  if (ip === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(ip)) return 'private';
  return 'public';
}

/** Worst class among the host's addresses; 'unresolved' if DNS fails. */
async function classifyHost(hostname: string): Promise<AddressClass | 'unresolved'> {
  const host = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (/^metadata(\.google)?\.internal$/.test(host)) return 'blocked';
  if (isIP(host)) return classifyAddress(host);
  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(host, { all: true });
  } catch {
    return 'unresolved';
  }
  const classes = addrs.map((a) => classifyAddress(a.address));
  if (classes.length === 0) return 'unresolved';
  if (classes.includes('blocked')) return 'blocked';
  if (classes.includes('private')) return 'private';
  return 'public';
}

export async function assertCapturableUrl(raw: string): Promise<AddressClass | 'unresolved'> {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Not a valid URL: ${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Only http:// and https:// pages can be captured, not ${parsed.protocol}`);
  }
  const cls = await classifyHost(parsed.hostname);
  if (cls === 'blocked') {
    throw new Error(`Refusing to capture ${raw}: link-local, metadata or unspecified address.`);
  }
  return cls; // 'unresolved' is left to the browser, which reports the load error itself
}

// Every request the page makes (navigations, redirects, subresources, its own fetches) is
// checked against the resolved address: blocked hosts never load, and a page that started
// public can't reach private or loopback addresses.
async function requestAllowed(rawUrl: string, origin: AddressClass, hostCache: Map<string, Promise<AddressClass | 'unresolved'>>): Promise<boolean> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol === 'data:' || parsed.protocol === 'blob:') return true;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:' && parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    return false;
  }
  let pending = hostCache.get(parsed.hostname);
  if (!pending) {
    pending = classifyHost(parsed.hostname);
    hostCache.set(parsed.hostname, pending);
  }
  const cls = await pending;
  if (cls === 'blocked') return false;
  if (origin === 'public' && cls !== 'public') return false;
  return true;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function capturePage(
  url: string,
  opts: { width: number; height?: number; timeoutMs?: number }
): Promise<{ html: string; title: string; height: number }> {
  // An origin we couldn't resolve gets the strictest treatment: only public destinations.
  const checked = await assertCapturableUrl(url);
  const origin: AddressClass = checked === 'unresolved' ? 'public' : checked;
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
      // Own process group (POSIX), so cleanup can take Chrome's helper processes down with it.
      { stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32' }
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
    const hostCache = new Map<string, Promise<AddressClass | 'unresolved'>>();
    cdp.on('Fetch.requestPaused', (params, sid) => {
      const requestId = String(params.requestId);
      const reqUrl = String((params.request as { url?: string } | undefined)?.url ?? '');
      void requestAllowed(reqUrl, origin, hostCache)
        .then((allowed) =>
          allowed
            ? cdp.send('Fetch.continueRequest', { requestId }, sid)
            : cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sid)
        )
        .catch(() => undefined);
    });
    await s('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
    // Backstop for DNS rebinding: the address a response actually came from must pass the
    // same policy, or the capture is refused.
    let violation: string | null = null;
    cdp.on('Network.responseReceived', (params) => {
      const ip = String((params.response as { remoteIPAddress?: string } | undefined)?.remoteIPAddress ?? '');
      if (!ip) return;
      const cls = classifyAddress(ip);
      if (cls === 'blocked' || (origin === 'public' && cls !== 'public')) {
        violation ??= `${String((params.response as { url?: string }).url ?? '')} (${ip})`;
      }
    });
    await s('Network.enable');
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
    await s('Runtime.evaluate', { expression: SETTLE, awaitPromise: true });
    // Defence in depth on top of the request checks: the document we serialize must still be
    // on an allowed address.
    const landed = await s<{ result: { value?: string } }>('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    if (!landed.result.value || !(await requestAllowed(landed.result.value, origin, hostCache))) {
      throw new Error(`Refusing to capture ${url}: it ended up on ${landed.result.value ?? 'an unknown page'}.`);
    }
    const res = await s<{ result: { value?: string }; exceptionDetails?: { text?: string } }>('Runtime.evaluate', {
      expression: SERIALIZE,
      awaitPromise: true,
      returnByValue: true
    });
    if (violation) {
      throw new Error(`Refusing to capture ${url}: it reached a disallowed address, ${violation}.`);
    }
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
    if (proc?.pid) {
      const killGroup = (signal: NodeJS.Signals): void => {
        try {
          if (process.platform === 'win32') proc.kill(signal);
          else process.kill(-proc.pid!, signal);
        } catch {
          // already gone
        }
      };
      if (proc.exitCode === null) {
        const exited = new Promise<void>((r) => proc.once('exit', () => r()));
        killGroup('SIGTERM');
        await Promise.race([exited, sleep(3000)]);
      }
      killGroup('SIGKILL'); // stragglers in the group
    }
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // best effort: the OS temp dir is cleaned eventually
    }
  }
}
