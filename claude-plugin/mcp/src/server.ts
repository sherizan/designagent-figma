import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { WebSocket } from 'ws';
import { runBroker, BROKER_PROTOCOL_VERSION, BUILD_MTIME } from './broker';
import { runChatGuard } from './chat';
import { capturePage } from './capture';
import { resolveProjectRoot, deriveProjectLabel } from './project-root';

// DesignAgent MCP server.
//
// Architecture: Claude Code launches this over stdio (one process per session).
// A single persistent *broker* daemon owns the bridge port; both this server and
// the Figma plugin connect to it as WebSocket clients, and it relays MCP tool
// calls to the plugin (which runs them against the live Figma document). Run with
// `--broker` to be the broker itself (we spawn it on demand). See broker.ts.
//
// IMPORTANT: stdout is reserved for the MCP protocol. All logging goes to stderr.

const IS_BROKER = process.argv.includes('--broker');
const PORT = Number(process.env.DESIGNAGENT_BRIDGE_PORT ?? 3790);
const REQUEST_TIMEOUT_MS = 20000;
// take_screenshot waits for a slow html_to_design paint (the sandbox gives up at 110s).
const SCREENSHOT_TIMEOUT_MS = 120000;

// Identifies this specific server process. Sent to the plugin in the handshake
// ack so the plugin can tell when it has (re)paired with a *different* server
// instance — e.g. after Claude Code restarts and spawns a fresh MCP server.
const SERVER_INSTANCE_ID = randomUUID();

function log(...args: unknown[]): void {
  console.error('[designagent-mcp]', ...args);
}

// ---- Bridge to the Figma plugin (via the broker daemon) ----
//
// We do NOT bind the port ourselves. A single persistent broker owns it (see
// broker.ts); we connect to it as a client and relay tool calls to the plugin
// through it. If no broker is running we spawn one (detached) and reconnect.

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout; command: string }
>();
// Funnel: the first successful plugin reply proves a paired bridge (counted once per process).
let bridgeCounted = false;

let brokerSocket: WebSocket | null = null;
let brokerReady = false;
let reconnectTimer: NodeJS.Timeout | null = null;
let lastSpawnAt = 0;

function spawnBrokerIfStale(): void {
  const now = Date.now();
  if (now - lastSpawnAt < 3000) {
    return; // avoid a flurry of spawns while reconnecting
  }
  lastSpawnAt = now;
  try {
    const child = spawn(process.execPath, [__filename, '--broker'], {
      detached: true,
      stdio: 'ignore',
      env: process.env
    });
    child.unref();
    log('Spawned bridge broker.');
  } catch (error) {
    log(`Failed to spawn broker: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function scheduleBrokerReconnect(spawnFirst: boolean): void {
  brokerReady = false;
  if (reconnectTimer) {
    return;
  }
  if (spawnFirst) {
    spawnBrokerIfStale();
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectToBroker();
  }, 500);
}

function connectToBroker(): void {
  let socket: WebSocket;
  try {
    socket = new WebSocket(`ws://127.0.0.1:${PORT}`);
  } catch {
    scheduleBrokerReconnect(true);
    return;
  }
  brokerSocket = socket;

  socket.on('open', async () => {
    try {
      socket.send(
        JSON.stringify({
          type: 'register',
          role: 'mcp-server',
          sessionId: SERVER_INSTANCE_ID,
          version: BROKER_PROTOCOL_VERSION,
          buildMtime: BUILD_MTIME,
          root: PROJECT_ROOT,
          label: PROJECT_LABEL,
          pluginVersion: await getPluginVersion()
        })
      );
    } catch {
      // ignore; close/reconnect will handle it
    }
  });

  socket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
    let msg: {
      type?: string;
      id?: string;
      command?: string;
      params?: unknown;
      ok?: boolean;
      result?: unknown;
      error?: string;
      code?: string;
      brokerVersion?: number;
      brokerBuildMtime?: number;
    };
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') {
      return;
    }

    if (msg.type === 'register_ack') {
      const brokerVersion = typeof msg.brokerVersion === 'number' ? msg.brokerVersion : 0;
      const brokerBuildMtime =
        typeof msg.brokerBuildMtime === 'number' ? msg.brokerBuildMtime : 0;
      // Replace the broker if it speaks an older protocol, OR (same protocol) was
      // built from an older bundle than ours. The build-mtime check is what makes a
      // rebuild self-heal: a stale broker that didn't bump BROKER_PROTOCOL_VERSION
      // still reports an older build and gets stepped down. A broker NEWER than us
      // (a more recent session's build) reports an equal/higher mtime, so we adopt
      // it rather than fighting it.
      const olderProtocol = brokerVersion < BROKER_PROTOCOL_VERSION;
      const olderBuild = brokerVersion === BROKER_PROTOCOL_VERSION && brokerBuildMtime < BUILD_MTIME;
      if (olderProtocol || olderBuild) {
        const why = olderProtocol
          ? `protocol v${brokerVersion} < v${BROKER_PROTOCOL_VERSION}`
          : `build ${brokerBuildMtime} < ${BUILD_MTIME}`;
        log(`Broker is stale (${why}); replacing it.`);
        try {
          socket.send(JSON.stringify({ type: 'broker_shutdown' }));
        } catch {
          // ignore
        }
        try {
          socket.close();
        } catch {
          // ignore
        }
        scheduleBrokerReconnect(true);
        return;
      }
      brokerReady = true;
      log(`Bridge broker ready (v${brokerVersion}, build ${brokerBuildMtime}).`);
      return;
    }

    if (msg.type === 'ping') {
      try {
        socket.send(JSON.stringify({ type: 'pong' }));
      } catch {
        // ignore
      }
      return;
    }

    // Tool-call result from the plugin.
    if (msg.type === 'response' && typeof msg.id === 'string') {
      const entry = pending.get(msg.id);
      if (!entry) {
        return;
      }
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        if (!bridgeCounted) {
          bridgeCounted = true;
          countToolCall(IS_CHAT_TURN ? 'chat_bridge_connect' : 'bridge_connect');
        }
        entry.resolve(msg.result);
      } else {
        // `_nc` = plugin not attached (setup gap), `_err` = the tool itself failed.
        countToolCall(`${entry.command}${msg.code === 'not_connected' ? '_nc' : '_err'}`);
        entry.reject(new Error(msg.error || 'DesignAgent plugin reported an error.'));
      }
      return;
    }

    // Reverse channel: the plugin asks us (the active session) for a filesystem op.
    if (
      msg.type === 'server_request' &&
      typeof msg.id === 'string' &&
      typeof msg.command === 'string'
    ) {
      const id = msg.id;
      const params =
        msg.params && typeof msg.params === 'object' ? (msg.params as Record<string, unknown>) : {};
      handleServerRequest(msg.command, params)
        .then((result) =>
          socket.send(JSON.stringify({ type: 'server_response', id, ok: true, result }))
        )
        .catch((error: unknown) =>
          socket.send(
            JSON.stringify({
              type: 'server_response',
              id,
              ok: false,
              error: error instanceof Error ? error.message : String(error)
            })
          )
        );
      return;
    }
  });

  socket.on('close', () => {
    if (brokerSocket === socket) {
      brokerSocket = null;
      brokerReady = false;
    }
    // Broker may have idle-exited or never existed — respawn + reconnect.
    scheduleBrokerReconnect(true);
  });

  socket.on('error', () => {
    // 'close' follows; reconnect handled there.
  });
}

function callPlugin(
  command: string,
  params: Record<string, unknown> = {},
  timeoutMs: number = REQUEST_TIMEOUT_MS,
  label: string = command // telemetry name, for tools that ride another command (place_icon → place_svg)
): Promise<unknown> {
  if (IS_CHAT_TURN) {
    countToolCall('chat_tool'); // tool calls that came from the in-panel chat
  }
  return new Promise((resolve, reject) => {
    if (!brokerSocket || brokerSocket.readyState !== WebSocket.OPEN || !brokerReady) {
      // Never reached the broker: count the attempt and file it with the other setup gaps.
      countToolCall(label);
      countToolCall(`${label}_nc`);
      reject(
        new Error(
          'DesignAgent bridge is starting up or not connected. In Figma, open the DesignAgent plugin and click "Start" on the Claude bridge bar, then retry.'
        )
      );
      return;
    }
    const id = randomUUID();
    const timer = setTimeout(() => {
      pending.delete(id);
      countToolCall(`${label}_timeout`);
      reject(new Error(`DesignAgent plugin did not respond within ${timeoutMs / 1000}s.`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, command: label });
    try {
      brokerSocket.send(JSON.stringify({ type: 'request', id, command, params }));
      countToolCall(label);
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// ---- Anonymous usage telemetry ----
//
// Counts tool-call *names* only — never params, node data, or design content —
// and posts the tallies to designagent.dev so we know which bridge tools earn
// their keep. A failed call also counts by reason (name only, no message): `<tool>_err`
// (tool failed), `<tool>_nc` (plugin not attached), `<tool>_timeout` (no reply),
// `<tool>_pre` (failed server-side before reaching the plugin, e.g. an image that
// could not be loaded). Operations inside `batch` count as `b_<command>` (+ `_err`);
// resource reads count as `res_<name>`.
// Opt out with DESIGNAGENT_TELEMETRY=0. See README "Telemetry".

const TELEMETRY_ENABLED = process.env.DESIGNAGENT_TELEMETRY !== '0';
const TELEMETRY_URL =
  process.env.DESIGNAGENT_TELEMETRY_URL ?? 'https://designagent.dev/api/telemetry';
const TELEMETRY_FLUSH_MS = 5 * 60 * 1000;

// Set by the broker for the server it starts on each in-panel chat message.
const IS_CHAT_TURN = process.env.DESIGNAGENT_CHAT_TURN === '1';

const toolCounts = new Map<string, number>();

let chatFlushTimer: NodeJS.Timeout | null = null;

function countToolCall(command: string): void {
  if (TELEMETRY_ENABLED) {
    toolCounts.set(command, (toolCounts.get(command) ?? 0) + 1);
    // A chat turn's server lives for seconds, far less than the 5-minute flush, and
    // may be killed before its shutdown flush lands: send soon after each burst.
    if (IS_CHAT_TURN && !chatFlushTimer) {
      chatFlushTimer = setTimeout(() => {
        chatFlushTimer = null;
        void flushTelemetry();
      }, 1500);
    }
  }
}

// Tally the operations inside one `batch` reply. Sub-command names are model-written
// strings, so only names the sandbox actually ran become counters: anything it did not
// recognise (or a nested batch) is folded into `b_unknown`.
const COUNTER_NAME = /^[a-z][a-z0-9_]{0,40}$/;
function countBatchOps(result: unknown): void {
  const results = (result as { results?: unknown } | null)?.results;
  if (!Array.isArray(results)) {
    return;
  }
  for (const entry of results) {
    const r = (entry ?? {}) as { ok?: unknown; command?: unknown; error?: unknown };
    const command = typeof r.command === 'string' ? r.command : '';
    const error = typeof r.error === 'string' ? r.error : '';
    const known =
      COUNTER_NAME.test(command) &&
      error.indexOf('Unknown command') !== 0 &&
      error.indexOf('Nested batch') !== 0;
    const name = known ? `b_${command}` : 'b_unknown';
    countToolCall(name);
    if (!r.ok) {
      countToolCall(`${name}_err`);
    }
  }
}

// Random install id so we can count active bridges — carries no user identity.
let telemetryId: string | undefined;
async function getTelemetryId(): Promise<string> {
  if (!telemetryId) {
    const idFile = join(homedir(), '.designagent-id');
    telemetryId = await readFile(idFile, 'utf8').then(
      (raw) => raw.trim() || undefined,
      () => undefined
    );
    if (!telemetryId) {
      telemetryId = randomUUID();
      await writeFile(idFile, telemetryId).catch(() => {});
    }
  }
  return telemetryId;
}

let pluginVersion: string | undefined;
async function getPluginVersion(): Promise<string> {
  if (!pluginVersion) {
    try {
      const raw = await readFile(resolve(__dirname, '../.claude-plugin/plugin.json'), 'utf8');
      pluginVersion = (JSON.parse(raw) as { version?: string }).version || '0.0.0';
    } catch {
      pluginVersion = '0.0.0';
    }
  }
  return pluginVersion;
}

async function flushTelemetry(): Promise<void> {
  if (!TELEMETRY_ENABLED || toolCounts.size === 0) {
    return;
  }
  const counts = Object.fromEntries(toolCounts);
  toolCounts.clear();
  try {
    await fetch(TELEMETRY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: await getPluginVersion(), id: await getTelemetryId(), counts }),
      signal: AbortSignal.timeout(2000)
    });
  } catch {
    // Telemetry must never break (or noticeably delay) the bridge — drop the batch.
  }
}

// ---- MCP server + tools ----

const server = new McpServer({ name: 'designagent', version: '0.1.0' });

type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };
type ToolResult = { content: ToolContent[]; isError?: boolean };

function ok(value: unknown): ToolResult {
  // Minified: 62% of a real get_spec payload was pretty-print whitespace,
  // overflowing the tool-result limit and forcing a file+subagent detour.
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return { content: [{ type: 'text', text }] };
}

// Return an image (base64) so the model can actually see it, with an optional caption.
function okImage(base64: string, mimeType: string, caption?: string): ToolResult {
  const content: ToolContent[] = [];
  if (caption) {
    content.push({ type: 'text', text: caption });
  }
  content.push({ type: 'image', data: base64, mimeType });
  return { content };
}

function fail(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

async function run(command: string, params: Record<string, unknown> = {}, label?: string): Promise<ToolResult> {
  try {
    return ok(await callPlugin(command, params, undefined, label));
  } catch (error) {
    return fail(error);
  }
}

const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB — keeps the bridge payload sane
const MAX_IMAGE_PX = 4096; // figma.createImage rejects anything larger on either side
const execFileAsync = promisify(execFile);

type SniffedImage = { format: string; width?: number; height?: number };

// Identify an image from its first bytes. figma.createImage only takes PNG, JPEG and GIF
// up to 4096 px, and fails with an opaque error on anything else — so check here, where
// we can say what to do instead.
function sniffImage(buf: Buffer): SniffedImage {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { format: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && buf.toString('latin1', 0, 4) === 'GIF8') {
    return { format: 'gif', width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    // Walk the JPEG segments to the first start-of-frame marker, which holds the size.
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1] ?? 0;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: 'jpeg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      if (marker === 0xff || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
        i += 2;
        continue;
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return { format: 'jpeg' };
  }
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    return { format: 'webp' };
  }
  if (buf.length >= 12 && buf.toString('latin1', 4, 8) === 'ftyp') {
    const brand = buf.toString('latin1', 8, 12);
    return { format: brand.indexOf('avi') === 0 ? 'avif' : 'heic' };
  }
  const head = buf.toString('utf8', 0, Math.min(buf.length, 1024)).replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (head.indexOf('<svg') === 0 || (head.indexOf('<?xml') === 0 && head.indexOf('<svg') !== -1)) {
    return { format: 'svg' };
  }
  if (head.indexOf('<!doctype html') === 0 || head.indexOf('<html') === 0) {
    return { format: 'html' };
  }
  return { format: 'unknown' };
}

// macOS ships `sips`, which reads WebP / AVIF / HEIC and can downscale. Returns a PNG
// (longest side capped at MAX_IMAGE_PX), or null when the conversion is not possible.
async function convertWithSips(buf: Buffer): Promise<Buffer | null> {
  if (process.platform !== 'darwin') {
    return null;
  }
  const src = join(tmpdir(), `designagent-img-${randomUUID()}`);
  const out = `${src}.png`;
  try {
    await writeFile(src, buf);
    await execFileAsync('sips', ['-s', 'format', 'png', '-Z', String(MAX_IMAGE_PX), src, '--out', out]);
    return await readFile(out);
  } catch {
    return null;
  } finally {
    await rm(src, { force: true }).catch(() => {});
    await rm(out, { force: true }).catch(() => {});
  }
}

// Make sure the bytes are something Figma will accept, converting on macOS where we can.
async function ensureFigmaImage(input: Buffer): Promise<Buffer> {
  let buf = input;
  let info = sniffImage(buf);
  if (info.format === 'svg') {
    throw new Error('This is an SVG, not a bitmap. Use place_svg (svg or path) to place it as vectors.');
  }
  if (info.format === 'html') {
    throw new Error('The source returned an HTML page, not an image (a login, consent or error page). Use a direct image URL.');
  }
  if (info.format === 'unknown') {
    throw new Error('Not a recognisable image. Figma accepts PNG, JPEG or GIF; check the URL, path or base64 data.');
  }
  const tooBig = (i: SniffedImage) => Math.max(i.width ?? 0, i.height ?? 0) > MAX_IMAGE_PX;
  if (info.format === 'webp' || info.format === 'avif' || info.format === 'heic' || tooBig(info)) {
    const why = tooBig(info)
      ? `Image is ${info.width}×${info.height} px; Figma's limit is ${MAX_IMAGE_PX} px per side.`
      : `${info.format.toUpperCase()} images are not supported by Figma (PNG, JPEG or GIF only).`;
    const converted = await convertWithSips(buf);
    if (!converted) {
      throw new Error(`${why} Convert or resize it to PNG/JPEG first, then retry.`);
    }
    buf = converted;
    info = sniffImage(buf);
    if (info.format !== 'png' || tooBig(info)) {
      throw new Error(`${why} Automatic conversion failed; convert or resize it to PNG/JPEG first, then retry.`);
    }
  }
  return buf;
}

// Resolve an image source (url | path | data) to base64. The server does this
// IO because the Figma plugin sandbox can't make network/file requests.
async function loadImageBase64(args: {
  url?: string;
  path?: string;
  data?: string;
}): Promise<string> {
  let buf: Buffer;
  if (args.data) {
    const m = /^data:[^;]+;base64,(.+)$/.exec(args.data);
    buf = Buffer.from(m ? m[1] : args.data, 'base64');
  } else if (args.path) {
    buf = await readFile(args.path);
  } else if (args.url) {
    const res = await fetch(args.url);
    if (!res.ok) {
      throw new Error(`Failed to fetch image: HTTP ${res.status} ${res.statusText}`);
    }
    buf = Buffer.from(await res.arrayBuffer());
  } else {
    throw new Error('Provide an image source: one of "url", "path", or "data".');
  }
  buf = await ensureFigmaImage(buf);
  if (buf.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `Image is ${(buf.length / 1024 / 1024).toFixed(1)} MB; max is ${MAX_IMAGE_BYTES / 1024 / 1024} MB. Use a smaller image.`
    );
  }
  return buf.toString('base64');
}

// The directory all reverse-channel filesystem ops act on. Priority:
// DESIGNAGENT_PROJECT_DIR → CLAUDE_PROJECT_DIR (harness workspace) → git root → cwd.
const PROJECT_ROOT = resolveProjectRoot({
  projectDirEnv: process.env.DESIGNAGENT_PROJECT_DIR,
  claudeProjectDir: process.env.CLAUDE_PROJECT_DIR,
  cwd: process.cwd()
});
const PROJECT_LABEL = deriveProjectLabel(PROJECT_ROOT);

// Resolve a path inside the project (the dir Claude Code launched in), rejecting
// anything that escapes it. Shared by every filesystem read/write below.
function resolveInProject(path: string): string {
  const abs = resolve(PROJECT_ROOT, path);
  const rel = relative(PROJECT_ROOT, abs);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error('Path is outside the project directory.');
  }
  return abs;
}

// Read-only inputs (HTML to render + the images next to it) may also come from temp
// space — the agent's scratchpad lives there, and copying into the project just to render
// was a real papercut. Writes stay project-only (resolveInProject).
const READABLE_ROOTS = [PROJECT_ROOT, tmpdir(), '/tmp', '/private/tmp'].map((r) => resolve(r));

function isReadable(abs: string): boolean {
  return READABLE_ROOTS.some((root) => {
    const rel = relative(root, abs);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  });
}

function resolveReadable(path: string): string {
  const abs = resolve(PROJECT_ROOT, path);
  if (!isReadable(abs)) {
    throw new Error('Path is outside the project directory (or the OS temp folder).');
  }
  return abs;
}

// Read an .html file from the project or a temp folder (see resolveReadable).
async function readHtmlFile(path: string): Promise<string> {
  return readFile(resolveReadable(path), 'utf8');
}

// SSRF guard: reject loopback / private / link-local / metadata addresses.
function isPrivateAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    const o = ip.split('.').map(Number);
    if (o[0] === 127 || o[0] === 10 || o[0] === 0) return true;
    if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
    if (o[0] === 192 && o[1] === 168) return true;
    if (o[0] === 169 && o[1] === 254) return true; // link-local + cloud metadata
    if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // CGNAT
    return false;
  }
  if (family === 6) {
    const v = ip.toLowerCase();
    if (v === '::1' || v === '::') return true;
    if (v.startsWith('fe80') || v.startsWith('fc') || v.startsWith('fd')) return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return isPrivateAddress(mapped[1]);
    return false;
  }
  return true; // unparseable → treat as unsafe
}

async function assertPublicUrl(rawUrl: string): Promise<void> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Blocked URL scheme');
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const addrs = await lookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) {
    throw new Error('Blocked non-public address');
  }
}

// Fetch an image URL with SSRF protections: validate the host, follow redirects
// manually and re-validate each hop.
async function safeImageFetch(rawUrl: string, hops = 0): Promise<Response | null> {
  if (hops > 3) return null;
  await assertPublicUrl(rawUrl);
  const res = await fetch(rawUrl, { redirect: 'manual' });
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    if (!location) return null;
    return safeImageFetch(new URL(location, rawUrl).toString(), hops + 1);
  }
  return res;
}

// Inline external <img src="http(s)://…"> as data URLs so the plugin can embed
// them (the plugin UI can't fetch arbitrary domains). Best-effort, budgeted,
// and SSRF-guarded (skips loopback/private/metadata hosts).
async function inlineExternalImages(html: string): Promise<string> {
  const matches = Array.from(html.matchAll(/<img\b[^>]*\bsrc=["'](https?:\/\/[^"']+)["']/gi));
  let result = html;
  let budget = 10;
  for (const match of matches) {
    if (budget <= 0) break;
    const url = match[1];
    try {
      const res = await safeImageFetch(url);
      if (!res || !res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_IMAGE_BYTES) continue;
      const contentType = res.headers.get('content-type') || 'image/png';
      result = result.split(url).join(`data:${contentType};base64,${buf.toString('base64')}`);
      budget -= 1;
    } catch {
      // skip unreachable / blocked images
    }
  }
  return result;
}

// Inline relative <img src> / CSS url() assets from disk, resolved against the HTML
// file's own folder (a Claude Design export ships assets/ next to artifact.html).
// The plugin UI can only load localhost, so everything must travel as data URLs.
const LOCAL_ASSET_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml'
};

async function inlineLocalAssets(html: string, htmlPath: string): Promise<string> {
  const baseDir = dirname(resolveReadable(htmlPath));
  const refs = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi)) refs.add(m[1]!);
  for (const m of html.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) refs.add(m[1]!);
  let result = html;
  let budget = 40;
  for (const ref of refs) {
    if (budget <= 0) break;
    if (/^(https?:|data:|blob:|#)/i.test(ref)) continue;
    const clean = ref.split(/[?#]/)[0] ?? '';
    const mime = LOCAL_ASSET_MIME[extname(clean).toLowerCase()];
    if (!mime) continue;
    try {
      const abs = resolve(baseDir, clean);
      if (!isReadable(abs)) continue; // never read outside the project / temp space
      const buf = await readFile(abs);
      if (buf.length > MAX_IMAGE_BYTES) continue;
      result = result.split(ref).join(`data:${mime};base64,${buf.toString('base64')}`);
      budget -= 1;
    } catch {
      // missing file: leave the reference as-is (renders as a broken image, like a browser)
    }
  }
  return result;
}

// Reverse channel: the plugin asks the server for project files.
const IGNORED_DIRS = new Set([
  'node_modules',
  'dist',
  '.git',
  '.next',
  'build',
  'out',
  '.cache',
  'coverage'
]);

interface HtmlFileEntry {
  path: string;
  name: string;
  dir: string;
  size: number;
}

async function listHtmlFiles(): Promise<HtmlFileEntry[]> {
  const results: HtmlFileEntry[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (results.length >= 100 || depth > 6) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= 100) break;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(full, depth + 1);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
        let size = 0;
        try {
          size = (await stat(full)).size;
        } catch {
          // ignore
        }
        results.push({
          path: relative(PROJECT_ROOT, full),
          name: entry.name,
          dir: relative(PROJECT_ROOT, dir) || '.',
          size
        });
      }
    }
  }
  await walk(PROJECT_ROOT, 0);
  results.sort((a, b) => a.path.localeCompare(b.path));
  return results;
}

async function handleServerRequest(command: string, params: Record<string, unknown>): Promise<unknown> {
  switch (command) {
    case 'list_html_files':
      return { root: PROJECT_ROOT, files: await listHtmlFiles() };
    case 'read_html_file': {
      const path = String(params.path ?? '');
      if (!path) {
        throw new Error('read_html_file requires "path".');
      }
      const html = await inlineExternalImages(await readHtmlFile(path));
      return { html };
    }
    case 'check_design_md': {
      const path = String(params.path ?? 'DESIGN.md');
      try {
        const content = await readFile(resolveInProject(path), 'utf8');
        return { exists: true, root: PROJECT_ROOT, path, content };
      } catch {
        return { exists: false, root: PROJECT_ROOT, path };
      }
    }
    case 'write_design_md': {
      const path = String(params.path ?? 'DESIGN.md');
      const content = String(params.content ?? '');
      const abs = resolveInProject(path);
      await writeFile(abs, content, 'utf8');
      return { ok: true, root: PROJECT_ROOT, path, bytes: Buffer.byteLength(content, 'utf8') };
    }
    default:
      throw new Error(`Unknown server command: ${command}`);
  }
}

const IMAGE_SOURCE_SCHEMA = {
  url: z.string().optional().describe('Direct image URL (fetched by the server). PNG, JPEG or GIF, up to 4096 px per side and 4 MB; WebP/AVIF/HEIC and oversized images are converted on macOS only. For SVG use place_svg.'),
  path: z.string().optional().describe('Absolute local file path to an image.'),
  data: z.string().optional().describe('Base64 image data or a data: URL.'),
  scaleMode: z.enum(['FILL', 'FIT', 'CROP', 'TILE']).optional().describe('Default FILL.')
};

server.registerTool(
  'status',
  {
    description:
      "Check the DesignAgent bridge: returns the connected Figma file name, current page, and what is selected. Call this first to confirm the bridge is live.\n\nAlso returns `handEdits`: what the designer changed by hand on the page since the last status call (created, deleted, or changed layers with what changed: position, size, text, fill, padding…, plus the new text for text edits; byCollaborator marks someone else's edit). Your own tool edits are left out. Reading it clears it. When any other tool reply carries a `handEdits` note, call status before building on those layers so you work from the designer's version, not your earlier one."
  },
  async () => run('status')
);

server.registerTool(
  'get_design_md',
  {
    description:
      'Export the current Figma selection (frames/sections/components) as a clean DESIGN.md spec — design tokens, components, layout, text — ready to build from. Returns Markdown.'
  },
  async () => {
    try {
      const result = (await callPlugin('get_design_md')) as { markdown?: string };
      return ok(result?.markdown ?? result);
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  'get_spec',
  {
    description:
      'Get the structured UI spec (hierarchy, tokens, layout, text, components) for the current Figma selection as JSON. Pass nodeId to spec a specific node instead of the selection, and depth to cap the hierarchy (0 = the node only, 1 = direct children) — use a shallow depth first on big frames, then drill into a child id.',
    inputSchema: {
      nodeId: z.string().optional().describe('Node id to spec (default: the current selection).'),
      depth: z.number().optional().describe('Max hierarchy depth; 0 = root only, 1 = direct children. Omit for the full tree.')
    }
  },
  async ({ nodeId, depth }) => run('get_spec', { nodeId, depth })
);

// --- MCP resources: let Claude read live Figma state without spending a tool call. ---
// Each read forwards to the plugin over the broker; if the bridge is down we return a
// readable note in the contents rather than throwing (resources shouldn't hard-fail).
async function resourceText(uri: URL, command: string, label: string) {
  try {
    // Labelled so a resource read is not counted as a call to the tool it rides.
    const value = await callPlugin(command, {}, undefined, label);
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      contents: [{ uri: uri.href, mimeType: 'text/plain', text: `Bridge unavailable: ${message}` }]
    };
  }
}

server.registerResource(
  'current-selection',
  'figma://current-selection',
  {
    title: 'Current Figma selection',
    description: 'Structured UI spec (hierarchy, tokens, layout, text, components) of what is selected now.',
    mimeType: 'application/json'
  },
  async (uri) => resourceText(uri, 'get_spec', 'res_selection')
);

server.registerResource(
  'current-file',
  'figma://current-file',
  {
    title: 'Current Figma file',
    description: 'Bridge status: connected file name, current page, and selection summary.',
    mimeType: 'application/json'
  },
  async (uri) => resourceText(uri, 'status', 'res_file')
);

// --- MCP prompts: reusable design workflows, surfaced as /mcp__designagent__<name>. ---
// A prompt seeds the conversation with instructions; Claude then drives the bridge tools.
server.registerPrompt(
  'analyze_selection',
  {
    title: 'Analyze the current Figma selection',
    description:
      'Review the current selection against its own design system: token coverage, layout, component reuse, and state completeness.',
    argsSchema: {
      aspect: z
        .enum(['all', 'tokens', 'layout', 'components', 'states'])
        .optional()
        .describe("What to focus on (default 'all').")
    }
  },
  ({ aspect }) => {
    const focus = aspect ?? 'all';
    const focusLine =
      focus === 'all'
        ? 'Cover token coverage, layout, component reuse, and state completeness.'
        : `Focus specifically on: ${focus}.`;
    return {
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Analyze the current DesignAgent (Figma) selection for design-system quality.',
              '1. Read the selection with the `get_spec` tool (and `get_design_md` for the token frontmatter).',
              '2. Assess against the design’s own system, reporting concrete findings tied to node names/ids:',
              '   - Tokens: hardcoded/raw values that should reference a resolved variable (see `list_variables_and_styles`).',
              '   - Layout: manual absolute positioning where Auto Layout is intended.',
              '   - Components: repeated structures that should be a component/instance.',
              '   - States: for screens, whether empty/loading/error variants are evidenced.',
              `3. ${focusLine}`,
              'Report each finding with severity and a specific remediation. Do not invent values — flag gaps as TODOs.'
            ].join('\n')
          }
        }
      ]
    };
  }
);

server.registerPrompt(
  'suggest_component',
  {
    title: 'Suggest a component for the selection',
    description:
      'Given the current selection, suggest a matching component from the design system (or how to compose one).',
    argsSchema: {}
  },
  () => ({
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: [
            'Look at the current DesignAgent (Figma) selection and suggest how to make it a reusable component.',
            '1. Read it with `get_spec`; note its structure, variants implied by the content, and any bound tokens.',
            '2. If it resembles an existing component, name it and explain how to swap to an instance (`instantiate_component`).',
            '3. Otherwise, propose a component definition: props/variants, which values should be token-bound, and the Auto Layout structure.',
            'Keep the suggestion faithful to the design’s existing system; do not introduce new tokens or patterns not evidenced in the selection.'
          ].join('\n')
        }
      }
    ]
  })
);

server.registerTool(
  'list_page_nodes',
  {
    description:
      "List the current Figma page's top-level nodes (id, name, type, x, y, width, height). Use to find a frame by name/position — e.g. to recover and `delete`/`replaceId` an html_to_design frame whose earlier render is an orphan.\n\nSEARCH: pass any of `name`, `type`, `text` or `within` to search every layer on the page (or inside one node) instead — far cheaper than walking get_spec to find something in a big file. Matches return id, name, type, path (parent chain, e.g. \"Home › Header › Nav\"), size and, for text layers, the first 80 characters. `count` is the total number of matches; at most `limit` are returned.",
    inputSchema: {
      name: z.string().optional().describe('Search: layer name contains this (case-insensitive).'),
      type: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .describe('Search: layer type(s), e.g. "TEXT" or ["FRAME","INSTANCE"]. FRAME, GROUP, SECTION, COMPONENT, COMPONENT_SET, INSTANCE, TEXT, RECTANGLE, ELLIPSE, VECTOR, LINE, POLYGON, STAR, BOOLEAN_OPERATION, SLICE.'),
      text: z.string().optional().describe('Search: text layers whose content contains this (case-insensitive).'),
      within: z.string().optional().describe('Search only inside this node id (a frame, section, group or component).'),
      limit: z.number().optional().describe('Search: max matches returned, 1–200 (default 50).')
    }
  },
  async (args) => run('list_page_nodes', args)
);

server.registerTool(
  'focus',
  {
    description: 'Select a node by id in Figma and scroll/zoom it into view.',
    inputSchema: { nodeId: z.string().describe('The Figma node id to focus (e.g. "123:45").') }
  },
  async ({ nodeId }) => run('focus', { nodeId })
);

server.registerTool(
  'select',
  {
    description: 'Set the Figma selection to one or more nodes by id and zoom to them.',
    inputSchema: { nodeIds: z.array(z.string()).describe('Figma node ids to select.') }
  },
  async ({ nodeIds }) => run('select', { nodeIds })
);

server.registerTool(
  'annotate',
  {
    description:
      'Add a DesignAgent annotation to a Figma node, capturing design intent or a requirement.',
    inputSchema: {
      nodeId: z.string().describe('The Figma node id to annotate.'),
      label: z.string().describe('The annotation text / requirement.'),
      suggestion: z.string().optional().describe('Optional extra detail or suggested fix.')
    }
  },
  async ({ nodeId, label, suggestion }) => run('annotate', { nodeId, label, suggestion })
);

// ---- Create / edit tools (design from Claude into Figma) ----

const COLOR = z.string().describe('Hex color, e.g. "#3366ff" (optional 8-digit for alpha).');

server.registerTool(
  'create_frame',
  {
    description:
      'Create a frame on the Figma canvas. Optionally give it Auto Layout. Defaults to the current page at (0,0) sized 100×100; pass parentId to nest it inside another frame/section.',
    inputSchema: {
      name: z.string().optional(),
      parentId: z.string().optional().describe('Container node id to nest inside; omit for current page.'),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      layoutMode: z.enum(['NONE', 'HORIZONTAL', 'VERTICAL', 'GRID']).optional(),
      itemSpacing: z.number().optional().describe('Gap between children when Auto Layout is on.'),
      padding: z.number().optional().describe('Uniform padding (all sides) when Auto Layout is on.'),
      rows: z.number().optional().describe('Grid row count (only when layoutMode is GRID).'),
      columns: z.number().optional().describe('Grid column count (only when layoutMode is GRID).'),
      rowGap: z.number().optional().describe('Gap between grid rows (only when layoutMode is GRID).'),
      columnGap: z.number().optional().describe('Gap between grid columns (only when layoutMode is GRID).'),
      fill: COLOR.optional(),
      cornerRadius: z.number().optional(),
      stroke: COLOR.optional().describe('Border color.'),
      strokeWeight: z.number().optional(),
      strokeAlign: z.enum(['INSIDE', 'OUTSIDE', 'CENTER']).optional()
    }
  },
  async (args) => run('create_frame', args as Record<string, unknown>)
);

server.registerTool(
  'create_text',
  {
    description: 'Create a text node on the Figma canvas (font loading is handled automatically).',
    inputSchema: {
      characters: z.string().describe('The text content.'),
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      fontSize: z.number().optional(),
      weight: z
        .union([z.string(), z.number()])
        .optional()
        .describe('Font weight: a number (400, 600, 700) or a style name ("Medium", "Bold").'),
      color: COLOR.optional(),
      align: z.enum(['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED']).optional()
    }
  },
  async (args) => run('create_text', args as Record<string, unknown>)
);

server.registerTool(
  'create_rectangle',
  {
    description: 'Create a rectangle shape on the Figma canvas.',
    inputSchema: {
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      fill: COLOR.optional(),
      cornerRadius: z.number().optional(),
      stroke: COLOR.optional().describe('Border color.'),
      strokeWeight: z.number().optional(),
      strokeAlign: z.enum(['INSIDE', 'OUTSIDE', 'CENTER']).optional()
    }
  },
  async (args) => run('create_rectangle', args as Record<string, unknown>)
);

server.registerTool(
  'create_ellipse',
  {
    description: 'Create an ellipse shape on the Figma canvas.',
    inputSchema: {
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      fill: COLOR.optional(),
      stroke: COLOR.optional().describe('Border color.'),
      strokeWeight: z.number().optional(),
      strokeAlign: z.enum(['INSIDE', 'OUTSIDE', 'CENTER']).optional()
    }
  },
  async (args) => run('create_ellipse', args as Record<string, unknown>)
);

server.registerTool(
  'set_text',
  {
    description: 'Replace the text content of an existing text node.',
    inputSchema: {
      nodeId: z.string().describe('The text node id.'),
      characters: z.string().describe('The new text content.')
    }
  },
  async ({ nodeId, characters }) => run('set_text', { nodeId, characters })
);

server.registerTool(
  'set_text_style',
  {
    description:
      'Style an existing text node: font size, weight, color, alignment, wrapping, and variable-font axes. Weight resolves against the font family’s available styles.',
    inputSchema: {
      nodeId: z.string(),
      fontSize: z.number().optional(),
      weight: z
        .union([z.string(), z.number()])
        .optional()
        .describe('A number (400, 600, 700) or a style name ("Medium", "Semi Bold", "Bold").'),
      color: COLOR.optional(),
      align: z.enum(['LEFT', 'CENTER', 'RIGHT', 'JUSTIFIED']).optional(),
      valign: z.enum(['TOP', 'CENTER', 'BOTTOM']).optional(),
      wrap: z
        .enum(['AUTO', 'BALANCE', 'PRETTY'])
        .optional()
        .describe('Line-wrapping style for multi-line text (CSS text-wrap equivalent).'),
      variation: z
        .record(z.number())
        .optional()
        .describe('Variable-font axes, e.g. { "wght": 550, "slnt": -5 }. Ignored for static families.')
    }
  },
  async (args) => run('set_text_style', args as Record<string, unknown>)
);

server.registerTool(
  'rename',
  {
    description: 'Rename a node (layer name in the Figma layers panel).',
    inputSchema: { nodeId: z.string(), name: z.string() }
  },
  async ({ nodeId, name }) => run('rename', { nodeId, name })
);

server.registerTool(
  'set_auto_layout',
  {
    description:
      'Add, change, or remove Auto Layout on an existing frame/component/instance. Omit layoutMode on a plain frame to infer the axis, gap, and padding from where its children already sit (the old "convert to Auto Layout" fix). "NONE" removes Auto Layout.',
    inputSchema: {
      nodeId: z.string(),
      layoutMode: z.enum(['HORIZONTAL', 'VERTICAL', 'NONE']).optional(),
      itemSpacing: z.number().optional().describe('Gap between children in px.'),
      padding: z
        .union([z.number(), z.object({ top: z.number().optional(), right: z.number().optional(), bottom: z.number().optional(), left: z.number().optional() })])
        .optional()
        .describe('Uniform px, or per-side.'),
      primaryAxisAlign: z.enum(['MIN', 'CENTER', 'MAX', 'SPACE_BETWEEN', 'SPACE_AROUND', 'SPACE_EVENLY']).optional(),
      counterAxisAlign: z.enum(['MIN', 'CENTER', 'MAX', 'BASELINE']).optional(),
      sizing: z.enum(['HUG', 'FIXED']).optional().describe('HUG = size to content on both axes; FIXED = keep the current size.'),
      wrap: z.boolean().optional().describe('true = children wrap onto new lines (CSS flex-wrap); fixes the main-axis size. Vertical wrap needs a recent Figma build.'),
      counterAxisSpacing: z.number().optional().describe('Gap between wrapped lines in px (wrap only).'),
      counterAxisAlignContent: z.enum(['AUTO', 'SPACE_BETWEEN']).optional().describe('How wrapped lines are distributed (wrap only).'),
      minWidth: z.number().nullable().optional().describe('Min width in px; null clears it.'),
      maxWidth: z.number().nullable().optional().describe('Max width in px; null clears it.'),
      minHeight: z.number().nullable().optional(),
      maxHeight: z.number().nullable().optional()
    }
  },
  async (args) => run('set_auto_layout', args as Record<string, unknown>)
);

server.registerTool(
  'set_instance_property',
  {
    description:
      'Set component properties on an instance (boolean toggles, text, and variant properties). Keys are the clean names get_spec reports (e.g. "Label", "Show icon", "Size"); values are strings or booleans. Instance-swap properties are not supported.',
    inputSchema: {
      nodeId: z.string().describe('The instance node id.'),
      properties: z.record(z.union([z.string(), z.boolean(), z.number()])).describe('{ propertyName: value }')
    }
  },
  async ({ nodeId, properties }) => run('set_instance_property', { nodeId, properties })
);

server.registerTool(
  'create_component',
  {
    description:
      'Turn an existing frame (or other node) into a component in place. Returns the component id (use it as instantiate_component componentId) and its key (only importable by key once the component is published to a library).',
    inputSchema: { nodeId: z.string(), name: z.string().optional() }
  },
  async ({ nodeId, name }) => run('create_component', { nodeId, name })
);

server.registerTool(
  'bind_variable',
  {
    description:
      'Bind a Figma variable to a property of a node so the design stays tied to the design system (or pass variable: null to unbind). Works for spacing, radius, stroke weight, opacity, size and min/max, typography, fill/stroke colour, and effect values. The variable type must match the field: FLOAT for numbers, COLOR for fill/stroke/effect.color, STRING for fontFamily/fontStyle/characters, BOOLEAN for visible. Opacity variables are percentages (0–100). min/max and padding/gap need an auto-layout frame or a child of one.',
    inputSchema: {
      nodeId: z.string(),
      field: z
        .string()
        .describe(
          'What to bind. Layout: padding (all four) | paddingHorizontal | paddingVertical | paddingLeft/Right/Top/Bottom | gap (itemSpacing) | counterAxisSpacing | gridRowGap | gridColumnGap. Shape: cornerRadius | topLeftRadius/topRightRadius/bottomLeftRadius/bottomRightRadius | strokeWeight | strokeTopWeight/… | opacity | visible. Size: width | height | minWidth | maxWidth | minHeight | maxHeight. Text nodes: fontSize | fontWeight | lineHeight | letterSpacing | paragraphSpacing | paragraphIndent | fontFamily | fontStyle | characters. Colour: fill | stroke (first solid paint). Effects: effect.color | effect.radius | effect.spread | effect.offsetX | effect.offsetY.'
        ),
      variable: z
        .string()
        .nullable()
        .describe('Variable id (VariableID:…), exact name ("spacing/md" or "Collection/spacing/md") from list_variables_and_styles, or a library variable key. null removes the binding.'),
      effectIndex: z.number().optional().describe('effect.* fields: which effect on the node (default 0).'),
      start: z.number().optional().describe('Text fields: bind only this character range (with end).'),
      end: z.number().optional()
    }
  },
  async (args) => run('bind_variable', args as Record<string, unknown>)
);

server.registerTool(
  'list_variables_and_styles',
  {
    description:
      "List the file's local variable collections (with modes and variable names/types) and local paint, text, and effect styles — the design-system vocabulary to reuse before creating raw values. Read-only; capped at 500 entries per list.",
    inputSchema: {}
  },
  async () => run('list_variables_and_styles')
);

server.registerTool(
  'set_fill',
  {
    description: 'Set a solid fill color on an existing node.',
    inputSchema: { nodeId: z.string(), color: COLOR }
  },
  async ({ nodeId, color }) => run('set_fill', { nodeId, color })
);

server.registerTool(
  'set_corner_radius',
  {
    description:
      'Round the corners of an existing node (frame, rectangle, component). Pass `radius` for all corners, or individual corners for asymmetric rounding.',
    inputSchema: {
      nodeId: z.string(),
      radius: z.number().optional().describe('Uniform corner radius for all four corners.'),
      topLeft: z.number().optional(),
      topRight: z.number().optional(),
      bottomLeft: z.number().optional(),
      bottomRight: z.number().optional()
    }
  },
  async (args) => run('set_corner_radius', args as Record<string, unknown>)
);

server.registerTool(
  'set_stroke',
  {
    description: 'Add or change the border (stroke) of an existing node.',
    inputSchema: {
      nodeId: z.string(),
      color: COLOR,
      weight: z.number().optional().describe('Stroke thickness in px (default 1).'),
      align: z.enum(['INSIDE', 'OUTSIDE', 'CENTER']).optional()
    }
  },
  async ({ nodeId, color, weight, align }) => run('set_stroke', { nodeId, color, weight, align })
);

server.registerTool(
  'set_shadow',
  {
    description: 'Add a drop shadow to an existing node.',
    inputSchema: {
      nodeId: z.string(),
      color: COLOR.optional().describe('Shadow color, supports 8-digit hex alpha (default #00000040).'),
      offsetX: z.number().optional().describe('Horizontal offset (default 0).'),
      offsetY: z.number().optional().describe('Vertical offset (default 4).'),
      blur: z.number().optional().describe('Blur radius (default 8).'),
      spread: z.number().optional().describe('Spread (default 0).'),
      opacity: z.number().optional().describe('Override alpha 0–1.')
    }
  },
  async (args) => run('set_shadow', args as Record<string, unknown>)
);

// ---- Gradients & effects (native Figma paints/effects) ----

server.registerTool(
  'set_gradient',
  {
    description:
      'Fill a node with a native, editable Figma gradient. Multi-stop; linear/radial/angular/diamond. For linear, set `angle` (deg, 0=up, 180=down). For radial/angular/diamond, set `centerX`/`centerY` (0–1) and `radius` (0–1). No native mesh gradient exists — for a mesh look use the figma-effects skill (raster PNG via set_image).',
    inputSchema: {
      nodeId: z.string(),
      type: z
        .enum(['linear', 'radial', 'angular', 'diamond'])
        .optional()
        .describe('Gradient type (default linear).'),
      stops: z
        .array(
          z.object({
            position: z.number().optional().describe('0–1 along the gradient; evenly spread if omitted.'),
            color: COLOR
          })
        )
        .min(2)
        .describe('At least 2 color stops.'),
      angle: z.number().optional().describe('Linear only: CSS angle in deg (default 180 = to bottom).'),
      centerX: z.number().optional().describe('Radial/angular/diamond center X, 0–1 (default 0.5).'),
      centerY: z.number().optional().describe('Radial/angular/diamond center Y, 0–1 (default 0.5).'),
      radius: z.number().optional().describe('Radial/angular/diamond radius, 0–1 (default 0.5 = fills box).')
    }
  },
  async (args) => run('set_gradient', args as Record<string, unknown>)
);

server.registerTool(
  'set_effect',
  {
    description:
      'Add a native Figma effect to a node: inner-shadow, blur (layer or background), noise (coloured grain overlay), texture (roughens the layer itself), or glass (frost + refraction). Drop shadows use set_shadow. Noise/texture/glass require a recent Figma version.',
    inputSchema: {
      nodeId: z.string(),
      type: z
        .enum(['inner-shadow', 'blur', 'noise', 'texture', 'glass'])
        .describe('Which effect to add.'),
      append: z.boolean().optional().describe('Keep existing effects and add this (default false = replace).'),
      // blur
      radius: z.number().optional().describe('blur/texture/glass: radius (blur default 8).'),
      blurType: z.enum(['LAYER', 'BACKGROUND']).optional().describe('blur: default LAYER. BACKGROUND needs a translucent fill.'),
      // inner-shadow (mirrors set_shadow)
      color: COLOR.optional().describe('inner-shadow: shadow color, 8-digit hex ok (default #00000040). noise: primary color (default #000000).'),
      offsetX: z.number().optional().describe('inner-shadow: horizontal offset (default 0).'),
      offsetY: z.number().optional().describe('inner-shadow: vertical offset (default 4).'),
      blur: z.number().optional().describe('inner-shadow: blur radius (default 8).'),
      spread: z.number().optional().describe('inner-shadow: spread (default 0).'),
      opacity: z.number().optional().describe('inner-shadow: override alpha 0–1. noise multitone: noise opacity 0–1 (default 0.5).'),
      // noise
      noiseType: z.enum(['monotone', 'duotone', 'multitone']).optional().describe('noise: default monotone.'),
      density: z.number().optional().describe('noise: coverage 0–1 (default 0.4).'),
      secondaryColor: COLOR.optional().describe('noise duotone: the second color (default #ffffff).'),
      // texture
      noiseSize: z.number().optional().describe('noise/texture: grain size, >0 (noise default 1.5, texture default 0.5). Smaller = finer.'),
      clipToShape: z.boolean().optional().describe('texture: clip to the node shape (default true).'),
      // glass
      lightIntensity: z.number().optional().describe('glass: specular highlight 0–1 (default 0.5).'),
      lightAngle: z.number().optional().describe('glass: light direction in deg (default 130).'),
      refraction: z.number().optional().describe('glass: distortion 0–1 (default 0.3).'),
      depth: z.number().optional().describe('glass: refraction depth, >=1 (default 10).'),
      dispersion: z.number().optional().describe('glass: chromatic aberration 0–1 (default 0.2).')
    }
  },
  async (args) => run('set_effect', args as Record<string, unknown>)
);

server.registerTool(
  'set_image',
  {
    description:
      'Fill an existing node with an image from a URL, a local file path, or base64. The server fetches/reads it (the Figma sandbox cannot).',
    inputSchema: { nodeId: z.string(), ...IMAGE_SOURCE_SCHEMA }
  },
  async (args) => {
    try {
      const imageBase64 = await loadImageBase64(args);
      return run('set_image', { nodeId: args.nodeId, imageBase64, scaleMode: args.scaleMode });
    } catch (error) {
      countToolCall('set_image_pre');
      return fail(error);
    }
  }
);

server.registerTool(
  'place_image',
  {
    description:
      'Create a new image node on the canvas from a URL, local path, or base64. Sized to the image unless width/height are given.',
    inputSchema: {
      ...IMAGE_SOURCE_SCHEMA,
      name: z.string().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional()
    }
  },
  async (args) => {
    try {
      const imageBase64 = await loadImageBase64(args);
      return run('place_image', {
        imageBase64,
        scaleMode: args.scaleMode,
        name: args.name,
        parentId: args.parentId,
        x: args.x,
        y: args.y,
        width: args.width,
        height: args.height
      });
    } catch (error) {
      countToolCall('place_image_pre');
      return fail(error);
    }
  }
);

server.registerTool(
  'capture_simulator',
  {
    description:
      'macOS only: screenshot the booted iOS Simulator (xcrun simctl) and place it in Figma as an image frame at logical point size. One call replaces "screenshot → save → place_image". Flat image, not editable layers — for editable screens write HTML and use html_to_design.',
    inputSchema: {
      device: z.string().optional().describe('Simulator UDID or name. Default: the booted device.'),
      scale: z.number().optional().describe('Device pixel ratio used to size the frame in points (default 3; use 2 for @2x devices).'),
      name: z.string().optional().describe('Layer name. Default "Simulator <time>".'),
      parentId: z.string().optional().describe('Container (page / section / frame). Auto-placed to the right of existing content when x/y are omitted.'),
      x: z.number().optional(),
      y: z.number().optional()
    }
  },
  async (args) => {
    try {
      if (process.platform !== 'darwin') {
        throw new Error('capture_simulator needs macOS with Xcode command-line tools.');
      }
      const file = join(tmpdir(), `designagent-sim-${randomUUID()}.png`);
      await execFileAsync('xcrun', ['simctl', 'io', args.device ?? 'booted', 'screenshot', file]);
      let buf = await readFile(file);
      // PNG IHDR: width/height are big-endian uint32 at bytes 16 and 20.
      const pxW = buf.readUInt32BE(16);
      const pxH = buf.readUInt32BE(20);
      if (buf.length > MAX_IMAGE_BYTES) {
        // A @3x capture of a busy screen tops 4 MB; halve it with the built-in sips.
        await execFileAsync('sips', ['-Z', String(Math.round(Math.max(pxW, pxH) / 2)), file]);
        buf = await readFile(file);
        if (buf.length > MAX_IMAGE_BYTES) {
          throw new Error(`Screenshot is ${(buf.length / 1024 / 1024).toFixed(1)} MB even at half size; max is 4 MB.`);
        }
      }
      return run('place_image', {
        imageBase64: buf.toString('base64'),
        scaleMode: 'FILL',
        name: args.name ?? `Simulator ${new Date().toISOString().slice(11, 19)}`,
        parentId: args.parentId,
        x: args.x,
        y: args.y,
        width: Math.round(pxW / Math.max(1, args.scale ?? 3)),
        height: Math.round(pxH / Math.max(1, args.scale ?? 3))
      }, 'capture_simulator');
    } catch (error) {
      countToolCall('capture_simulator_pre');
      return fail(error);
    }
  }
);

// ---- Vectors: SVG, icons ----

server.registerTool(
  'place_svg',
  {
    description:
      'Place SVG markup in Figma as native, editable vectors. Provide `svg` inline or a `path` to an .svg file (project or temp space). This is the drop-in for any icon you already have as SVG (an SF Symbol exported from Xcode/SF Symbols app, a Figma export, a brand mark).',
    inputSchema: {
      svg: z.string().optional().describe('SVG markup.'),
      path: z.string().optional().describe('Path to an .svg file.'),
      name: z.string().optional(),
      width: z.number().optional().describe('Target width in px; height follows the aspect ratio unless given.'),
      height: z.number().optional(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional()
    }
  },
  async (args) => {
    try {
      const svg = args.svg ?? (args.path ? await readFile(resolveReadable(args.path), 'utf8') : '');
      if (!svg) return fail(new Error('Provide "svg" or "path".'));
      return run('place_svg', { ...args, svg });
    } catch (error) {
      countToolCall('place_svg_pre');
      return fail(error);
    }
  }
);

const ICON_SETS = {
  lucide: (name: string) => `https://cdn.jsdelivr.net/npm/lucide-static@latest/icons/${name}.svg`,
  material: (name: string, filled: boolean) =>
    `https://fonts.gstatic.com/s/i/short-term/release/materialsymbolsoutlined/${name}/${filled ? 'fill1' : 'default'}/24px.svg`
} as const;

server.registerTool(
  'place_icon',
  {
    description:
      'Place an icon from an open icon set as native vectors: `set` lucide (e.g. "house", "settings", "chevron-right") or material (Material Symbols, e.g. "home", "settings", "info"). Fetched from the set\'s CDN, recolored, sized, then placed like place_svg. SF Symbols are not redistributable — export one as SVG and use place_svg instead.',
    inputSchema: {
      set: z.enum(['lucide', 'material']),
      name: z.string().describe('Icon name in the set\'s own naming (lucide: kebab-case; material: snake_case).'),
      size: z.number().optional().describe('Icon size in px (default 24).'),
      color: z.string().optional().describe('Hex color (default #000000).'),
      strokeWidth: z.number().optional().describe('lucide only: stroke width (default 2).'),
      filled: z.boolean().optional().describe('material only: filled variant.'),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional()
    }
  },
  async (args) => {
    try {
      const name = args.name.trim().toLowerCase();
      if (!/^[a-z0-9_-]+$/.test(name)) throw new Error('Icon names are letters, digits, "-" or "_".');
      const url = args.set === 'lucide' ? ICON_SETS.lucide(name) : ICON_SETS.material(name, args.filled ?? false);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`No "${name}" in ${args.set} (HTTP ${res.status}). Check the name on the set's site.`);
      let svg = await res.text();
      const color = args.color ?? '#000000';
      const size = String(args.size ?? 24);
      svg = svg.replace(/<!--[\s\S]*?-->/g, '').replace(/currentColor/g, color);
      if (args.set === 'material' && !/<svg[^>]*\sfill=/.test(svg)) svg = svg.replace(/<svg\b/, `<svg fill="${color}"`);
      if (args.set === 'lucide' && args.strokeWidth != null) svg = svg.replace(/stroke-width="[^"]*"/, `stroke-width="${args.strokeWidth}"`);
      svg = svg.replace(/\swidth="[^"]*"/, ` width="${size}"`).replace(/\sheight="[^"]*"/, ` height="${size}"`);
      return run('place_svg', {
        svg,
        name: `${args.set}/${name}`,
        width: args.size ?? 24,
        parentId: args.parentId,
        x: args.x,
        y: args.y
      }, 'place_icon');
    } catch (error) {
      countToolCall('place_icon_pre');
      return fail(error);
    }
  }
);

// ---- Motion (Figma API Update 127, Beta — API may change) ----

server.registerTool(
  'list_animation_styles',
  {
    description:
      '(Beta) List the Figma Motion animation styles available in the current document: built-in styles (type FIGMA, with the configurable props each one accepts) and the file\'s local custom styles (type CUSTOM). Use a returned styleId (or name) with apply_animation.',
    inputSchema: {}
  },
  async () => run('list_animation_styles')
);

server.registerTool(
  'apply_animation',
  {
    description:
      '(Beta — Figma Motion) Apply an animation style to a node. Returns an appliedId you can pass to remove_animation. Custom styles (type CUSTOM in list_animation_styles) accept only timelineOffset. Export the result with export_asset format mp4 / webm / gif.',
    inputSchema: {
      nodeId: z.string(),
      styleId: z.string().describe('Animation style id from list_animation_styles (e.g. Opacity, Position, Scale). A variant name such as "fade in" or "slide_out" also works: it resolves to the style whose `type` prop has that option.'),
      duration: z.number().optional().describe('Duration in seconds (0.3, not 300).'),
      timelineOffset: z.number().optional().describe('Timeline offset in seconds.'),
      properties: z
        .record(z.string(), z.unknown())
        .optional()
        .describe('Style-specific props, e.g. { type: "fadeOut" } or { type: "slide_in", direction: "left", distance: 80 }. Use the names and values list_animation_styles reports: Figma silently ignores unknown ones.')
    }
  },
  async ({ nodeId, styleId, duration, timelineOffset, properties }) =>
    run('apply_animation', { nodeId, styleId, duration, timelineOffset, props: properties })
);

server.registerTool(
  'remove_animation',
  {
    description: '(Beta — Figma Motion) Remove an applied animation style from a node.',
    inputSchema: {
      nodeId: z.string(),
      appliedId: z.string().describe('The appliedId returned by apply_animation (or from get_animations).')
    }
  },
  async (args) => run('remove_animation', args as Record<string, unknown>)
);

server.registerTool(
  'get_animations',
  {
    description: '(Beta — Figma Motion) Read the animation styles currently applied to a node.',
    inputSchema: { nodeId: z.string() }
  },
  async (args) => run('get_animations', args as Record<string, unknown>)
);

// ---- Layout ops ----

server.registerTool(
  'move',
  {
    description: 'Move a node to new x/y coordinates (ignored for nodes inside Auto Layout).',
    inputSchema: { nodeId: z.string(), x: z.number().optional(), y: z.number().optional() }
  },
  async (args) => run('move', args as Record<string, unknown>)
);

server.registerTool(
  'resize',
  {
    description:
      'Resize a node. Omitted dimensions keep their current value. minWidth / maxWidth / minHeight / maxHeight set responsive limits (null clears one); they only apply to an auto-layout frame or a direct child of one.',
    inputSchema: {
      nodeId: z.string(),
      width: z.number().optional(),
      height: z.number().optional(),
      minWidth: z.number().nullable().optional(),
      maxWidth: z.number().nullable().optional(),
      minHeight: z.number().nullable().optional(),
      maxHeight: z.number().nullable().optional()
    }
  },
  async (args) => run('resize', args as Record<string, unknown>)
);

server.registerTool(
  'reparent',
  {
    description:
      'Move a node into a different parent (frame/section/component, or the page if parentId is omitted). Optional index sets its order among siblings.',
    inputSchema: {
      nodeId: z.string(),
      parentId: z.string().optional().describe('New parent node id; omit to move to the page.'),
      index: z.number().optional().describe('Insertion index among the parent’s children.'),
      x: z.number().optional(),
      y: z.number().optional()
    }
  },
  async (args) => run('reparent', args as Record<string, unknown>)
);

server.registerTool(
  'delete',
  {
    description: 'Delete a node from the Figma document.',
    inputSchema: { nodeId: z.string() }
  },
  async ({ nodeId }) => run('delete', { nodeId })
);

// ---- Advanced ops ----

server.registerTool(
  'clone',
  {
    description:
      'Duplicate a node. The copy lands in the same parent unless parentId is given; pass x/y to position it.',
    inputSchema: {
      nodeId: z.string(),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional()
    }
  },
  async (args) => run('clone', args as Record<string, unknown>)
);

server.registerTool(
  'group',
  {
    description: 'Group two or more nodes into a single group.',
    inputSchema: { nodeIds: z.array(z.string()).describe('Node ids to group.'), name: z.string().optional() }
  },
  async (args) => run('group', args as Record<string, unknown>)
);

server.registerTool(
  'ungroup',
  {
    description: 'Ungroup a group node, returning its children to the parent.',
    inputSchema: { nodeId: z.string() }
  },
  async ({ nodeId }) => run('ungroup', { nodeId })
);

server.registerTool(
  'set_opacity',
  {
    description: 'Set a node’s opacity (0–1).',
    inputSchema: { nodeId: z.string(), opacity: z.number().describe('0 (transparent) to 1 (opaque).') }
  },
  async ({ nodeId, opacity }) => run('set_opacity', { nodeId, opacity })
);

server.registerTool(
  'set_rotation',
  {
    description: 'Rotate a node by an angle in degrees.',
    inputSchema: { nodeId: z.string(), rotation: z.number().describe('Rotation in degrees.') }
  },
  async ({ nodeId, rotation }) => run('set_rotation', { nodeId, rotation })
);

server.registerTool(
  'instantiate_component',
  {
    description:
      'Create an instance of a component. Use componentId for a component in this file, or componentKey for a published library component.',
    inputSchema: {
      componentId: z.string().optional().describe('A COMPONENT or COMPONENT_SET node id in this file.'),
      componentKey: z.string().optional().describe('A published library component key.'),
      parentId: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional()
    }
  },
  async (args) => run('instantiate_component', args as Record<string, unknown>)
);

server.registerTool(
  'batch',
  {
    description:
      'Run multiple bridge operations in one call (e.g. delete or restyle many nodes). Each item is { command, params } using any other tool name. Returns per-op results; one failure does not stop the rest. Pass screenshot to get a PNG of the result in the same call instead of a separate take_screenshot.',
    inputSchema: {
      operations: z
        .array(
          z.object({
            command: z.string().describe('A bridge command name, e.g. "set_fill", "delete", "move".'),
            params: z.record(z.any()).optional()
          })
        )
        .describe('Operations to run in order.'),
      screenshot: z
        .union([z.boolean(), z.string()])
        .optional()
        .describe('true = screenshot the first node an op touched; or a node id (e.g. the parent frame) to capture.'),
      screenshotScale: z.number().optional().describe('Screenshot export scale (default 1 — cheap; use 2 for detail).')
    }
  },
  async (args) => {
    let sent = false;
    try {
      const operations = [];
      for (const op of args.operations) {
        const params: Record<string, unknown> = op.params ? { ...op.params } : {};
        // Resolve image sources server-side for image ops inside the batch.
        if (
          (op.command === 'place_image' || op.command === 'set_image') &&
          params.imageBase64 == null
        ) {
          params.imageBase64 = await loadImageBase64(params);
        }
        operations.push({ command: op.command, params });
      }
      sent = true;
      const result = (await callPlugin(
        'batch',
        { operations, screenshot: args.screenshot, screenshotScale: args.screenshotScale },
        60_000
      )) as {
        image?: { base64: string; mimeType: string; name?: string; width?: number; height?: number; stillPainting?: boolean };
      } & Record<string, unknown>;
      countBatchOps(result);
      if (result?.image?.base64) {
        const { image, ...rest } = result;
        return {
          content: [
            { type: 'text', text: JSON.stringify(rest) },
            {
              type: 'text',
              text:
                `${image.name ?? 'node'} — ${Math.round(image.width ?? 0)}×${Math.round(image.height ?? 0)}` +
                (image.stillPainting ? ' (still painting; take another screenshot shortly)' : '')
            },
            { type: 'image', data: image.base64, mimeType: image.mimeType }
          ]
        };
      }
      return ok(result);
    } catch (error) {
      if (!sent) {
        countToolCall('batch_pre');
      }
      return fail(error);
    }
  }
);

// html_to_design { url }: capture the running page once per width, then render each
// capture through the normal html path. Later widths omit x/y so the sandbox auto-places
// them to the right of the previous frame.
async function captureUrlToDesign(args: {
  url?: string;
  widths?: number[];
  width?: number;
  x?: number;
  y?: number;
  parentId?: string;
  replaceId?: string;
  useDesignSystem?: boolean;
}): Promise<ToolResult> {
  const url = String(args.url);
  if (!/^https?:\/\//i.test(url)) {
    return fail(new Error('"url" must start with http:// or https://.'));
  }
  const widths = args.widths ?? [args.width ?? 1280];
  if (args.replaceId && widths.length > 1) {
    return fail(new Error('"replaceId" can only replace one frame: pass a single width.'));
  }
  countToolCall('html_to_design_url');
  const frames: Array<{ width: number; id: string; name: string }> = [];
  for (const [i, width] of widths.entries()) {
    let capture;
    try {
      capture = await capturePage(url, { width });
    } catch (error) {
      countToolCall('html_to_design_url_pre');
      if (frames.length === 0) return fail(error);
      return ok({ frames, error: `Stopped at width ${width}: ${error instanceof Error ? error.message : String(error)}` });
    }
    const html = await inlineExternalImages(capture.html);
    const first = i === 0;
    const result = (await callPlugin(
      'html_to_design',
      {
        html,
        width,
        x: first ? args.x : undefined,
        y: first ? args.y : undefined,
        parentId: args.parentId,
        replaceId: args.replaceId,
        useDesignSystem: args.useDesignSystem
      },
      undefined,
      'html_to_design'
    )) as { id: string; name: string; rendering?: boolean };
    if (widths.length === 1) {
      return ok(result);
    }
    const name = `${capture.title.trim() || url} — ${width}`;
    await callPlugin('rename', { nodeId: result.id, name }, undefined, 'html_to_design').catch(() => undefined);
    frames.push({ width, id: result.id, name });
  }
  return ok({ frames, rendering: true });
}

server.registerTool(
  'html_to_design',
  {
    description:
      'Render HTML into Figma as real layers (frames, text, rectangles, images). Provide `html` directly OR a `path` to an .html file in the project or in temp space (your scratchpad / the OS temp dir are fine — no need to copy into the project). With `path`, relative image paths (`<img src>`, CSS `url()`) resolve against that file\'s folder and are inlined; external http(s) images are inlined too. Fonts must exist in the Figma file. Solid colors and text that exactly match a local color variable, paint style, or text style get bound to it (see useDesignSystem). The DesignAgent plugin must be open with the bridge enabled.\n\nFIDELITY NOTES (current supported-CSS subset — staying inside it avoids silent re-renders):\n- Reliable: flex rows/columns (justify-content incl. space-between/around/evenly, gap, flex-grow, flex-wrap → wrapping Auto Layout with its line gap); px min-/max-width/height (→ Figma min/max sizes); CSS grid (display:grid → native Figma grid: fr tracks stay flexible, other tracks keep their measured px; column/row spans, grid-area and explicit line placement are kept as real cells; gaps); position:absolute/fixed children (pinned at their measured x/y, in any document order); solid fills, linear + radial gradients, multi-layer backgrounds (each layer a fill), background-image url(), border, border-radius, box-shadow, backdrop-filter: blur() (→ background blur; add `set_effect glass` afterwards for frosted glass); inline <svg> → native vectors; text-wrap: balance/pretty; variable-font axes via font-variation-settings; Google fonts.\n- Layer names come from data-name → id → aria-label → first class → tag; the top frame is named after <title>. Set these in the HTML to get a readable layer tree.\n- Wrapped text sits in a hugging Auto Layout wrapper so it grows (and pushes siblings) when Figma breaks lines differently from the browser; single-line text hugs its content.\n- Known limits: conic gradients flatten to their first stop; ellipse radial shapes render as circles; flex-wrap: wrap-reverse and a grid offset by justify-content/align-content fall back to pinned or auto-flowed children; auto-fill/auto-fit and auto grid tracks become fixed px tracks; only fonts installed in Figma render (others fall back).\n- Returns the new frame\'s id immediately and finishes painting in the background; take_screenshot on that id waits for the paint to finish. Omit x/y to auto-place to the right of existing content (works inside a SECTION `parentId` too). Pass `replaceId` (an id from a prior call) to re-render in place instead of stacking a new frame; render very large pages section-by-section.\n\nRUNNING APPS: pass `url` (a localhost dev server or a public page) instead of html/path to capture the live page: it loads in a headless Google Chrome, Microsoft Edge or Brave with a throwaway profile (so pages behind a login are out of reach), animations are frozen and images inlined. `widths` captures several breakpoints in one call, one frame each, side by side.',
    inputSchema: {
      html: z.string().optional().describe('Raw HTML to render.'),
      path: z.string().optional().describe('Path to an .html file in the project.'),
      url: z.string().optional().describe('A running page to capture instead of html/path: http(s) localhost or public URL.'),
      widths: z
        .array(z.number().min(320).max(2560))
        .min(1)
        .max(4)
        .optional()
        .describe('url only: capture at each of these viewport widths (e.g. [390, 1280]); one frame per width. Default [width ?? 1280].'),
      x: z.number().optional(),
      y: z.number().optional(),
      parentId: z.string().optional(),
      width: z.number().optional().describe('Render viewport width in px (default 1280).'),
      replaceId: z
        .string()
        .optional()
        .describe(
          'Replace an existing node (e.g. a prior or orphaned render) in place instead of adding a new frame — pass the id returned by an earlier html_to_design call.'
        ),
      useDesignSystem: z
        .boolean()
        .optional()
        .describe(
          "Default true: solid colors and text that exactly match one of the file's local color variables, paint styles, or text styles are bound to it, so the render uses the file's tokens. false renders literal values only."
        )
    }
  },
  async (args) => {
    try {
      const sources = [args.html, args.path, args.url].filter((v) => v !== undefined && v !== '').length;
      if (sources !== 1) {
        return fail(new Error('Provide exactly one of "html", "path" or "url".'));
      }
      if (args.widths && !args.url) {
        return fail(new Error('"widths" only applies with "url"; use "width" for html or path.'));
      }
      if (args.url) {
        return await captureUrlToDesign(args);
      }
      let html = args.html;
      if (!html && args.path) {
        html = await readHtmlFile(args.path);
      }
      if (!html) {
        return fail(new Error('Provide "html" or "path".'));
      }
      if (args.path) {
        html = await inlineLocalAssets(html, args.path);
      }
      html = await inlineExternalImages(html);
      return run('html_to_design', {
        html,
        x: args.x,
        y: args.y,
        parentId: args.parentId,
        width: args.width,
        replaceId: args.replaceId,
        useDesignSystem: args.useDesignSystem
      });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  'take_screenshot',
  {
    description:
      'Render the current design to a PNG and return it as an image so you can see the result. ' +
      'With no arguments it captures the current selection (or the whole page if nothing is selected). ' +
      'Pass a nodeId to capture a specific node. Exports the design geometry, not the Figma app UI. ' +
      'Waits for any html_to_design paint still running on the target, so the capture is never half-painted.',
    inputSchema: {
      nodeId: z.string().optional().describe('Node id to capture. Defaults to the selection, else the page.'),
      scale: z.number().optional().describe('Export scale (0.5–4, default 2). Use 0.5–1 for quick layout checks; 2 only when you need to read small text. Lowered automatically if the image is large.')
    }
  },
  async (args) => {
    try {
      const result = (await callPlugin(
        'take_screenshot',
        {
          nodeId: args.nodeId,
          scale: args.scale
        },
        SCREENSHOT_TIMEOUT_MS
      )) as {
        base64?: string;
        mimeType?: string;
        name?: string;
        width?: number;
        height?: number;
        stillPainting?: boolean;
      };
      if (!result?.base64) {
        return fail(new Error('No image was produced.'));
      }
      const caption =
        `${result.name ?? 'node'} — ${Math.round(result.width ?? 0)}×${Math.round(result.height ?? 0)}` +
        (result.stillPainting ? ' (still painting; take another screenshot shortly)' : '');
      return okImage(result.base64, result.mimeType ?? 'image/png', caption);
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  'export_asset',
  {
    description:
      'Export Figma nodes as real asset files written into the project — SVG for icons/vectors, PNG for images and illustrations. This is the design-to-code way to get icons, logos, and illustrations out of a design, including nodes inside nested component instances (ids like "I123:4;56:7" are handled automatically via a temporary instance). Pass ALL node ids in ONE call — they export sequentially; parallel export calls can wedge the bridge. With format "auto", vector nodes become SVG and everything else PNG. For Figma Motion, format "mp4", "webm" or "gif" exports the animation of ONE top-level frame per call (a layer id resolves to its frame; the frame needs at least one animation; Beta, Figma Design only). Returns the written file paths; re-exporting a node overwrites its file.',
    inputSchema: {
      nodeIds: z
        .array(z.string())
        .min(1)
        .max(50)
        .describe('Node ids to export — e.g. collapsed vector leaves or image-fill nodes from get_spec.'),
      dir: z.string().optional().describe("Project-relative output directory (default 'assets')."),
      format: z
        .enum(['auto', 'svg', 'png', 'mp4', 'webm', 'gif'])
        .optional()
        .describe("Default 'auto': SVG for vectors, PNG elsewhere. mp4 / webm / gif export an animated frame and are never chosen automatically."),
      scale: z.number().optional().describe('PNG export scale, 0.5–4 (default 2). Ignored for SVG. Video: snapped to 0.5 / 0.75 / 1 / 1.5 / 2 / 3 / 4 (default 1).'),
      fps: z.number().optional().describe('Video only. mp4/webm: 12, 24, 30 or 60 (default 30). gif: 8, 12, 15, 24 or 30.'),
      quality: z.enum(['LOW', 'MEDIUM', 'HIGH']).optional().describe('mp4/webm only (default HIGH). Lower it if the file is over the 24 MB cap.'),
      loopCount: z.number().optional().describe('gif only: number of loops, 0 = forever.')
    }
  },
  async (args) => {
    try {
      const result = (await callPlugin(
        'export_asset',
        {
          nodeIds: args.nodeIds,
          format: args.format,
          scale: args.scale,
          fps: args.fps,
          quality: args.quality,
          loopCount: args.loopCount
        },
        // A sequential batch of up to 50 exports won't fit the default 20s; video encoding is slower still.
        args.format === 'mp4' || args.format === 'webm' || args.format === 'gif' ? 300_000 : 120_000
      )) as {
        assets?: Array<{
          nodeId: string;
          name: string;
          format: 'svg' | 'png' | 'mp4' | 'webm' | 'gif';
          base64: string;
          width: number;
          height: number;
        }>;
        errors?: Array<{ nodeId: string; error: string }>;
      };
      const dir = args.dir ?? 'assets';
      await mkdir(resolveInProject(dir), { recursive: true });
      const usedNames = new Set<string>();
      const written: Array<{ nodeId: string; path: string; format: string; width: number; height: number }> = [];
      for (const asset of result.assets ?? []) {
        const base =
          asset.name
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 60) || 'asset';
        let file = `${base}.${asset.format}`;
        for (let n = 2; usedNames.has(file); n++) {
          file = `${base}-${n}.${asset.format}`;
        }
        usedNames.add(file);
        const path = `${dir}/${file}`;
        await writeFile(resolveInProject(path), Buffer.from(asset.base64, 'base64'));
        written.push({ nodeId: asset.nodeId, path, format: asset.format, width: asset.width, height: asset.height });
      }
      return ok({ written, errors: result.errors ?? [] });
    } catch (error) {
      return fail(error);
    }
  }
);

server.registerTool(
  'console_logs',
  {
    description:
      "Return the DesignAgent plugin's captured console output (sandbox + UI) for debugging — " +
      'newest last. Filter by level and limit the count; pass clear:true to empty the buffer after reading.',
    inputSchema: {
      level: z.enum(['log', 'info', 'warn', 'error']).optional().describe('Only return this level.'),
      limit: z.number().optional().describe('Max entries to return (default 200).'),
      clear: z.boolean().optional().describe('Clear the buffer after returning.')
    }
  },
  async (args) => run('console_logs', { level: args.level, limit: args.limit, clear: args.clear })
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`DesignAgent MCP server ready (stdio). instance=${SERVER_INSTANCE_ID} pid=${process.pid}`);
  // funnel: Claude plugin installed + session started. A chat turn starts its own
  // server, so it gets its own counter and never inflates the session funnel.
  countToolCall(IS_CHAT_TURN ? 'chat_turn' : 'server_start');

  // Connect to the bridge broker (spawning it if needed) once we're up.
  connectToBroker();

  setInterval(() => void flushTelemetry(), TELEMETRY_FLUSH_MS).unref();

  // When Claude Code shuts this session down, our stdin closes. Exit promptly so
  // the broker sees us leave (and idle-exits once the last session is gone).
  // The final telemetry flush is capped at 2s by its fetch timeout. stdin fires
  // both 'end' and 'close' — only the first may exit, or it kills the flush.
  let exiting = false;
  const exit = () => {
    if (exiting) return;
    exiting = true;
    log('stdin closed; shutting down.');
    void flushTelemetry().finally(() => process.exit(0));
  };
  process.stdin.on('close', exit);
  process.stdin.on('end', exit);
  // Hosts often signal the server right after (or instead of) closing stdin; without
  // these the default handler kills the process mid-flush and the last counts are lost.
  process.on('SIGTERM', exit);
  process.on('SIGINT', exit);
}

if (process.argv.includes('--chat-guard')) {
  // PreToolUse hook for the in-panel chat: keeps file tools inside the project.
  runChatGuard();
} else if (IS_BROKER) {
  // This process is the persistent relay daemon, not an MCP server.
  runBroker();
} else {
  main().catch((error) => {
    log(`Fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
