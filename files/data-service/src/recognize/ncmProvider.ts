/**
 * Stage 1：网易云主力引擎（规格书 §4.1）
 *
 * 做法：**只用开源包里的 WASM 指纹能力**（`vendor/afp.wasm` + `vendor/ncm-fp.bundle.cjs`，
 * 来自 `ncm-audio-recognize` 1.4.0，MIT/ISC），HTTP 那一层完全自己写 ——
 * 强制走 `directFetch`（国内直连、无视 HTTP_PROXY），可透传 AbortSignal 与超时，
 * 绝不因为第三方库内部的默认请求而偷跑海外代理。
 *
 * 实测口径（2026-12-12）：
 *   · afp.wasm 只接受 **48kHz mono float**（传 8kHz 直接抛 sampleRate 错）；
 *   · 匹配端点 `POST https://interface.music.163.com/api/music/audio/match`，
 *     表单参数 `sessionId / algorithmCode=shazam_v2 / duration=<秒> / rawdata=<指纹> / times=2 / decrypt=1`；
 *   · `duration` 必须与实际指纹窗口一致（6s 命中，10s 传 6 会返回 noMatchReason=10）。
 */
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { directFetch } from '../net.ts';
import type { ProviderResult, RecognizedTrack } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));

/** afp 要求的目标采样率 */
export const AFP_SAMPLE_RATE = 48000;

const MATCH_URL = 'https://interface.music.163.com/api/music/audio/match';

/**
 * 网易云识曲端点的请求头：它校验的是「扩展来源」这一套形态。
 * 与 ncm-audio-recognize 内部使用的一致（那份代码实测可用）。
 */
const MATCH_HEADERS: Record<string, string> = {
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7',
  'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
  origin: 'chrome-extension://pgphbbekcgpfaekhcbjamjjkegcclhhd',
  'user-agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/102.0.0.0 Safari/537.36',
};

interface NcmBundle {
  Encode: (buffer: AudioBufferLike, fromSec: number, lenSec: number, channel: number) => Promise<string> | string;
}

/** afp.wasm 需要的「AudioBuffer 形状」——鸭子类型即可，不必装 web-audio-api */
interface AudioBufferLike {
  numberOfChannels: number;
  sampleRate: number;
  length: number;
  duration: number;
  getChannelData: (ch: number) => Float32Array;
}

let bundle: NcmBundle | null = null;
let bundleReady = false;
/** WASM 实例只有一个，Encode 必须串行调用 */
let queue: Promise<unknown> = Promise.resolve();

function loadBundle(): NcmBundle {
  if (bundle) return bundle;
  const require = createRequire(import.meta.url);
  bundle = require(join(here, 'vendor', 'ncm-fp.bundle.cjs')) as NcmBundle;
  return bundle;
}

/** wasm 是异步实例化的：首次调用前等它 ready（最多等 timeoutMs） */
async function waitBundleReady(timeoutMs = 3000): Promise<NcmBundle> {
  const b = loadBundle();
  if (bundleReady) return b;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      // 用一段极短静音探活：成功即说明 Module 已实例化
      const probe = new Float32Array(AFP_SAMPLE_RATE); // 1s 静音
      await b.Encode({ numberOfChannels: 1, sampleRate: AFP_SAMPLE_RATE, length: probe.length, duration: 1, getChannelData: () => probe }, 0, 1, 0);
      bundleReady = true;
      return b;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 还在实例化 → 再等；已经是别的错误（例如参数问题）也当作 ready
      if (!/not 48000|Module|undefined|Cannot read/i.test(msg)) {
        bundleReady = true;
        return b;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  throw new Error('网易云指纹模块（afp.wasm）初始化超时');
}

export function ncmEngineState(): { wasm: boolean } {
  try {
    loadBundle();
    return { wasm: true };
  } catch {
    return { wasm: false };
  }
}

/**
 * 生成网易云声学指纹（48kHz mono float，窗口取前 seconds 秒）。
 * 串行排队：WASM 单实例，多会话并发会互相踩内存。
 */
async function fingerprint(pcm48k: Float32Array, seconds: number, signal?: AbortSignal): Promise<string> {
  const b = await waitBundleReady();
  const run = () =>
    b.Encode(
      {
        numberOfChannels: 1,
        sampleRate: AFP_SAMPLE_RATE,
        length: pcm48k.length,
        duration: pcm48k.length / AFP_SAMPLE_RATE,
        getChannelData: () => pcm48k,
      },
      0,
      seconds,
      0
    );
  const task = queue.then(run, run);
  queue = task.catch(() => undefined);
  const fp = await task;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  return String(fp);
}

interface NcmSong {
  id?: number | string;
  name?: string;
  artists?: Array<{ name?: string }>;
  album?: { name?: string; picUrl?: string };
  duration?: number;
}

function toTrack(song: NcmSong, idx: number): RecognizedTrack | null {
  const title = String(song?.name || '').trim();
  if (!title) return null;
  const artists = (song.artists || []).map((a) => String(a?.name || '').trim()).filter(Boolean);
  return {
    engine: 'netease',
    // 网易云不给置信度：列表靠前的就当更可信（第 1 条 1.0，之后递减）
    confidence: Math.max(0.35, 1 - idx * 0.2),
    title,
    artist: artists[0] || '未知艺人',
    artists: artists.length ? artists : ['未知艺人'],
    album: String(song?.album?.name || '').trim() || undefined,
    coverUrl: String(song?.album?.picUrl || '').trim() || undefined,
    durationMs: Number(song?.duration || 0) || undefined,
    neteaseId: song?.id != null ? String(song.id) : undefined,
  };
}

/**
 * Stage 1 主入口：48kHz float PCM → 指纹 → 直连网易云匹配。
 * 任何异常都收敛成 `{ matched:false, error }`，由调度器决定是否进 Stage 2。
 *
 * 两个实测出来的坑：
 *   · 指纹窗口固定取 6s 最稳（5s/7s/8s 的 `duration` 与编码长度不等，常被判 noMatchReason=10）；
 *   · 连续快速请求会被快速拒（60~80ms 就返回 10），所以未命中时**退避 400ms 再试一次**。
 */
const FINGERPRINT_SECONDS = 6;
const RETRY_DELAY_MS = 400;

export async function recognizeWithNetease(
  pcm48k: Float32Array,
  opts: { signal: AbortSignal; timeoutMs?: number; seconds?: number }
): Promise<ProviderResult> {
  const have = pcm48k.length / AFP_SAMPLE_RATE;
  const seconds = Math.max(3, Math.min(FINGERPRINT_SECONDS, Math.min(opts.seconds ?? FINGERPRINT_SECONDS, have)));
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 4000, 1000), 8000);

  const once = async (): Promise<ProviderResult> => {
    const fp = await fingerprint(pcm48k, seconds, opts.signal);
    if (!fp) return { matched: false, error: '指纹为空' };
    const body = new URLSearchParams({
      sessionId: randomUUID(),
      algorithmCode: 'shazam_v2',
      duration: String(seconds),
      rawdata: fp,
      times: '2',
      decrypt: '1',
    }).toString();
    const res = await directFetch(MATCH_URL, { method: 'POST', headers: MATCH_HEADERS, body, signal: opts.signal, timeoutMs });
    if (!res.ok) return { matched: false, error: `网易云识曲 HTTP ${res.status}` };
    const j = (await res.json()) as any;
    const list: NcmSong[] = Array.isArray(j?.data?.result) ? j.data.result.map((x: any) => x?.song).filter(Boolean) : [];
    const tracks = list.map(toTrack).filter((t): t is RecognizedTrack => Boolean(t));
    if (!tracks.length) {
      return { matched: false, error: j?.data?.noMatchReason != null ? `未命中（noMatchReason=${j.data.noMatchReason}）` : '未命中' };
    }
    return { matched: true, track: tracks[0], candidates: tracks.slice(0, 3) };
  };

  try {
    const first = await once();
    if (first.matched || opts.signal.aborted) return first;
    // 退避一次再试：网易云对「连发」会快速回 noMatchReason=10，隔 400ms 再打通常就命中了
    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
    if (opts.signal.aborted) return first;
    const second = await once();
    return second.matched ? second : { ...second, error: second.error || first.error };
  } catch (err) {
    if (err instanceof Error && (err.name === 'AbortError' || /aborted/i.test(err.message))) throw err;
    return { matched: false, error: err instanceof Error ? err.message : String(err) };
  }
}
