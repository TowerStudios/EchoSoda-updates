/**
 * 音频流链路：本地文件直读（Range 自实现）→ 上游流打开 → 旁路写缓存 → 曲目级代理。
 * 从 server.ts 原样搬出，行为不变；db 句柄由调用方注入。
 */
import { createReadStream, existsSync, statSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import { HttpError, corsHeadersFor, type Ctx } from './http.ts';
import { beginCapture, cachedBlob, invalidateBlob } from './audio-cache.ts';
import { RESOLVER_VERSION } from './repo.ts';
import { localPathOf } from './localfiles.ts';
import { proxyRequest } from './net.ts';
import { beginPlayJob } from './playjob.ts';
import { MEDIA_HOST_OK, MEDIA_REFERER, MEDIA_UA, LOCAL_MIME, playEpochOf } from './srv-helpers.ts';
import { ensureStream, rethrowPlaybackAbort } from './srv-audio-resolve.ts';

/** 从磁盘吐一个音频文件。Range 必须自己实现：<audio> 拖动进度、Safari 起播都依赖 206 + Content-Range。 */
export function streamLocalFile(ctx: Ctx, file: string): unknown {
  if (!existsSync(file)) throw new HttpError(404, `文件已经不在了：${file}`);
  const st = statSync(file);
  if (!st.isFile()) throw new HttpError(400, '不是一个文件');
  const total = st.size;
  const type = LOCAL_MIME[extname(file).toLowerCase()] || 'application/octet-stream';
  const { res } = ctx;
  const range = typeof ctx.req.headers.range === 'string' ? ctx.req.headers.range : '';
  const head = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    ...corsHeadersFor(ctx.req),
    'access-control-expose-headers': 'content-range,accept-ranges,content-length',
  };

  const pipeFile = (opts?: { start: number; end: number }): void => {
    const rs = opts ? createReadStream(file, opts) : createReadStream(file);
    rs.once('error', () => {
      try {
        rs.destroy();
      } catch {
        /* ignore */
      }
      if (!res.writableEnded) res.end();
    });
    res.once('close', () => {
      if (!rs.destroyed) rs.destroy();
    });
    rs.pipe(res);
  };

  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : total - 1;
    if (!m[1] && m[2]) {
      // bytes=-500 → 最后 500 字节
      start = Math.max(0, total - Number(m[2]));
      end = total - 1;
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { ...head, 'content-range': `bytes */${total}` });
      res.end();
      return { __handled: true };
    }
    end = Math.min(end, total - 1);
    res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${total}`, 'content-length': String(end - start + 1) });
    pipeFile({ start, end });
    return { __handled: true };
  }

  res.writeHead(200, { ...head, 'content-length': String(total) });
  pipeFile();
  return { __handled: true };
}

interface Upstream {
  status: number;
  headers: Record<string, string>;
  body: NodeJS.ReadableStream;
  close: () => void;
}

function headersToObject(h: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  h.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
}

/**
 * 打开上游音频流。**这是物理隔离的落点**：
 *   ytmusic → proxyClient（内置 mihomo / 系统代理）
 *   其它（B 站 / 网易云 / 酷我 / 咪咕）→ directClient，绝不走代理
 */
async function openUpstream(url: string, source: string, range: string, playSignal?: AbortSignal): Promise<Upstream> {
  const headers: Record<string, string> = {
    'user-agent': MEDIA_UA,
    referer: MEDIA_REFERER[source] || MEDIA_REFERER.bili,
    range: range || 'bytes=0-',
  };
  if (source === 'ytmusic') {
    const r = await proxyRequest(url, { headers, timeoutMs: 25_000, signal: playSignal });
    return { status: r.status, headers: r.headers, body: r.body, close: r.close };
  }
  const controller = new AbortController();
  // 连接/响应头超时（20s）：一旦响应头返回必须立即清掉，否则会在第 20 秒强杀正在播放的长音频流！
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, { headers, signal: playSignal ? AbortSignal.any([controller.signal, playSignal]) : controller.signal });
    clearTimeout(timer);
    if (!res.body) throw new HttpError(502, `上游音频没有响应体（${res.status}）`);
    const stream = Readable.fromWeb(res.body as never);
    /**
     * 关键：必须自己挂一个 error 监听。
     * 浏览器断流、我们主动 close()（abort）都会让这个 Readable 抛 'error'；
     * Readable 上没有监听者时 Node 会当成 unhandled 'error' 事件直接把进程带崩
     * （曾经就是这样：切歌/关页面时数据服务整个退出）。真正的错误处理在 pipeBody 里。
     */
    stream.on('error', () => undefined);
    return {
      status: res.status,
      headers: headersToObject(res.headers),
      body: stream,
      close: () => {
        clearTimeout(timer);
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
        try {
          stream.destroy();
        } catch {
          /* ignore */
        }
      },
    };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

/** 把上游流写给浏览器，同时（可选）旁路写一份到 5GB 缓存池 */
function pipeBody(body: NodeJS.ReadableStream, res: ServerResponse, writer: ReturnType<typeof beginCapture>, close: () => void): Promise<void> {
  return new Promise<void>((resolve) => {
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (writer) {
        if (ok) writer.finish();
        else writer.abort();
      }
      close();
      resolve();
    };
    body.on('data', (chunk: Buffer) => {
      try {
        writer?.push(Buffer.from(chunk));
      } catch {
        /* 写缓存失败不能影响播放 */
      }
    });
    body.once('end', () => done(true));
    body.once('error', () => done(false));
    // 只有真正收到 'end' 才算完整流；未经过 'end' 直接触发 'close'（断网/强杀/重置）绝不能写入 5GB 缓存池
    body.once('close', () => done(false));
    res.once('close', () => {
      if (!res.writableFinished) done(false);
    });
    body.pipe(res as never);
  });
}

/** 把上游音频流原样转给浏览器（Range 必须透传，否则 <audio> 无法 seek） */
export async function proxyStream(
  ctx: Ctx,
  url: string,
  quality: string,
  source = 'bili',
  captureTi?: number,
  playSignal?: AbortSignal,
  captureDb?: import('./db.ts').Db
): Promise<unknown> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(502, '音源地址不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(502, `不允许的音源协议：${parsed.protocol}`);
  }
  const hostOk = MEDIA_HOST_OK[source] || MEDIA_HOST_OK.bili;
  if (!hostOk.test(parsed.hostname)) throw new HttpError(502, `音源域名不在白名单：${parsed.hostname}`);

  const clientRange = typeof ctx.req.headers.range === 'string' ? ctx.req.headers.range : '';
  // B 站 CDN 不带 Range 的整段 GET 会被判 567；其它平台对 Range 不敏感，统一带上最稳
  const up = await openUpstream(url, source, clientRange || 'bytes=0-', playSignal);
  if (up.status >= 400) {
    up.close();
    throw new HttpError(502, `上游音频 ${up.status}`);
  }

  const upstreamType = up.headers['content-type'] || '';
  // B 站 CDN 常把 fMP4 音频标成 application/octet-stream，浏览器见到这个类型会拒播，按真实容器纠正
  const audioType = /^(audio\/|video\/mp4)/i.test(upstreamType) ? upstreamType : 'audio/mp4';
  const headers: Record<string, string> = {
    'content-type': audioType,
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=3600',
    'x-echosoda-quality': encodeURIComponent(quality || ''),
    'x-echosoda-source': source,
    ...corsHeadersFor(ctx.req),
  };
  if (up.headers['content-length']) headers['content-length'] = up.headers['content-length'];
  if (up.headers['content-range']) headers['content-range'] = up.headers['content-range'];

  // 只有「整段都给出来了」才值得落盘（Range 拖拽的碎片不进缓存池）
  const cr = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(up.headers['content-range'] || '');
  const total = cr ? Number(cr[3]) : Number(up.headers['content-length'] || 0);
  const fullBody = up.status === 200 || (!!cr && Number(cr[1]) === 0 && Number(cr[2]) + 1 === total);
  const writer = captureTi !== undefined && fullBody && captureDb ? beginCapture(captureDb, { ti: captureTi, source, quality, mime: audioType, url, expectedBytes: total || undefined }) : null;
  const { res } = ctx;
  res.writeHead(up.status === 206 ? 206 : 200, headers);
  await pipeBody(up.body, res, writer, up.close);
  return { __handled: true };
}

/** 曲目级音源代理：本地（显式/索引命中）→ 5GB 池 → 锁定直链 → 方案 B，全部支持 Range */
export async function proxyAudio(ctx: Ctx, ti: number, refresh = false, db?: import('./db.ts').Db): Promise<unknown> {
  const handle = db!;
  // 本地导入的曲目直接读磁盘，不去并发搜索解析
  const local = localPathOf(handle, ti);
  if (local) return streamLocalFile(ctx, local);
  // 先看 5GB 缓存池：命中就是 0 流量、0ms（refresh=1 时强制失效重拉）
  const blob = cachedBlob(handle, ti);
  if (blob) {
    if (!refresh && blob.resolverVersion >= RESOLVER_VERSION) return streamLocalFile(ctx, blob.file);
    invalidateBlob(handle, ti);
  }

  const job = beginPlayJob(playEpochOf(ctx), ti);
  // 仅当客户端在解析阶段就断开时中止单次请求（不要直接杀掉整个共享同 epoch 任务导致并发 Range 探测失败）
  const reqAc = new AbortController();
  const onJobAbort = (): void => {
    try {
      reqAc.abort(job.ac.signal.reason || 'TRACK_SWITCHED');
    } catch {
      /* ignore */
    }
  };
  if (job.ac.signal.aborted) onJobAbort();
  else job.ac.signal.addEventListener('abort', onJobAbort, { once: true });
  ctx.req.once('close', () => {
    if (!ctx.res.writableFinished) {
      try {
        reqAc.abort('CLIENT_CLOSED');
      } catch {
        /* ignore */
      }
    }
  });
  let s: Awaited<ReturnType<typeof ensureStream>>;
  try {
    s = await ensureStream(handle, ti, refresh, { signal: reqAc.signal });
  } catch (err) {
    job.ac.signal.removeEventListener('abort', onJobAbort);
    rethrowPlaybackAbort(err);
  }
  if ((s.via === 'local-file' || s.via === 'local-index') && s.localPath) {
    job.ac.signal.removeEventListener('abort', onJobAbort);
    return streamLocalFile(ctx, s.localPath);
  }
  if (s.via === 'audio-cache') {
    const again = cachedBlob(handle, ti);
    if (again) {
      job.ac.signal.removeEventListener('abort', onJobAbort);
      return streamLocalFile(ctx, again.file);
    }
  }
  try {
    return await proxyStream(ctx, s.url, s.quality, s.source, ti, reqAc.signal, handle);
  } finally {
    job.ac.signal.removeEventListener('abort', onJobAbort);
  }
}
