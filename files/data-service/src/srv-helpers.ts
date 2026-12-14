/**
 * server.ts 拆出的公共小件（无副作用，纯函数 + 常量）。
 * 谁用谁 import，不再让 2000 行大文件互相牵着走。
 */
import { HttpError, type Ctx } from './http.ts';

/** 参数取数字，非法直接 400 */
export function num(v: string | undefined, name: string): number {
  const n = Number(v);
  if (!Number.isFinite(n)) throw new HttpError(400, `${name} 必须是数字`);
  return n;
}

/** 前端播放纪元（X-Play-Epoch 头或 ?ep= / ?epoch= 查询参数）：<audio> 标签无法自定义请求头，走查询参数对齐同一纪元 */
export function playEpochOf(ctx: Ctx): number | undefined {
  const raw = ctx.req.headers['x-play-epoch'] ?? ctx.query.ep ?? ctx.query.epoch;
  const v = Array.isArray(raw) ? raw[0] : raw;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** 音源域名白名单：按来源分表，防止 /api/audio/:ti 变成任意 URL 代理 */
export const MEDIA_HOST_OK: Record<string, RegExp> = {
  bili: /(^|\.)(bilivideo\.com|bilivideo\.cn|bilivideo\.cc|bilivideo\.net|akamaized\.net|mountaintoys\.cn)$/i,
  netease: /(^|\.)(music\.126\.net|music\.163\.com)$/i,
  qq: /(^|\.)(qqmusic\.qq\.com|stream\.qqmusic\.qq\.com|tc\.qq\.com)$/i,
  kuwo: /(^|\.)(kuwo\.cn|kwcdn\.com|sycdn\.kuwo\.cn)$/i,
  migu: /(^|\.)(migu\.cn|miguvideo\.com|cmvideo\.cn|migucloud\.com|music\.migu\.cn)$/i,
  ytmusic: /(^|\.)(googlevideo\.com|youtube\.com|ytimg\.com|googleusercontent\.com)$/i,
};

export const MEDIA_REFERER: Record<string, string> = {
  bili: 'https://www.bilibili.com/',
  netease: 'https://music.163.com/',
  qq: 'https://y.qq.com/',
  kuwo: 'https://www.kuwo.cn/',
  migu: 'https://music.migu.cn/',
  ytmusic: 'https://music.youtube.com/',
};

export const MEDIA_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** 本地音频文件的 MIME 表 */
export const LOCAL_MIME: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.m4b': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wma': 'audio/x-ms-wma',
  '.ape': 'audio/x-ape',
  '.aiff': 'audio/aiff',
  '.aif': 'audio/aiff',
};
