/**
 * 统一账号登录中心 · 网易云侧（规格书第三节）。
 *
 * 只做三件事：
 *   1) 网易云原生扫码登录（unikey → 轮询 client/login → 拿 MUSIC_U 等 Cookie）；
 *   2) Cookie 只落本机 `data/auth.json`，绝不写进前端源码 / 打包产物；
 *   3) 给音源解析提供 `neteaseCookie()`，并在 Cookie 失效（-352 风控 / code 301）时
 *      发一条 `auth.expired` 事件，前端同时写左下角状态队列与顶栏提示。
 *
 * 说明：网易云没有会员也够用——免费曲能拿 302 直链；VIP 曲会退化成 <50s 试听残片，
 * 那种情况由方案 B 的「30 秒试听硬拦截」丢弃并滑向下一顺位（见 planb.ts）。
 */
import QRCode from 'qrcode-svg';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { directFetch } from './net.ts';
import { PKG_ROOT } from './db.ts';
import { publishEvent } from './events.ts';

const REFERER = 'https://music.163.com/';

export function authFilePath(): string {
  return process.env.ECHOSODA_AUTH_FILE ? resolve(process.env.ECHOSODA_AUTH_FILE) : resolve(PKG_ROOT, 'data', 'auth.json');
}

export interface NeteaseAuth {
  cookie: string;
  name: string;
  avatar: string;
  uid: number | null;
  at: string;
}

interface AuthFile {
  netease?: NeteaseAuth;
  llm?: Record<string, unknown>;
}

let cache: AuthFile | null = null;

function load(): AuthFile {
  if (cache) return cache;
  try {
    const p = authFilePath();
    cache = existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as AuthFile) : {};
  } catch {
    cache = {};
  }
  return cache;
}

function save(next: AuthFile): void {
  cache = next;
  try {
    const p = authFilePath();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
  } catch {
    /* 落盘失败不影响本次会话 */
  }
}

export function neteaseCookie(): string {
  return load().netease?.cookie || '';
}

export function neteaseAccount(): { loggedIn: boolean; name: string; avatar: string; uid: number | null } {
  const n = load().netease;
  return { loggedIn: Boolean(n?.cookie), name: n?.name || '', avatar: n?.avatar || '', uid: n?.uid ?? null };
}

export function clearNetease(): void {
  const cur = load();
  delete cur.netease;
  save(cur);
}

/** 与 auth.json 共用同一份内存缓存读写 `llm` 配置段（避免双份缓存互盖；出厂重置时一并清除） */
export function readLlmAuth(): Record<string, unknown> | undefined {
  return load().llm;
}

export function writeLlmAuth(next: Record<string, unknown> | undefined): void {
  const cur = load();
  if (next) cur.llm = next;
  else delete cur.llm;
  save(cur);
}

export function clearLlmAuth(): void {
  const cur = load();
  delete cur.llm;
  save(cur);
}

/* ------------------------------ 扫码登录 ------------------------------ */

export interface QrStart {
  key: string;
  imageUrl: string;
  url: string;
  expiresIn: number;
}

/**
 * 扫码会话的 cookie 罐（key → cookie）。
 *
 * 为什么必须有：`unikey` 那一步会发一个 `NMTID`，它就是这次「网页端登录会话」的身份证；
 * 后面每一次 `client/login` 都必须带着它，服务端才会把扫码结果记到同一条会话上，
 * 并在 803 时把 `MUSIC_U` 写回这条会话的 `Set-Cookie`。裸 fetch 每次都当新设备，
 * 表现就是：手机上点了「确认登录」，网页那边永远停在「已扫码，请在手机上确认」。
 */
const qrJars = new Map<string, Map<string, string>>();

/** 桌面 Web 客户端该有的基础 cookie；少这些，风控会把请求当成陌生设备 */
const BASE_COOKIE =
  'os=pc; appver=3.1.17.204416; channel=netease; ' +
  'osver=Microsoft-Windows-10-Professional-build-19045-64bit; WEVNSM=1.0.0; __remember_me=true';

/** 把一条响应的 Set-Cookie 全部吸进该 key 的 cookie 罐 */
function absorbCookies(key: string, res: Response): Map<string, string> {
  const jar = qrJars.get(key) || new Map<string, string>();
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  for (const line of raw) {
    const first = line.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  qrJars.set(key, jar);
  return jar;
}

function jarCookie(jar: Map<string, string>): string {
  return [BASE_COOKIE, ...[...jar.entries()].map(([k, v]) => `${k}=${v}`)].join('; ');
}

/** 从罐里挑出能当登录态用的那几个；没有 MUSIC_U / MUSIC_A 就不算登录成功 */
function pickLoginCookie(jar: Map<string, string>): string {
  const keep = /^(MUSIC_U|MUSIC_A|__csrf|NMTID|_ntes_nuid|_ntes_nnid|os|appver|channel)$/i;
  const picked = [...jar.entries()].filter(([k]) => keep.test(k));
  if (!picked.some(([k]) => /^MUSIC_(U|A)$/i.test(k))) return '';
  return picked.map(([k, v]) => `${k}=${v}`).join('; ');
}

/** 二维码内容由本服务画成 SVG（图片域名不走外网，ORB 拦不到） */
export function neteaseQrSvg(content: string): string {
  const u = new URL(content);
  const ok = u.hostname === 'music.163.com' || u.hostname.endsWith('.music.163.com') || u.hostname.endsWith('.163.com');
  if (!ok) throw new Error(`二维码域名不在白名单：${u.hostname}`);
  return new QRCode({
    content,
    padding: 2,
    width: 240,
    height: 240,
    color: '#121212',
    background: '#ffffff',
    ecl: 'M',
  }).svg();
}

export async function startQrLogin(): Promise<QrStart> {
  const res = await directFetch(`https://music.163.com/api/login/qrcode/unikey?type=1`, {
    headers: { referer: REFERER, cookie: BASE_COOKIE },
    // 20s：进程冷启动后第一次出站 TLS 握手很慢（实测 15~18s），10s 会直接判死
    timeoutMs: 20_000,
  });
  const j = (await res.json()) as { code?: number; unikey?: string; message?: string };
  if (j.code !== 200 || !j.unikey) throw new Error(`获取二维码失败（code=${j.code ?? '?'} ${j.message ?? ''}）`);
  const key = String(j.unikey);
  // 关键：把 unikey 这一发的 NMTID 收进会话罐，轮询时一路带着
  absorbCookies(key, res);
  if (qrJars.size > 32) {
    // 罐子别无限长：超了就丢掉最早那批（先进先出）
    for (const old of [...qrJars.keys()].slice(0, qrJars.size - 32)) qrJars.delete(old);
  }
  console.log(`[netease-auth] 新二维码 key=${key} jar=${[...(qrJars.get(key)?.keys() || [])].join(',') || '(空)'}`);
  const url = `https://music.163.com/login?codekey=${encodeURIComponent(key)}`;
  return { key, imageUrl: `/api/auth/netease/qr.svg?u=${encodeURIComponent(url)}`, url, expiresIn: 180 };
}

export type PollStatus = 'waiting' | 'scanned' | 'ok' | 'expired' | 'error';

export interface PollResult {
  status: PollStatus;
  name?: string;
  avatar?: string;
  message?: string;
  /** 上游原始 code（800/801/802/803/其它），前端拿去显示，排查时不用再翻日志 */
  upstreamCode?: number | null;
}

interface UpstreamPoll {
  via: 'GET' | 'POST';
  code: number;
  message: string;
  jar: Map<string, string>;
}

/** 打一次上游 `client/login`，带上整条会话的 cookie；Set-Cookie 全部并回罐里 */
async function upstreamPoll(key: string, via: 'GET' | 'POST'): Promise<UpstreamPoll> {
  const jar = qrJars.get(key) || new Map<string, string>();
  const cookie = jarCookie(jar);
  const res =
    via === 'GET'
      ? await directFetch(
          `https://music.163.com/api/login/qrcode/client/login?key=${encodeURIComponent(key)}&type=1`,
          { headers: { referer: REFERER, cookie }, timeoutMs: 10_000 }
        )
      : await directFetch('https://music.163.com/api/login/qrcode/client/login', {
          method: 'POST',
          headers: { referer: REFERER, cookie, 'content-type': 'application/x-www-form-urlencoded' },
          body: `key=${encodeURIComponent(key)}&type=1&csrf_token=`,
          timeoutMs: 10_000,
        });
  const merged = absorbCookies(key, res);
  let body: { code?: number; message?: string; cookie?: string } = {};
  try {
    body = (await res.json()) as typeof body;
  } catch {
    /* 上游有时候回空体，按未知处理 */
  }
  // 少数网关把 cookie 塞在 body 里，一起并进罐
  if (typeof body.cookie === 'string' && body.cookie) {
    for (const part of body.cookie.split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0) merged.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
    }
    qrJars.set(key, merged);
  }
  return { via, code: Number(body.code), message: String(body.message || ''), jar: merged };
}

/** 轮询：800 过期 / 801 等待扫码 / 802 已扫码待确认 / 803 成功 */
export async function pollQrLogin(key: string): Promise<PollResult> {
  let up: UpstreamPoll;
  try {
    up = await upstreamPoll(key, 'GET');
    // 已授权却没拿到 MUSIC_U：换 POST 再要一次（部分风控策略下只有 POST 才回 Set-Cookie）
    if (up.code === 803 && !pickLoginCookie(up.jar)) {
      console.log(`[netease-auth] 803 但 jar 里没有 MUSIC_U（${[...up.jar.keys()].join(',') || '空'}），改用 POST 重试`);
      up = await upstreamPoll(key, 'POST');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log(`[netease-auth] 轮询异常 key=${key}: ${message}`);
    return { status: 'error', message: `轮询失败：${message}`, upstreamCode: null };
  }
  console.log(
    `[netease-auth] 轮询 ${up.via} key=${key} -> code=${Number.isFinite(up.code) ? up.code : '?'} ` +
      `${up.message || ''} jar=${[...up.jar.keys()].join(',') || '空'}`
  );

  if (up.code === 800) {
    qrJars.delete(key);
    return { status: 'expired', upstreamCode: 800 };
  }
  if (up.code === 801) return { status: 'waiting', upstreamCode: 801 };
  if (up.code === 802) return { status: 'scanned', upstreamCode: 802 };
  if (up.code !== 803) {
    return {
      status: 'error',
      message: up.message || `上游返回 code=${Number.isFinite(up.code) ? up.code : '?'}`,
      upstreamCode: Number.isFinite(up.code) ? up.code : null,
    };
  }

  const cookie = pickLoginCookie(up.jar);
  if (!cookie) {
    return {
      status: 'error',
      message: `授权成功但上游没有下发 MUSIC_U（jar: ${[...up.jar.keys()].join(',') || '空'}）`,
      upstreamCode: 803,
    };
  }
  qrJars.delete(key);

  const me = await fetchProfile(cookie).catch(() => null);
  save({
    ...load(),
    netease: {
      cookie,
      name: me?.name || '',
      avatar: me?.avatar || '',
      uid: me?.uid ?? null,
      at: new Date().toISOString(),
    },
  });
  // 登录成功 → 把之前的「登录已失效」常驻告警解掉（两端一起消失）
  publishEvent({
    id: 'auth-ok',
    type: 'auth.ok',
    title: '网易云已登录',
    subtitle: me?.name || '扫码登录成功',
    tone: 'success',
    ttl: 3000,
    payload: { platform: 'netease', name: me?.name || '' },
  });
  return { status: 'ok', name: me?.name, avatar: me?.avatar, upstreamCode: 803 };
}

/** 用 Cookie 问「我是谁」；顺便校验 Cookie 是否还有效 */
export async function fetchProfile(cookie = neteaseCookie()): Promise<{ name: string; avatar: string; uid: number | null } | null> {
  if (!cookie) return null;
  const res = await directFetch('https://music.163.com/api/nuser/account/get', {
    headers: { referer: REFERER, cookie },
    timeoutMs: 10_000,
  });
  const j = (await res.json()) as any;
  const profile = j?.profile || (j?.code === 301 ? null : null);
  if (!profile) return null;
  return { name: String(profile.nickname || ''), avatar: String(profile.avatarUrl || ''), uid: Number(profile.userId) || null };
}

/**
 * 解析/播放时检查一次登录态：Cookie 失效就发告警（同一平台 10 分钟内只发一次，别刷屏）。
 */
let lastExpireEventAt = 0;
export function noteNeteaseRejected(reason: string): void {
  if (Date.now() - lastExpireEventAt < 10 * 60 * 1000) return;
  lastExpireEventAt = Date.now();
  publishEvent({
    id: 'auth-netease-expired',
    type: 'auth.expired',
    title: '网易云登录已失效',
    subtitle: '点击重新扫码',
    tone: 'warning',
    ttl: 0,
    payload: { platform: 'netease', reason },
  });
}

/** 统一登录状态（前端登录中心与顶栏都用这一份） */
export interface AuthStatus {
  netease: { loggedIn: boolean; name: string; avatar: string; uid: number | null };
  bilibili: { loggedIn: boolean; name: string; avatar: string; mid: number | null; vip: boolean };
}

/* --------------------------- 登录后的自有歌单 --------------------------- */

export interface NeteasePlaylistBrief {
  id: number;
  name: string;
  cover: string;
  /** 歌单里有多少首（上游口径） */
  trackCount: number;
  /** 是我收藏的（subscribed=true）还是我建的 */
  subscribed: boolean;
  /** 我喜欢的音乐（specialType=5）这类系统歌单 */
  specialType: number;
  /** privacy=10 表示私密歌单 */
  privacy: number;
  creator: string;
  mine: boolean;
}

export interface NeteasePlaylistsResult {
  loggedIn: boolean;
  uid: number | null;
  name: string;
  playlists: NeteasePlaylistBrief[];
  /** 上游降级说明（比如 cookie 过期）—— 前端原样展示，不吞掉 */
  message?: string;
}

/**
 * 登录后列「我自己的歌单」（建的 + 收藏的）。
 *
 * 为什么放在这里而不是 shareimport：这一步必须带登录 Cookie（私密歌单只有本人能看到），
 * 和扫码登录共用同一份 `auth.json`。拿到的 id 交给 shareimport 的歌单详情接口就能导入。
 */
export async function neteaseUserPlaylists(): Promise<NeteasePlaylistsResult> {
  const cookie = neteaseCookie();
  const acc = load().netease;
  if (!cookie) return { loggedIn: false, uid: null, name: '', playlists: [] };
  // uid 缺失（老 auth.json）→ 先问一次「我是谁」把 uid 补上
  let uid = acc?.uid ?? null;
  let name = acc?.name || '';
  if (!uid) {
    const me = await fetchProfile(cookie).catch(() => null);
    if (me?.uid) {
      uid = me.uid;
      name = name || me.name;
    }
  }
  if (!uid) return { loggedIn: true, uid: null, name, playlists: [], message: '登录态里没有 uid，重新扫码登录一次即可' };

  const res = await directFetch(
    `https://music.163.com/api/user/playlist?uid=${uid}&limit=1000&offset=0&includeVideo=false&csrf_token=`,
    { headers: { referer: REFERER, cookie }, timeoutMs: 15_000 }
  );
  const j = (await res.json().catch(() => ({}))) as {
    code?: number;
    message?: string;
    more?: boolean;
    playlist?: Array<{
      id?: number;
      name?: string;
      coverImgUrl?: string;
      trackCount?: number;
      subscribed?: boolean;
      specialType?: number;
      privacy?: number;
      creator?: { userId?: number; nickname?: string };
    }>;
  };
  if (j.code !== 200 || !Array.isArray(j.playlist)) {
    return {
      loggedIn: true,
      uid,
      name,
      playlists: [],
      message: `网易云没有返回歌单列表（code=${j.code ?? '?'} ${j.message ?? ''}）；Cookie 可能已过期，重新扫码登录一次。`,
    };
  }
  const playlists = j.playlist
    .filter((p) => Number(p?.id || 0) > 0)
    .map((p) => ({
      id: Number(p.id),
      name: String(p.name || `歌单 ${p.id}`),
      cover: String(p.coverImgUrl || ''),
      trackCount: Number(p.trackCount || 0),
      subscribed: Boolean(p.subscribed),
      specialType: Number(p.specialType || 0),
      privacy: Number(p.privacy || 0),
      creator: String(p.creator?.nickname || ''),
      mine: Number(p.creator?.userId || 0) === uid,
    }));
  return { loggedIn: true, uid, name, playlists };
}
