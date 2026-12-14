/**
 * 识曲域路由（规格书 §5）
 *
 *   GET  /api/recognize/status   双引擎就绪状态 + 活跃会话（前端据此决定是否显示兜底说明）
 *   POST /api/recognize/audio    实时切片识曲（octet-stream 原始 WAV 或 multipart/form-data）
 *   POST /api/recognize/file     本地音频文件识曲（路径必须落在已授权的本地音乐目录 / 缓存目录内）
 *   POST /api/recognize/abort    主动中止（body 不带 sessionId = 中止全部）
 *
 * 与已有的 `POST /api/recognize`（ti 版，走 ACRCloud/AcoustID 兜底）并存、互不影响。
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { HttpError } from './http.ts';
import type { Route } from './http.ts';
import type { SrvDeps } from './srv-deps.ts';
import { audioCacheDir } from './audio-cache.ts';
import { isRunning } from './mihomo.ts';
import { proxyReady } from './recognize/shazamProvider.ts';
import { ncmEngineState } from './recognize/ncmProvider.ts';
import { recognizeFileHybrid, runHybridRecognize } from './recognize/recognizeService.ts';
import { abortAll, abortSession, beginSession, endSession, getSession, sessionSnapshot } from './recognize/sessionManager.ts';
import { recognizerState } from './recognize.ts';

/** 从 multipart/form-data 里抠出不依赖第三方库的字段与文件（体积小、字段固定，够用） */
function parseMultipart(raw: Buffer, contentType: string): { fields: Record<string, string>; audio?: Buffer } {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (m?.[1] || m?.[2] || '').trim();
  if (!boundary) throw new HttpError(400, 'multipart 缺少 boundary');
  const sep = Buffer.from(`--${boundary}`);
  const fields: Record<string, string> = {};
  let audio: Buffer | undefined;
  let pos = raw.indexOf(sep);
  while (pos >= 0) {
    const next = raw.indexOf(sep, pos + sep.length);
    if (next < 0) break;
    const part = raw.subarray(pos + sep.length + 2, next - 2); // 去掉 CRLF
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd > 0) {
      const head = part.subarray(0, headerEnd).toString('utf8');
      const body = part.subarray(headerEnd + 4);
      const name = /name="([^"]+)"/i.exec(head)?.[1] || '';
      if (/filename="/i.test(head)) {
        if (name === 'audio' || /wav|octet-stream/i.test(head)) audio = Buffer.from(body);
      } else if (name) {
        fields[name] = body.toString('utf8').trim();
      }
    }
    pos = next;
  }
  return { fields, audio };
}

/** 允许识曲的本地路径：缓存池目录内的任意文件，或库里登记过的本地音乐文件 */
function assertAllowedPath(d: SrvDeps, filePath: string): string {
  const abs = resolve(filePath);
  if (!existsSync(abs)) throw new HttpError(404, `文件不存在：${filePath}`);
  const real = realpathSync(abs);
  const st = statSync(real);
  if (!st.isFile()) throw new HttpError(400, '不是一个文件');
  const cacheRoot = realpathSync(audioCacheDir());
  if (real.startsWith(cacheRoot + sep)) return real;
  const row = d.db.prepare(`SELECT local_path FROM tracks WHERE local_path = ? LIMIT 1`).get(filePath) as
    | { local_path?: string | null }
    | undefined;
  const rowReal = d.db
    .prepare(`SELECT local_path FROM tracks WHERE local_path = ? LIMIT 1`)
    .get(real) as { local_path?: string | null } | undefined;
  if (row?.local_path || rowReal?.local_path) return real;
  throw new HttpError(403, '这个路径不在已授权的本地音乐目录 / 缓存目录内');
}

export function recognizeRoutes(d: SrvDeps): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/recognize/status',
      handler: async () => {
        const legacy = await recognizerState();
        const ncm = ncmEngineState();
        const shz = proxyReady();
        return {
          ok: true,
          engines: {
            netease: { ready: ncm.wasm, via: 'directClient', wasm: ncm.wasm },
            shazam: { ready: shz, via: 'proxyClient', proxyRunning: isRunning() },
          },
          // 兼容：旧版 ACRCloud/AcoustID 识曲（本地文件兜底）的状态
          legacy,
          activeSessions: sessionSnapshot(),
          hint: !ncm.wasm
            ? '网易云指纹模块不可用（vendor/afp.wasm 缺失？）'
            : shz
              ? '双引擎就绪：网易云直连主力 + Shazam 代理兜底'
              : '网易云直连主力就绪；内置代理未连接，海外曲目不会兜底到 Shazam',
        };
      },
    },

    {
      method: 'POST',
      path: '/api/recognize/audio',
      handler: async (ctx) => {
        const ct = String(ctx.req.headers['content-type'] || '');
        let wav: Buffer | undefined;
        let sessionId = String(ctx.query.sessionId || '').trim();
        let attempt = Number(ctx.query.attempt || 0) || 1;
        let allowFallback = String(ctx.query.allowFallback || '') === 'true';
        let seconds = Number(ctx.query.seconds || 0) || 0;
        const engineRaw = String(ctx.query.engine || '').trim().toLowerCase();
        const forceEngine = engineRaw === 'shazam' || engineRaw === 'netease' ? (engineRaw as 'shazam' | 'netease') : undefined;
        if (ct.toLowerCase().includes('multipart/form-data')) {
          const parsed = parseMultipart(ctx.rawBody || Buffer.alloc(0), ct);
          wav = parsed.audio;
          if (parsed.fields.sessionId) sessionId = parsed.fields.sessionId;
          if (parsed.fields.attempt) attempt = Number(parsed.fields.attempt) || attempt;
          if (parsed.fields.allowFallback) allowFallback = parsed.fields.allowFallback === 'true';
          if (parsed.fields.seconds) seconds = Number(parsed.fields.seconds) || seconds;
        } else {
          wav = ctx.rawBody;
        }
        if (!wav || wav.length < 1024) throw new HttpError(400, '缺少音频切片（audio）');
        if (wav.length > 2 * 1024 * 1024) throw new HttpError(413, '音频切片超过 2MB');
        if (!sessionId) sessionId = `rec-${Date.now().toString(36)}`;
        const session = beginSession(sessionId);
        /**
         * 客户端断开（关浮层 / 切歌 / 浏览器取消）→ 立刻中止：在途 HTTP 断连、子进程强杀。
         * 这里只 abort，不删会话记录，让 handler 能把 AbortError 正常抛出。
         */
        ctx.req.once('close', () => {
          if (!ctx.res.writableFinished) abortSession(sessionId, 'CLIENT_CLOSED');
        });
        try {
          const result = await runHybridRecognize({
            wavBuffer: wav,
            sessionId,
            attempt,
            allowFallback,
            signal: session.ac.signal,
            forceEngine,
          });
          return { ...result, seconds: seconds || undefined };
        } catch (err) {
          if (err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message))) {
            throw new HttpError(499, '识曲已取消');
          }
          throw err instanceof HttpError ? err : new HttpError(502, err instanceof Error ? err.message : String(err));
        } finally {
          endSession(sessionId);
        }
      },
    },

    {
      method: 'POST',
      path: '/api/recognize/file',
      handler: async (ctx) => {
        const filePath = String(ctx.body?.filePath || '').trim();
        if (!filePath) throw new HttpError(400, '缺少 filePath');
        const safe = assertAllowedPath(d, filePath);
        const allowFallback = ctx.body?.allowFallback !== false;
        const offsetSec = ctx.body?.offsetSec === null || ctx.body?.offsetSec === undefined ? null : Number(ctx.body.offsetSec);
        const sessionId = String(ctx.body?.sessionId || '').trim() || `rec-file-${Date.now().toString(36)}`;
        const session = beginSession(sessionId);
        try {
          const result = await recognizeFileHybrid({
            filePath: safe,
            sessionId,
            offsetSec: Number.isFinite(offsetSec as number) ? (offsetSec as number) : null,
            allowFallback,
            signal: session.ac.signal,
          });
          return { ...result, filePath: safe };
        } catch (err) {
          if (err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message))) {
            throw new HttpError(499, '识曲已取消');
          }
          throw err instanceof HttpError ? err : new HttpError(502, err instanceof Error ? err.message : String(err));
        } finally {
          endSession(sessionId);
        }
      },
    },

    {
      method: 'POST',
      path: '/api/recognize/abort',
      handler: (ctx) => {
        const sessionId = String(ctx.body?.sessionId || '').trim();
        if (!sessionId) return { ok: true, aborted: abortAll() };
        const existed = Boolean(getSession(sessionId));
        abortSession(sessionId, 'USER_ABORT');
        return { ok: true, aborted: existed ? 1 : 0, sessionId };
      },
    },
  ];
}
