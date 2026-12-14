/**
 * 封面/图片反代 + 磁盘缓存（.cache/img），从 server.ts 原样搬出。
 * 上游图床卡住要限时，磁盘缓存按最旧先删瘦身。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir, stat, unlink } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { HttpError } from './http.ts';
import { PKG_ROOT } from './db.ts';
import { assertSafeExternalUrl, directFetch } from './net.ts';

export const CACHE_DIR = join(PKG_ROOT, '.cache', 'img');

export const MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
};

/** 严禁把 text/html 或 image/svg+xml 透传到同源（防止同源 XSS 击穿 CSRF 防线） */
export const SAFE_IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);

/** 常见音乐/视频封面图床域名白名单（允许通过 ECHOSODA_EXTRA_IMG_HOSTS 逗号扩展） */
const DEFAULT_IMG_HOST_OK =
  /(^|\.)(hdslb\.com|biliimg\.com|music\.126\.net|126\.net|163\.com|gtimg\.cn|qq\.com|qpic\.cn|kuwo\.cn|kwcdn\.com|migu\.cn|miguvideo\.cn|ytimg\.com|ggpht\.com|googleusercontent\.com|mzstatic\.com|scdn\.co|douyinpic\.com|byteimg\.com|pstatp\.com)$/i;

const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB 硬上限，防 OOM
const inflightImages = new Map<string, Promise<{ buf: Buffer; mime: string }>>();
let writesSincePrune = 0;
let pruneRunning = false;

export function isAllowedImageHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (DEFAULT_IMG_HOST_OK.test(h)) return true;
  const extras = (process.env.ECHOSODA_EXTRA_IMG_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return extras.some((e) => h === e || h.endsWith(`.${e}`));
}

export function sanitizeImageMime(rawContentType: string | null, url: string): string {
  const clean = (rawContentType || '').split(';')[0].trim().toLowerCase();
  if (SAFE_IMAGE_MIME.has(clean)) return clean;
  if (clean === 'image/jpg') return 'image/jpeg';
  // 若上游标了 application/octet-stream 等二进制，按后缀兜底，但绝不放行 text/html 或 svg
  if (!clean || clean === 'application/octet-stream' || clean === 'binary/octet-stream') {
    const ext = extname(url.split('?')[0]).toLowerCase();
    return MIME[ext] || 'image/jpeg';
  }
  throw new HttpError(415, `不支持的图片 MIME 类型：${clean}`);
}

export async function readBodyLimited(res: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
    throw new HttpError(413, `上游图片超过 ${Math.round(maxBytes / 1048576)}MB 上限`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new HttpError(413, `上游图片超过 ${Math.round(maxBytes / 1048576)}MB 上限`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/** 带 SSRF 校验的手动重定向下载：每一跳都重新验证协议/域名/非私网 IP */
export async function fetchSafeImage(
  rawUrl: string,
  opts: { referer?: string; timeoutMs?: number; maxBytes?: number } = {}
): Promise<{ buf: Buffer; mime: string }> {
  let current = rawUrl;
  const maxBytes = opts.maxBytes ?? MAX_IMAGE_BYTES;
  for (let hop = 0; hop <= 3; hop++) {
    let parsed: URL;
    try {
      parsed = await assertSafeExternalUrl(current);
    } catch (err) {
      throw new HttpError(403, err instanceof Error ? err.message : '图片地址被拒绝');
    }
    if (!isAllowedImageHost(parsed.hostname)) {
      throw new HttpError(403, `图片域名不在白名单：${parsed.hostname}`);
    }
    const referer =
      opts.referer ||
      (/hdslb\.com|biliimg\.com/i.test(parsed.hostname)
        ? 'https://www.bilibili.com/'
        : /126\.net|163\.com/i.test(parsed.hostname)
          ? 'https://music.163.com/'
          : /gtimg\.cn|qq\.com|qpic\.cn/i.test(parsed.hostname)
            ? 'https://y.qq.com/'
            : '');
    let res: Response;
    try {
      res = await directFetch(parsed.toString(), {
        headers: referer ? { referer } : {},
        timeoutMs: opts.timeoutMs ?? 10_000,
        redirect: 'manual',
      });
    } catch (err) {
      throw new HttpError(504, `上游图片超时或不可达：${err instanceof Error ? err.message : String(err)}`);
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      if (!loc || hop >= 3) throw new HttpError(502, '上游图片重定向过多');
      current = new URL(loc, parsed).toString();
      continue;
    }
    if (!res.ok) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new HttpError(502, `上游图片 ${res.status}`);
    }
    const mime = sanitizeImageMime(res.headers.get('content-type'), parsed.toString());
    const buf = await readBodyLimited(res, maxBytes);
    if (!buf.length) throw new HttpError(502, '上游图片为空');
    return { buf, mime };
  }
  throw new HttpError(502, '上游图片重定向过多');
}

function atomicWrite(dest: string, data: Buffer | string): void {
  const tmp = `${dest}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(tmp, data);
  try {
    renameSync(tmp, dest);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    writeFileSync(dest, data);
  }
}

let imgCacheDir = CACHE_DIR;

/** server.ts 启动时注入真实缓存目录（resolve(PKG_ROOT, '.cache', 'img')） */
export function setImageCacheDir(dir: string): void {
  imgCacheDir = dir;
}

/** 当前生效的图片字节缓存目录（出厂重置要连它一起删，见 routes-platform 的 /api/user-data/reset） */
export function imageCacheDir(): string {
  return imgCacheDir;
}

export async function proxyImage(url: string): Promise<{ buf: Buffer; mime: string }> {
  if (!/^https?:\/\//i.test(url)) throw new HttpError(400, 'u 必须是 http(s) 地址');
  // 入口即做白名单 + SSRF 校验，命中缓存也同样受白名单保护
  let parsed: URL;
  try {
    parsed = await assertSafeExternalUrl(url);
  } catch (err) {
    throw new HttpError(403, err instanceof Error ? err.message : '图片地址被拒绝');
  }
  if (!isAllowedImageHost(parsed.hostname)) {
    throw new HttpError(403, `图片域名不在白名单：${parsed.hostname}`);
  }
  mkdirSync(imgCacheDir, { recursive: true });
  const hash = createHash('sha1').update(url).digest('hex');
  const meta = join(imgCacheDir, `${hash}.json`);
  const bin = join(imgCacheDir, hash);
  if (existsSync(meta) && existsSync(bin)) {
    try {
      const { mime } = JSON.parse(readFileSync(meta, 'utf8')) as { mime: string };
      if (SAFE_IMAGE_MIME.has(mime)) return { buf: readFileSync(bin), mime };
    } catch {
      /* 元数据损坏则重新拉取 */
    }
  }
  const running = inflightImages.get(hash);
  if (running) return running;
  const job = (async () => {
    const { buf, mime } = await fetchSafeImage(url, { timeoutMs: 10_000 });
    try {
      atomicWrite(bin, buf);
      atomicWrite(meta, JSON.stringify({ mime, url }));
      writesSincePrune += 1;
      if (writesSincePrune >= 40) {
        writesSincePrune = 0;
        scheduleAsyncPrune();
      }
    } catch {
      /* 落盘失败不影响当次返回 */
    }
    return { buf, mime };
  })().finally(() => inflightImages.delete(hash));
  inflightImages.set(hash, job);
  return job;
}

/** 异步后台瘦身：避免每次图片缓存未命中都同步扫 1500+ 文件阻塞事件循环 */
function scheduleAsyncPrune(keep = 1500, maxBytes = 400 * 1024 * 1024): void {
  if (pruneRunning) return;
  pruneRunning = true;
  void (async () => {
    try {
      const names = (await readdir(imgCacheDir)).filter((f) => !f.endsWith('.json') && !f.endsWith('.tmp'));
      if (names.length <= keep) {
        // 未超张数时仍抽样/全量算字节（异步不阻塞事件循环）
      }
      const files: Array<{ p: string; t: number; s: number }> = [];
      let total = 0;
      for (const f of names) {
        const p = join(imgCacheDir, f);
        try {
          const st = await stat(p);
          if (!st.isFile()) continue;
          files.push({ p, t: st.mtimeMs, s: st.size });
          total += st.size;
        } catch {
          /* ignore */
        }
      }
      if (files.length <= keep && total <= maxBytes) return;
      files.sort((a, b) => b.t - a.t);
      let count = files.length;
      let bytes = total;
      for (let i = files.length - 1; i >= 0; i--) {
        if (count <= keep && bytes <= maxBytes) break;
        const f = files[i];
        try {
          await unlink(f.p);
          await unlink(`${f.p}.json`).catch(() => undefined);
          count--;
          bytes -= f.s;
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    } finally {
      pruneRunning = false;
    }
  })();
}

/** 封面磁盘缓存瘦身：最多留 1500 张 / 400MB，超了就按最旧先删（含 .json 元数据） */
export function pruneImageCache(keep = 1500, maxBytes = 400 * 1024 * 1024): void {
  try {
    const files = readdirSync(imgCacheDir)
      .filter((f) => !f.endsWith('.json'))
      .map((f) => {
        const p = join(imgCacheDir, f);
        try {
          const st = statSync(p);
          return { p, t: st.mtimeMs, s: st.size };
        } catch {
          return null;
        }
      })
      .filter((x): x is { p: string; t: number; s: number } => x !== null);
    const total = files.reduce((a, b) => a + b.s, 0);
    if (files.length <= keep && total <= maxBytes) return;
    files.sort((a, b) => b.t - a.t); // 新的在前
    let count = files.length;
    let bytes = total;
    for (let i = files.length - 1; i >= 0; i--) {
      if (count <= keep && bytes <= maxBytes) break;
      const f = files[i];
      try {
        unlinkSync(f.p);
        const m = `${f.p}.json`;
        if (existsSync(m)) unlinkSync(m);
        count--;
        bytes -= f.s;
      } catch {
        /* 删不掉就跳过 */
      }
    }
  } catch {
    /* 目录不存在等，忽略 */
  }
}
