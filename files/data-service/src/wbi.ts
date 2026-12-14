/**
 * B 站匿名态加固：buvid3 / buvid4 Cookie + WBI 签名（`w_rid` + `wts`）。
 *
 * 为什么需要：
 *   匿名请求没有 buvid3 时，`/x/web-interface/search/type` 与 `playurl` 会高频返回
 *   412 / -352 风控；带上 buvid3+buvid4 并把参数做 WBI 签名后，命中率明显稳定。
 *
 * 口径（2026-12 实测）：
 *   - `GET /x/frontend/finger/spi` → `data.b_3` / `data.b_4`（buvid3 / buvid4），缓存 1 小时
 *   - `GET /x/web-interface/nav`   → `data.wbi_img.img_url` / `sub_url`，取文件名即 img_key / sub_key
 *   - 签名 = md5(按 key 排序的 query + mixin_key)，mixin_key 由两张 key 按固定 64 顺序表打乱后取前 32 位
 *   - 拿不到 nav（未登录也可能 200，但网络不通就拿不到）时**不加签名继续请求**，不阻断主链路
 */
import { createHash } from 'node:crypto';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

/** WBI mixin key 的固定重排表 */
const MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38,
  41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

/* ------------------------------ buvid3 / buvid4 ------------------------------ */

let buvid3 = '';
let buvid4 = '';
let buvidAt = 0;
let anonFlight: Promise<string> | null = null;

/**
 * 匿名设备指纹 Cookie。1 小时内复用；拿不到就返回空串（不影响调用方继续请求）。
 * `force=true` 时强制重取（风控命中后调用，丢掉被标记的旧指纹）。
 */
export async function anonCookie(force = false): Promise<string> {
  if (!force && buvid3 && Date.now() - buvidAt < 3_600_000) {
    return buvid4 ? `buvid3=${buvid3}; buvid4=${buvid4}` : `buvid3=${buvid3}`;
  }
  if (!force && anonFlight) return anonFlight;
  const run = (async () => {
    try {
      const res = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'user-agent': UA, referer: REFERER },
        signal: AbortSignal.timeout(6000),
      });
      const json = (await res.json()) as { code?: number; data?: { b_3?: string; b_4?: string } };
      if (json.code === 0 && json.data?.b_3) {
        buvid3 = json.data.b_3;
        buvid4 = json.data.b_4 || '';
        buvidAt = Date.now();
        return buvid4 ? `buvid3=${buvid3}; buvid4=${buvid4}` : `buvid3=${buvid3}`;
      }
    } catch {
      /* 静默降级：无 Cookie 继续 */
    }
    return '';
  })().finally(() => {
    if (anonFlight === run) anonFlight = null;
  });
  anonFlight = run;
  return run;
}

/* ------------------------------ WBI 签名 ------------------------------ */

interface WbiKeys {
  img: string;
  sub: string;
}

let keys: WbiKeys | null = null;
let keysAt = 0;
let keysFlight: Promise<WbiKeys | null> | null = null;

function fileKey(url: string): string {
  const name = String(url || '').split('/').pop() || '';
  return name.split('.')[0] || '';
}

async function wbiKeys(cookie: string, force = false): Promise<WbiKeys | null> {
  if (!force && keys && Date.now() - keysAt < 6 * 3_600_000) return keys;
  if (!force && keysFlight) return keysFlight;
  const run = (async () => {
    try {
      const headers: Record<string, string> = { 'user-agent': UA, referer: REFERER };
      if (cookie) headers.cookie = cookie;
      const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
        headers,
        signal: AbortSignal.timeout(6000),
      });
      const json = (await res.json()) as {
        code?: number;
        data?: { wbi_img?: { img_url?: string; sub_url?: string } };
      };
      const img = fileKey(json.data?.wbi_img?.img_url || '');
      const sub = fileKey(json.data?.wbi_img?.sub_url || '');
      if (img && sub) {
        keys = { img, sub };
        keysAt = Date.now();
        return keys;
      }
    } catch {
      /* 拿不到就不签名 */
    }
    return null;
  })().finally(() => {
    if (keysFlight === run) keysFlight = null;
  });
  keysFlight = run;
  return run;
}

function mixinKey(k: WbiKeys): string {
  const raw = k.img + k.sub;
  return MIXIN_TAB.map((i) => raw[i] || '').join('').slice(0, 32);
}

/** 参数值里这些字符不参与签名（B 站前端同款过滤） */
function cleanValue(v: string): string {
  return String(v).replace(/[!'()*]/g, '');
}

/**
 * 给一组 query 参数补上 `wts` + `w_rid`。
 * 返回**新对象**；拿不到 WBI key 时原样返回（不签名，但请求照发）。
 */
export async function wbiSign(
  params: Record<string, string | number>,
  cookie = ''
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) out[k] = String(v);
  const k = await wbiKeys(cookie);
  if (!k) return out;
  out.wts = String(Math.floor(Date.now() / 1000));
  const query = Object.keys(out)
    .sort()
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(cleanValue(out[key]))}`)
    .join('&');
  out.w_rid = createHash('md5').update(query + mixinKey(k)).digest('hex');
  return out;
}

/** 把签好的参数拼成 query string（键名与值都做 URL 编码） */
export function qs(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
}

/** 风控命中后丢缓存，下次强制换指纹 / 重取 WBI key */
export function resetAntiBot(): void {
  buvid3 = '';
  buvid4 = '';
  buvidAt = 0;
  anonFlight = null;
  keys = null;
  keysAt = 0;
  keysFlight = null;
}
