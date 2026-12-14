/**
 * 两个严格隔离的 HTTP 客户端（规格书 5.2「双 HTTP 客户端物理隔离」）。
 *
 *   directClient —— 国内直连专用：走 Node 内置 fetch，显式不带任何代理。
 *                   网易云 / B 站 / 酷我 / 咪咕 / 国内歌词接口 / 歌单导入 全部只准用它。
 *   proxyClient  —— 海外兜底专用：自己实现 HTTP CONNECT 隧道（零依赖），
 *                   绑定内置 mihomo 的回环端口（或用户显式开启的系统代理兜底）。
 *                   只有 YouTube Music 和「直连超时后的 LRCLIB」可以用它。
 *
 * 为什么不用 undici 的 ProxyAgent：本项目零运行时依赖，`ProxyAgent` 不在 node 核心导出里。
 * 这里用 node:http 的 CONNECT + node:tls 手工建隧道，够用且可离线自测。
 */
import { request as httpRequest } from 'node:http';
import { isIP, connect as netConnect, type Socket } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { connect as tlsConnect } from 'node:tls';
import { PassThrough, Transform } from 'node:stream';

/* ------------------------------ 环境隔离 ------------------------------ */

/**
 * Node 24 的全局 fetch 只有在开启 --use-env-proxy / NODE_USE_ENV_PROXY 时才会读
 * HTTP_PROXY 这类环境变量。国内直连必须「物理上」不经过代理，所以启动时把这条开关按掉，
 * 并把代理相关环境变量记下来（给 proxyClient 兜底用），再从 directClient 的视野里删掉。
 */
const ENV_PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
const envProxy: { url: string } = { url: '' };

function isolateEnvProxy(): void {
  for (const k of ENV_PROXY_KEYS) {
    const v = process.env[k];
    if (v && !envProxy.url) envProxy.url = v;
    if (v) delete process.env[k];
  }
  delete process.env.NODE_USE_ENV_PROXY;
  delete process.env.npm_config_https_proxy;
  delete process.env.npm_config_http_proxy;
}
isolateEnvProxy();

/** 环境里发现的代理（仅当用户显式开启「系统代理兜底」时才会被使用） */
export function envProxyUrl(): string {
  return envProxy.url;
}

/* ------------------------------ 代理端点 ------------------------------ */

export interface ProxyEndpoint {
  host: string;
  port: number;
  /** mihomo = 内置内核；system = 本机系统代理兜底 */
  kind: 'mihomo' | 'system';
}

let endpoint: ProxyEndpoint | null = null;

export function setProxyEndpoint(ep: ProxyEndpoint | null): void {
  endpoint = ep;
}

export function getProxyEndpoint(): ProxyEndpoint | null {
  return endpoint;
}

export function proxyEndpointLabel(ep: ProxyEndpoint | null = endpoint): string {
  return ep ? `${ep.host}:${ep.port}` : '';
}

/* ------------------------------ directClient ------------------------------ */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export interface ClientInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  redirect?: 'follow' | 'manual';
  /** 最大响应体字节数（仅 proxyBuffer 生效，默认 32MB） */
  maxBytes?: number;
  /** 会话级取消（识曲：用户取消 / 关浮层 / 切歌时立刻中止在途请求） */
  signal?: AbortSignal;
}

/* ------------------------------ SSRF 校验 ------------------------------ */

/** 判断 IP（v4 / v6 / v4-mapped）是否属于回环、内网、链路本地或保留地址 */
export function isPrivateOrLoopbackIp(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!clean) return true;
  if (clean === '::1' || clean === '::' || clean === '0.0.0.0') return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1)
  if (clean.startsWith('::ffff:')) return isPrivateOrLoopbackIp(clean.slice(7));
  // IPv6 private / link-local / multicast
  if (clean.includes(':')) {
    return /^(fe[89ab]|fc|fd|ff|::1$|::$)/i.test(clean);
  }
  const parts = clean.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // multicast & reserved
  return false;
}

/** 校验外部 URL：只放行 http(s)，拒绝回环/内网主机名与私网解析结果 */
export async function assertSafeExternalUrl(
  rawUrl: string,
  opts: { allowHosts?: RegExp; allowHttp?: boolean; allowLoopback?: boolean } = {}
): Promise<URL> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new Error('URL 格式不合法');
  }
  const okProto = opts.allowHttp === false ? u.protocol === 'https:' : u.protocol === 'https:' || u.protocol === 'http:';
  if (!okProto) throw new Error(`不允许的协议：${u.protocol}`);
  if (u.username || u.password) throw new Error('不允许带凭据的 URL');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) throw new Error('URL 缺少主机名');
  if (opts.allowHosts && !opts.allowHosts.test(host)) {
    throw new Error(`域名不在白名单：${host}`);
  }
  if (!opts.allowLoopback) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
      throw new Error(`禁止访问本机/内网域名：${host}`);
    }
    if (isIP(host)) {
      if (isPrivateOrLoopbackIp(host)) throw new Error(`禁止访问内网地址：${host}`);
      return u;
    }
    try {
      const addrs = await dnsLookup(host, { all: true });
      if (!addrs.length || addrs.some((a) => isPrivateOrLoopbackIp(a.address))) {
        throw new Error(`目标域名解析到内网地址：${host}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('目标域名解析到内网地址')) throw err;
      /* DNS 暂时失败由下游 fetch 给出更明确的网络超时/不可达错 */
    }
  }
  return u;
}

/** 国内直连：永远不带代理。默认 UA 是桌面 Chrome，各平台的接口都吃这一套。 */
export async function directFetch(url: string, init: ClientInit = {}): Promise<Response> {
  const headers = { 'user-agent': UA, ...(init.headers || {}) };
  return fetch(url, {
    method: init.method || 'GET',
    headers,
    body: init.body as never,
    redirect: init.redirect || 'follow',
    signal: init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(init.timeoutMs ?? 10_000)])
      : AbortSignal.timeout(init.timeoutMs ?? 10_000),
  });
}

/** 直连取 JSON（非 2xx 直接抛） */
export async function directJson<T = any>(url: string, init: ClientInit = {}): Promise<T> {
  const res = await directFetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

/* ------------------------------ proxyClient ------------------------------ */

export interface TunnelResponse {
  status: number;
  headers: Record<string, string>;
  /** 解掉 chunked 之后的响应体；调用方负责消费或 destroy */
  body: NodeJS.ReadableStream;
  /** 关掉整条隧道（含底层 socket） */
  close: () => void;
}

/** 分块传输解码（CONNECT 隧道里拿到的 1.1 响应可能是 chunked） */
class Dechunk extends Transform {
  private buf: Buffer = Buffer.alloc(0);
  private need = -1;
  private done = false;

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      if (this.done) {
        this.buf = Buffer.alloc(0);
        break;
      }
      if (this.need >= 0) {
        if (this.buf.length < this.need + 2) break;
        this.push(this.buf.subarray(0, this.need));
        this.buf = this.buf.subarray(this.need + 2);
        this.need = -1;
        continue;
      }
      const nl = this.buf.indexOf('\r\n');
      if (nl < 0) break;
      const line = this.buf.subarray(0, nl).toString('latin1').split(';')[0].trim();
      this.buf = this.buf.subarray(nl + 2);
      if (!/^[0-9a-fA-F]+$/.test(line)) {
        this.done = true;
        this.push(null);
        break;
      }
      const size = parseInt(line, 16);
      if (!Number.isFinite(size) || size < 0) {
        this.done = true;
        this.push(null);
        break;
      }
      if (size === 0) {
        this.done = true;
        this.push(null);
        break;
      }
      this.need = size;
    }
    cb();
  }
}

/** 在本地代理上开一条到目标主机的 CONNECT 隧道 */
function connectTunnel(ep: ProxyEndpoint, host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<Socket> {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  return new Promise<Socket>((resolve, reject) => {
    const req = httpRequest({
      host: ep.host,
      port: ep.port,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}`, 'proxy-connection': 'keep-alive' },
      setHost: false,
    });
    const onAbort = (): void => {
      req.destroy(new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`代理隧道超时（${ep.host}:${ep.port}）`)));
    req.once('connect', (res, socket) => {
      cleanup();
      if (signal?.aborted) {
        socket.destroy();
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理隧道被拒绝（${res.statusCode}）`));
        return;
      }
      socket.setTimeout(0);
      resolve(socket);
    });
    req.once('error', (err) => {
      cleanup();
      reject(err);
    });
    req.end();
  });
}

/**
 * 经代理发一次请求。
 * 返回的 body 是**原始响应体**（chunked 已解码），可以边读边写；
 * 不需要了必须调 close()，否则隧道 socket 会挂着。
 */
export async function proxyRequest(url: string, init: ClientInit = {}): Promise<TunnelResponse> {
  if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const ep = endpoint;
  if (!ep) throw new Error('内置代理未就绪');
  const target = new URL(url);
  const https = target.protocol === 'https:';
  const port = Number(target.port || (https ? 443 : 80));
  const timeoutMs = init.timeoutMs ?? 20_000;

  const raw = await connectTunnel(ep, target.hostname, port, timeoutMs, init.signal);
  let sock: Socket = raw;
  if (https) {
    sock = tlsConnect({ socket: raw, servername: target.hostname });
    try {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          sock.destroy();
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const cleanup = (): void => {
          init.signal?.removeEventListener('abort', onAbort);
          sock.off('secureConnect', onSecure);
          sock.off('error', onErr);
          sock.off('close', onClose);
        };
        const onSecure = (): void => {
          cleanup();
          resolve();
        };
        const onErr = (err: Error): void => {
          cleanup();
          reject(err);
        };
        const onClose = (): void => {
          cleanup();
          reject(new Error('TLS 握手期间连接关闭'));
        };
        init.signal?.addEventListener('abort', onAbort, { once: true });
        sock.once('secureConnect', onSecure);
        sock.once('error', onErr);
        sock.once('close', onClose);
        sock.setTimeout(timeoutMs, () => {
          cleanup();
          sock.destroy();
          reject(new Error('TLS 握手超时'));
        });
      });
    } catch (err) {
      sock.destroy();
      throw err;
    }
  }

  const headers: Record<string, string> = {
    host: target.host,
    'user-agent': UA,
    accept: '*/*',
    connection: 'close',
    ...(init.headers || {}),
  };
  if (init.body !== undefined) headers['content-length'] = String(Buffer.byteLength(init.body as never));
  const head =
    `${(init.method || 'GET').toUpperCase()} ${target.pathname}${target.search} HTTP/1.1\r\n` +
    Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\r\n') +
    '\r\n\r\n';
  sock.write(head);
  if (init.body !== undefined) sock.write(init.body as never);

  // 读响应头（处理 abort / EOF / 超时 / 头过长，所有失败路径立即 destroy socket 防泄漏）
  let bodyRest = Buffer.alloc(0);
  let headBuf: Buffer;
  try {
    headBuf = await new Promise<Buffer>((resolve, reject) => {
      let acc = Buffer.alloc(0);
      const onData = (chunk: Buffer): void => {
        acc = Buffer.concat([acc, chunk]);
        const at = acc.indexOf('\r\n\r\n');
        if (at < 0) {
          if (acc.length > 64 * 1024) {
            fail(new Error('响应头过长'));
          }
          return;
        }
        cleanup();
        bodyRest = Buffer.from(acc.subarray(at + 4));
        resolve(acc.subarray(0, at));
      };
      const fail = (err: Error): void => {
        cleanup();
        sock.destroy();
        reject(err);
      };
      const onEnd = (): void => fail(new Error('读取响应头时连接提前关闭'));
      const onAbort = (): void => fail(new DOMException('Aborted', 'AbortError'));
      const cleanup = (): void => {
        sock.off('data', onData);
        sock.off('error', fail);
        sock.off('end', onEnd);
        sock.off('close', onEnd);
        init.signal?.removeEventListener('abort', onAbort);
      };
      if (init.signal?.aborted) {
        onAbort();
        return;
      }
      init.signal?.addEventListener('abort', onAbort, { once: true });
      sock.on('data', onData);
      sock.once('error', fail);
      sock.once('end', onEnd);
      sock.once('close', onEnd);
      sock.setTimeout(timeoutMs, () => fail(new Error('等待响应超时')));
    });
  } catch (err) {
    sock.destroy();
    throw err;
  }

  const lines = headBuf.toString('latin1').split('\r\n');
  const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(lines[0] || '') || [])[1] || 0);
  const hdr: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) hdr[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }

  sock.setTimeout(0);
  const close = (): void => {
    init.signal?.removeEventListener('abort', onStreamAbort);
    try {
      sock.destroy();
    } catch {
      /* 已关闭 */
    }
  };
  const onStreamAbort = (): void => close();
  if (init.signal) {
    if (init.signal.aborted) {
      close();
      throw new DOMException('Aborted', 'AbortError');
    }
    init.signal.addEventListener('abort', onStreamAbort, { once: true });
    sock.once('close', () => init.signal?.removeEventListener('abort', onStreamAbort));
  }
  /**
   * 响应头读完后，可能已经有**一部分原始响应体**跟着到了（同一个 TCP/TLS 报文里）。
   * 必须在 Dechunk 之前拼回流首：若为 chunked 编码，bodyRest 里带的是分块长度头（如 `1f4\r\n`），
   * 先拼回再进 Dechunk 才能正确解包（放在 Dechunk 之后会导致 chunked JSON 彻底损坏）。
   */
  const withPrefix = (src: NodeJS.ReadableStream): NodeJS.ReadableStream => {
    if (!bodyRest.length) return src;
    const out = new PassThrough();
    out.write(bodyRest);
    src.pipe(out);
    return out;
  };
  const rawBody = withPrefix(sock);
  const body: NodeJS.ReadableStream = /chunked/i.test(hdr['transfer-encoding'] || '') ? rawBody.pipe(new Dechunk()) : rawBody;
  sock.on('error', () => close());
  return { status, headers: hdr, body, close };
}

/** 经代理取整个响应体（小对象用；支持 30x 重定向与上限保护；音频大文件请用 proxyRequest 流式读） */
export async function proxyBuffer(url: string, init: ClientInit = {}): Promise<{ status: number; headers: Record<string, string>; buf: Buffer }> {
  if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const maxBytes = init.maxBytes ?? 32 * 1024 * 1024;
  let currentUrl = url;
  let currentInit = init;
  for (let hop = 0; hop <= 5; hop++) {
    const r = await proxyRequest(currentUrl, currentInit);
    const loc = r.headers.location;
    if (init.redirect !== 'manual' && loc && [301, 302, 303, 307, 308].includes(r.status) && hop < 5) {
      r.close();
      currentUrl = new URL(loc, currentUrl).toString();
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && (currentInit.method || 'GET').toUpperCase() === 'POST')) {
        currentInit = { ...currentInit, method: 'GET', body: undefined };
      }
      continue;
    }
    const onAbort = (): void => {
      try {
        r.close();
      } catch {
        /* 已经关了 */
      }
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of r.body as AsyncIterable<Buffer>) {
        if (init.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const b = Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) throw new Error(`代理响应超出上限（>${Math.round(maxBytes / 1048576)}MB）`);
        chunks.push(b);
      }
      return { status: r.status, headers: r.headers, buf: Buffer.concat(chunks) };
    } finally {
      init.signal?.removeEventListener('abort', onAbort);
      r.close();
    }
  }
  throw new Error('代理重定向次数过多');
}

/** 经代理取 JSON */
export async function proxyJson<T = any>(url: string, init: ClientInit = {}): Promise<T> {
  const r = await proxyBuffer(url, init);
  if (r.status < 200 || r.status >= 300) throw new Error(`HTTP ${r.status}`);
  return JSON.parse(r.buf.toString('utf8')) as T;
}

/** 本机回环请求（探 mihomo 控制面板用；不走任何代理） */
export async function loopbackJson<T = any>(url: string, timeoutMs = 4000, headers?: Record<string, string>): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

/** 端口是否已经在监听（子进程起没起来） */
export function portOpen(host: string, port: number, timeoutMs = 1200): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const sock = netConnect({ host, port });
    const done = (ok: boolean): void => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/** 供自检用：临时把一个代理端点塞进来，跑完再恢复 */
export function withProxyEndpoint<T>(ep: ProxyEndpoint | null, fn: () => Promise<T>): Promise<T> {
  const prev = endpoint;
  endpoint = ep;
  return fn().finally(() => {
    endpoint = prev;
  });
}


