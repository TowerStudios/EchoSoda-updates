/**
 * Stage 2：Shazam 兜底引擎（规格书 §4.2）
 *
 * 口径：
 *   · **只上传声学指纹**（几 KB 的 signature JSON），绝不上传原始音频；
 *   · 指纹本地生成（`shazam-api` 的 SignatureGenerator，纯 JS，零外部二进制）；
 *   · HTTP 强制走 `proxyClient`（内置 mihomo 本地回环），并透传会话 AbortSignal；
 *   · 代理没配 / 没跑 → 直接返回 `skipped: 'PROXY_UNAVAILABLE'`，绝不直连 Shazam、
 *     绝不因为兜底失败而让整次识曲报错。
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { getProxyEndpoint, proxyBuffer } from '../net.ts';
import type { ProviderResult, RecognizedTrack } from './types.ts';

const require = createRequire(import.meta.url);
// 包根只导出 Endpoint/Shazam，指纹生成器在 dist/algorithm.js 里（无 exports 限制，可深引入）
const { SignatureGenerator } = require('shazam-api/dist/algorithm.js') as {
  SignatureGenerator: new () => { getSignature: (samples: number[]) => { encodeToUri(): string; numberSamples: number; sampleRateHz: number } | null };
};
const { s16LEToSamplesArray } = require('shazam-api/dist/utils.js') as { s16LEToSamplesArray: (raw: Uint8Array) => number[] };

const HOST = 'amp.shazam.com';

/** 与 shazam-api 的 Endpoint 保持一致的请求头（它把 UA 随机化，这里固定一个常见安卓 UA） */
const HEADERS: Record<string, string> = {
  'X-Shazam-Platform': 'IPHONE',
  'X-Shazam-AppVersion': '14.1.0',
  accept: '*/*',
  'content-type': 'application/json',
  'accept-language': 'en',
  'user-agent':
    'Shazam/14.1.0 (iPhone; iOS 17.0; Scale/3.00)',
};

/** 代理是否可用：内置 mihomo 或本机系统代理回环端点任一就绪即可 */
export function proxyReady(): boolean {
  return Boolean(getProxyEndpoint());
}

function params(): string {
  return new URLSearchParams({
    sync: 'true',
    webv3: 'true',
    sampling: 'true',
    connected: '',
    shazamapiversion: 'v3',
    sharehub: 'true',
    video: 'v3',
  }).toString();
}

function toTrack(root: any): RecognizedTrack | null {
  const t = root?.track;
  if (!t?.title) return null;
  /**
   * 歌手：Shazam 的 `track.artists[]` 是内部对象，常有 `name` 缺失的情况（实测出来是空数组），
   * 真正稳的是 `subtitle`（"BIGBANG" / "A & B"）。所以 subtitle 优先，artists[] 只作补强。
   */
  const fromSubtitle = String(t.subtitle || '')
    .split(/&|,|\bfeat\.?\b|\bft\.?\b/i)
    .map((x) => x.trim())
    .filter(Boolean);
  const fromArtists = Array.isArray(t.artists)
    ? t.artists.map((a: any) => String(a?.name || '').trim()).filter(Boolean)
    : [];
  const artists = fromSubtitle.length ? fromSubtitle : fromArtists;
  const songSection = (t.sections || []).find((s: any) => s?.type === 'SONG');
  const albumMeta = (songSection?.metadata || []).find((m: any) => m?.title === 'Album');
  return {
    engine: 'shazam',
    confidence: typeof root?.matches?.[0]?.score === 'number' ? Math.min(1, root.matches[0].score / 100) : undefined,
    title: String(t.title),
    artist: artists[0] || String(t.subtitle || '未知艺人'),
    artists: artists.length ? artists : ['未知艺人'],
    album: albumMeta?.text ? String(albumMeta.text) : undefined,
    coverUrl: String(t.images?.coverarthq || t.images?.coverart || '').trim() || undefined,
    isrc: t.isrc ? String(t.isrc) : undefined,
    shazamKey: t.key ? String(t.key) : undefined,
  };
}

/**
 * Stage 2 主入口：16kHz s16le PCM → 本地指纹 → 经代理请求 Shazam。
 * `proxyReady()` 为 false 时不会发任何请求。
 */
export async function recognizeWithShazam(
  pcm16k: Int16Array,
  opts: { signal: AbortSignal; timeoutMs?: number }
): Promise<ProviderResult> {
  if (!proxyReady()) return { matched: false, skipped: 'PROXY_UNAVAILABLE' };
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 6000, 1000), 12000);
  try {
    const raw = new Uint8Array(pcm16k.buffer, pcm16k.byteOffset, pcm16k.byteLength);
    const samples = s16LEToSamplesArray(raw);
    const sig = new SignatureGenerator().getSignature(samples);
    if (!sig) return { matched: false, error: 'Shazam 指纹生成失败' };
    const body = JSON.stringify({
      timezone: 'Asia/Shanghai',
      signature: {
        uri: sig.encodeToUri(),
        samplems: Math.round((sig.numberSamples / sig.sampleRateHz) * 1000),
      },
      timestamp: Date.now(),
      context: {},
      geolocation: {},
    });
    const url = `https://${HOST}/discovery/v5/en/US/android/-/tag/${randomUUID()}/${randomUUID()}?${params()}`;
    const r = await proxyBuffer(url, { method: 'POST', headers: HEADERS, body, timeoutMs, signal: opts.signal });
    if (r.status < 200 || r.status >= 300) return { matched: false, error: `Shazam HTTP ${r.status}` };
    const j = JSON.parse(r.buf.toString('utf8')) as any;
    const track = toTrack(j);
    if (!track) return { matched: false, error: 'Shazam 未命中' };
    return { matched: true, track, candidates: [track] };
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message))) throw err;
    return { matched: false, error: err instanceof Error ? err.message : String(err) };
  }
}
