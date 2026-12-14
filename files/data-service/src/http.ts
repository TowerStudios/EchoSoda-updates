/**
 * 极简 HTTP 层：node:http + 手写路由，不引第三方框架（这个项目要保持零运行时依赖）。
 * 支持 /api/x/:id 形式的路径参数、JSON 请求体、CORS、统一错误。
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';

export class HttpError extends Error {
  status: number;
  /** 额外字段会合并进 JSON 响应体（例如 { needLogin: true } 让前端弹出登录提示） */
  data?: Record<string, unknown>;
  constructor(status: number, message: string, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  params: Record<string, string>;
  query: Record<string, string>;
  body: any;
  /**
   * 原始请求体（二进制上传用：识曲的 WAV 切片 / multipart）。
   * 读一次就缓存，handler 里直接拿 Buffer，不必再读流（流已经消费完了）。
   */
  rawBody?: Buffer;
  url: URL;
}

export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

export interface Route {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  handler: Handler;
}

interface Compiled extends Route {
  parts: string[];
}

function compile(routes: Route[]): Compiled[] {
  return routes.map((r) => ({ ...r, parts: r.path.split('/').filter(Boolean) }));
}

function match(route: Compiled, parts: string[]): Record<string, string> | null {
  if (route.parts.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const p = route.parts[i];
    if (p.startsWith(':')) {
      try {
        params[p.slice(1)] = decodeURIComponent(parts[i]);
      } catch {
        throw new HttpError(400, 'invalid percent-encoding in path');
      }
    } else if (p !== parts[i]) {
      return null;
    }
  }
  return params;
}

// CORS 收口：服务只对本机前端开放。允许的 Origin：
//  - 无 Origin（同源 fetch / curl / <audio> 直读）
//  - http(s)://localhost:5273 与 127.0.0.1:5273（web dev server）
//  - 与 Host 头同源（数据服务自己托管的页面）
// 其余 Origin（你浏览器里打开的任何第三方网页）：GET 不带 ACAO（读不到响应），
// 写请求直接 403（防 CSRF：删歌单 / 登出 / 改代理订阅 / 拉起子进程）。
const LOCAL_ORIGINS = new Set([
  'http://localhost:5273',
  'http://127.0.0.1:5273',
  'https://localhost:5273',
  'https://127.0.0.1:5273',
]);

/**
 * Host 白名单（防 DNS 重绑定）。
 *
 * 只比较 `Origin` 与 `Host` 是否相等是挡不住重绑定的：恶意站点把 `evil.example`
 * 的 A 记录改成 127.0.0.1 之后，浏览器发来的请求就是 `Host: evil.example:7311` +
 * `Origin: http://evil.example:7311` —— 两者「天然同源」，旧逻辑会放行并回 ACAO，
 * 于是页面上任何 `fetch('http://evil.example:7311/api/...')` 都能读能写（含一键清空用户数据）。
 *
 * 所以请求入口先看 Host：主机名必须是回环名（127.0.0.1 / localhost / ::1 / [::1]），
 * 带了端口就必须是本连接的实际本地端口；命中不了的一律 403（所有方法，含 GET/OPTIONS）。
 * 需要额外信任别的主机名（例如自己加的反代 / 局域网）时，用 ECHOSODA_TRUSTED_HOSTS
 * 逗号分隔列出来（可写 `host` 或 `host:port`）。
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function trustedHosts(): string[] {
  return (process.env.ECHOSODA_TRUSTED_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function parseHost(host: string): { hostname: string; port: string } | null {
  const trimmed = host.trim();
  if (!trimmed || /[\s@/?#]/.test(trimmed)) return null;
  try {
    const u = new URL(`http://${trimmed}`);
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    return { hostname: u.hostname.toLowerCase(), port: u.port };
  } catch {
    return null;
  }
}

export function hostAllowed(req: IncomingMessage): boolean {
  const raw = req.headers.host;
  // 浏览器一定带 Host；缺失只可能来自非浏览器的 HTTP/1.0 客户端，不构成重绑定面
  if (!raw) return true;
  const parsed = parseHost(raw);
  if (!parsed) return false;
  const port = parsed.port || '80';
  const localPort = String(req.socket.localPort ?? '');
  const trusted = trustedHosts();
  const trustedExact = trusted.includes(`${parsed.hostname}:${port}`);
  const trustedName = trusted.includes(parsed.hostname);
  if (!trustedName && !trustedExact) {
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
    // 端口必须是这条连接真实落到的端口（回环名 + 任意端口 = 绕开白名单）
    if (localPort && port !== localPort) return false;
  }
  return true;
}

/** 额外允许的 Origin（逗号分隔）。默认空 —— 只有自检/验收探针把 dev server 起在别的端口时才需要 */
function extraOrigins(): string[] {
  return (process.env.ECHOSODA_EXTRA_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function originAllowed(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (LOCAL_ORIGINS.has(origin)) return true;
  if (extraOrigins().includes(origin)) return true;
  const host = req.headers.host;
  if (host) {
    try {
      const o = new URL(origin);
      // 同源还要求 Host 本身已经通过白名单（裸留 Host 相等判断会被重绑定打成同源）
      if (o.host === host && hostAllowed(req)) return true;
    } catch { /* 非 URL 一律拒绝 */ }
  }
  return false;
}

export function corsHeadersFor(req: IncomingMessage): Record<string, string> {
  if (!originAllowed(req)) return {};
  return {
    'access-control-allow-origin': typeof req.headers.origin === 'string' ? req.headers.origin : '*',
    'access-control-allow-methods': 'GET,POST,PATCH,PUT,DELETE,OPTIONS',
    'access-control-allow-headers': 'content-type,range,x-play-epoch,if-none-match',
    'access-control-expose-headers': 'content-range,accept-ranges,content-length,etag,x-echosoda-quality,x-echosoda-source',
    'access-control-max-age': '86400',
  };
}

function acceptsGzip(req: IncomingMessage): boolean {
  const ae = String(req.headers['accept-encoding'] || '');
  return /\bgzip\b/i.test(ae);
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown): void {
  if (status === 204) {
    res.writeHead(204, { 'cache-control': 'no-store', ...corsHeadersFor(req) });
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const cors = corsHeadersFor(req);
  const isGetOk = req.method === 'GET' && status === 200;
  let etag = '';
  if (isGetOk && raw.length >= 2048) {
    etag = `W/"${raw.length.toString(16)}-${createHash('sha1').update(raw).digest('base64url').slice(0, 12)}"`;
    const inm = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : '';
    if (inm && inm === etag) {
      res.writeHead(304, { etag, 'cache-control': 'no-cache', ...cors });
      res.end();
      return;
    }
  }
  const useGzip = raw.length >= 1024 && acceptsGzip(req);
  const body = useGzip ? gzipSync(raw, { level: 6 }) : raw;
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': etag ? 'no-cache' : 'no-store',
    ...cors,
  };
  if (etag) headers.etag = etag;
  if (useGzip) {
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
  }
  res.writeHead(status, headers);
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<{ body: any; raw: Buffer }> {
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  const isBinary = ct.includes('multipart/form-data') || ct.includes('application/octet-stream') || ct.startsWith('audio/');
  const limit = isBinary ? 16 * 1024 * 1024 : 2 * 1024 * 1024; // 音频切片上限 16MB，普通 JSON 上限 2MB
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > limit) throw new HttpError(413, 'body too large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  const raw = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
  if (!raw.length) return { body: {}, raw };
  /**
   * 二进制 / 表单上传（识曲的音频切片）：`body` 留空对象，原始字节放 `raw`，
   * 由 handler 自己按 content-type 解析（octet-stream 直读，multipart 走 routes 里的小解析器）。
   */
  if (isBinary) {
    return { body: {}, raw };
  }
  const text = raw.toString('utf8');
  try {
    return { body: JSON.parse(text), raw };
  } catch {
    throw new HttpError(400, 'invalid json body');
  }
}

export interface RouterOptions {
  routes: Route[];
  /** 未命中 /api 时交给它（静态站点托管用），返回 true 表示已处理 */
  fallback?: (ctx: Ctx) => Promise<boolean> | boolean;
  onError?: (err: unknown, ctx: Ctx) => void;
}

export function createRouter(opts: RouterOptions) {
  const compiled = compile(opts.routes);

  return createServer(async (req, res) => {
    // Host 白名单在最前面（含 GET / OPTIONS）：DNS 重绑定时 Origin 与 Host 是「同源」的，
    // 只靠 CORS 收口拦不住，必须在入口把非回环 Host 的请求整条拒掉。
    if (!hostAllowed(req)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'host not allowed' }));
      return;
    }

    let url: URL;
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ error: 'invalid request url' }));
      return;
    }

    const query: Record<string, string> = {};
    url.searchParams.forEach((v, k) => {
      query[k] = v;
    });
    const ctx: Ctx = { req, res, params: {}, query, body: {}, url };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeadersFor(req));
      res.end();
      return;
    }

    // 写请求来源校验：不允许浏览器里任意第三方网页 POST/DELETE 本服务（CSRF 防线）。
    if (req.method !== 'GET' && req.method !== 'HEAD' && !originAllowed(req)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'origin not allowed' }));
      return;
    }

    const parts = url.pathname.split('/').filter(Boolean);
    try {
      let pathMatched = false;
      for (const route of compiled) {
        const params = match(route, parts);
        if (!params) continue;
        // 同一路径可能注册了多个方法：先记下「路径命中」，继续找方法匹配的那条
        if (route.method !== req.method) {
          pathMatched = true;
          continue;
        }
        ctx.params = params;
        const method = (req.method || 'GET').toUpperCase();
        if (method !== 'GET' && method !== 'DELETE' && method !== 'HEAD') {
          const read = await readBody(req);
          ctx.body = read.body;
          ctx.rawBody = read.raw;
        }
        const out = await route.handler(ctx);
        if (out === undefined) {
          sendJson(req, res, 204, null);
        } else if (out && typeof out === 'object' && '__handled' in (out as any)) {
          // 处理器自己写响应（流式音频代理等），这里不再插手
          return;
        } else if (out && typeof out === 'object' && '__raw' in (out as any)) {
          const raw = out as any;
          res.writeHead(raw.status ?? 200, { ...corsHeadersFor(req), ...(raw.headers || {}) });
          res.end(raw.__raw);
        } else {
          sendJson(req, res, 200, out);
        }
        return;
      }
      if (pathMatched) throw new HttpError(405, `method ${req.method} not allowed on ${url.pathname}`);
      if (opts.fallback && (await opts.fallback(ctx))) return;
      throw new HttpError(404, `no route for ${req.method} ${url.pathname}`);
    } catch (err) {
      if (opts.onError) opts.onError(err, ctx);
      const status = err instanceof HttpError ? err.status : 500;
      const message = err instanceof Error ? err.message : String(err);
      // 只有真正的意外错误才打栈；HttpError 是预期的业务错误（404/400/501）
      if (!(err instanceof HttpError)) console.error('[data-service]', err);
      if (!res.headersSent) sendJson(req, res, status, { error: message, ...(err instanceof HttpError ? (err.data || {}) : {}) });
      else res.end();
    }
  });
}

/** 直接返回字节流（封面反代用） */
export function rawResponse(buf: Buffer, headers: Record<string, string>) {
  return { __raw: buf, headers };
}
