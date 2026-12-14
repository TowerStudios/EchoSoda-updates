/**
 * B 站登录态（扫码）与账号面板后端。
 *
 * 与 EchoRadio 的 serve.py / backend 对齐的接口语义：
 *   GET  /api/bs/login/qrcode  → { key, imageUrl, url, expiresIn }
 *   GET  /api/bs/login/poll?key=… → { status: 'waiting'|'scanned'|'ok'|'expired', name?, mid? }
 *   GET  /api/bs/login/status  → { loggedIn, name, mid, vip }
 *   POST /api/bs/login/logout  → 清 cookie
 *
 * 为什么浏览器不能直接拿 B 站二维码图片：account.bilibili.com 的图片会被 ORB 拦，
 * 所以图片也走本服务反代（/api/bs/qr?u=…，只允许 account.bilibili.com）。
 *
 * Cookie 存在自己的库里（meta 表），不读也不写 EchoRadio 的任何文件。
 */
import QRCode from 'qrcode-svg';
import type { Db } from './db.ts';
import { parseJson, scalar } from './db.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const REFERER = 'https://www.bilibili.com/';

export interface BiliAccount {
  loggedIn: boolean;
  name: string;
  mid: number | null;
  vip: boolean;
  /** 头像地址（B 站图床，前端经 /api/img 反代显示；「我的」页可以沿用） */
  avatar: string;
}

/** 登录成功后的账号快照（库里 meta.bili_user 的 JSON 结构） */
export interface BiliUserRecord {
  name?: string;
  mid?: number;
  vip?: boolean;
  avatar?: string;
}

/* ------------------------------ cookie 存取 ------------------------------ */

export function getCookie(db: Db): string {
  return (scalar<string>(db, `SELECT value FROM meta WHERE key = 'bili_cookie'`) || '') as string;
}

export function saveCookie(db: Db, cookie: string): void {
  db.prepare(`INSERT INTO meta (key, value) VALUES ('bili_cookie', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    cookie
  );
  db.prepare(`INSERT INTO meta (key, value) VALUES ('bili_cookie_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    String(Date.now())
  );
}

export function clearCookie(db: Db): void {
  db.prepare(`DELETE FROM meta WHERE key IN ('bili_cookie', 'bili_cookie_at', 'bili_user')`).run();
}

export function account(db: Db): BiliAccount {
  const cookie = getCookie(db);
  const user = parseJson<BiliUserRecord>(scalar<string>(db, `SELECT value FROM meta WHERE key = 'bili_user'`) || '{}', {});
  return {
    loggedIn: Boolean(cookie),
    name: user.name || '',
    mid: user.mid ?? null,
    vip: Boolean(user.vip),
    avatar: user.avatar || '',
  };
}

export function saveUser(db: Db, user: BiliUserRecord): void {
  db.prepare(`INSERT INTO meta (key, value) VALUES ('bili_user', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    JSON.stringify(user)
  );
}

/* ------------------------------ 扫码登录 ------------------------------ */

export interface QrStart {
  key: string;
  /** 前端直接用的图片地址（本服务反代） */
  imageUrl: string;
  /** B 站原始二维码内容（调试用） */
  url: string;
  expiresIn: number;
}

export async function startQrLogin(db: Db): Promise<QrStart> {
  const res = await fetch('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', {
    headers: { 'user-agent': UA, referer: REFERER },
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { code: number; message?: string; data?: { url?: string; qrcode_key?: string } };
  if (json.code !== 0 || !json.data?.url || !json.data?.qrcode_key) {
    throw new Error(`获取二维码失败（code=${json.code} ${json.message ?? ''}）`);
  }
  void db; // 登录态落在库里，起二维码不需要写库
  return {
    key: json.data.qrcode_key,
    imageUrl: `/api/bs/qr?u=${encodeURIComponent(json.data.url)}`,
    url: json.data.url,
    expiresIn: 180,
  };
}

export type PollStatus = 'waiting' | 'scanned' | 'ok' | 'expired' | 'error';

export interface PollResult {
  status: PollStatus;
  name?: string;
  mid?: number;
  message?: string;
}

/**
 * 轮询扫码结果。B 站 code 含义：0 成功 / 86101 未扫码 / 86090 已扫码待确认 / 86038 二维码失效。
 * 成功时响应头里带 Set-Cookie，拼成 Cookie 字符串存起来。
 */
export async function pollQrLogin(db: Db, key: string): Promise<PollResult> {
  const res = await fetch(
    `https://passport.bilibili.com/x/passport-login/web/qrcode/poll?qrcode_key=${encodeURIComponent(key)}`,
    { headers: { 'user-agent': UA, referer: REFERER }, signal: AbortSignal.timeout(10_000) }
  );
  const json = (await res.json()) as {
    code: number;
    message?: string;
    data?: { code?: number; message?: string; url?: string };
  };
  const inner = json.data?.code ?? json.code;
  if (inner === 86101) return { status: 'waiting' };
  if (inner === 86090) return { status: 'scanned' };
  if (inner === 86038) return { status: 'expired' };
  if (json.code !== 0) return { status: 'error', message: json.message || `code=${json.code}` };

  // 成功：把 Set-Cookie 里的关键字段拼起来
  const raw = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const jar = new Map<string, string>();
  for (const line of raw) {
    const first = line.split(';')[0] || '';
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  const cookie = [...jar.entries()]
    .filter(([k]) => ['SESSDATA', 'bili_jct', 'DedeUserID', 'DedeUserID__ckMd5', 'sid'].includes(k))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  if (!cookie) return { status: 'error', message: '登录成功但没有拿到 Cookie' };
  saveCookie(db, cookie);

  // 用登录态问一下用户信息（顺便校验 cookie 有效）
  const me = await fetchAccount(db).catch(() => null);
  if (me) saveUser(db, me);
  return { status: 'ok', name: me?.name, mid: me?.mid ?? undefined };
}

/** 用当前 cookie 问 B 站「我是谁」 */
export async function fetchAccount(
  db: Db,
  cookieOverride?: string
): Promise<{ name: string; mid: number; vip: boolean; avatar: string } | null> {
  const r = await probeAccount(db, cookieOverride);
  return r.state === 'ok' ? r.user : null;
}

/**
 * 三态探测：`ok` / `expired`（B 站明确说未登录）/ `unreachable`（网络或风控，判不了）。
 *
 * 为什么必须分开：以前拿 `fetchAccount` 的 null 当「cookie 失效」直接 clearCookie，
 * 结果一次网络抖动 / 风控就把用户刚扫的登录态清掉了（2026-12-12 实际发生过）。
 * 只有 B 站**明确**回未登录（code=-101 或 isLogin=false）才该清 cookie。
 */
export type BiliProbe =
  | { state: 'ok'; user: { name: string; mid: number; vip: boolean; avatar: string } }
  | { state: 'expired'; message: string }
  | { state: 'unreachable'; message: string };

export async function probeAccount(db: Db, cookieOverride?: string): Promise<BiliProbe> {
  const cookie = cookieOverride ?? getCookie(db);
  if (!cookie) return { state: 'expired', message: '没有登录 Cookie' };
  let res: Response;
  try {
    res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'user-agent': UA, referer: REFERER, cookie },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return { state: 'unreachable', message: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) return { state: 'unreachable', message: `上游 HTTP ${res.status}` };
  let json: {
    code: number;
    message?: string;
    data?: { isLogin?: boolean; uname?: string; mid?: number; face?: string; vipStatus?: number; vip?: { status?: number } };
  };
  try {
    json = (await res.json()) as typeof json;
  } catch {
    return { state: 'unreachable', message: '上游返回的不是 JSON（可能被风控）' };
  }
  if (json.code === -101 || (json.code === 0 && json.data && json.data.isLogin === false)) {
    return { state: 'expired', message: json.message || 'Cookie 已失效' };
  }
  if (json.code !== 0 || !json.data?.isLogin) {
    return { state: 'unreachable', message: json.message || `code=${json.code}` };
  }
  return {
    state: 'ok',
    user: {
      name: json.data.uname || '',
      mid: json.data.mid || 0,
      vip: (json.data.vip?.status ?? json.data.vipStatus ?? 0) === 1,
      avatar: String(json.data.face || ''),
    },
  };
}

/**
 * 二维码图片：B 站只给「一个 H5 页面 URL」，图得自己画。
 * 用 qrcode-svg（纯 JS、零原生依赖）在服务端生成 SVG，前端 <img> 直接显示。
 * 只允许 B 站域名，避免变成任意内容的二维码生成器。
 */
export function qrSvg(data: string): string {
  let parsed: URL;
  try {
    parsed = new URL(data);
  } catch {
    throw new Error('二维码内容不是合法地址');
  }
  const ok = ['account.bilibili.com', 'passport.bilibili.com', 'www.bilibili.com', 'b23.tv'].some(
    (h) => parsed.hostname === h || parsed.hostname.endsWith('.' + h)
  );
  if (!ok) throw new Error(`二维码域名不在白名单：${parsed.hostname}`);
  return new QRCode({
    content: data,
    padding: 2,
    width: 240,
    height: 240,
    color: '#121212',
    background: '#ffffff',
    ecl: 'M',
  }).svg();
}

