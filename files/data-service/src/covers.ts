/**
 * 封面解析（规格书增量补丁 · 边界 2）：4 级降级链，防「贴错图」。
 *
 *   1) 在线 1:1 高清方图（网易云 / QQ，必须过 match.ts 的相似度门槛 >= 5）
 *   2) 本地音频内嵌封面（MP3 ID3v2 APIC / FLAC PICTURE / M4A covr）
 *   3) B 站原视频封面（常是 16:9，前端统一 object-fit: cover 居中裁切，别拉变形）
 *   4) 默认渐变占位图（这一级由前端画，服务端返回 404 / kind='none'）
 *
 * 硬约束（补丁 边界 5）：所有在线请求走 `directFetch`（国内直连），
 * 绝不经过 mihomo —— 封面不该白烧 VPN 流量。
 */
import type { Db } from './db.ts';
import { resolveCover } from './platform-info.ts';
import { metaCacheKey, readImgCache, writeImgCache } from './metacache.ts';
import { fetchSafeImage } from './srv-imgcache.ts';
import { existsSync } from 'node:fs';

const inflightCovers = new Map<string, Promise<{ buf: Buffer; mime: string; kind: CoverKind; source: string } | null>>();

export type CoverKind = 'online' | 'id3' | 'bilibili' | 'none';

export interface CoverPick {
  ti: number;
  kind: CoverKind;
  /** 可直接给 <img> 用的地址；none 时为空串 */
  url: string;
  source: string;
  /** 是否 16:9（前端要 cover 裁切） */
  wide: boolean;
}

interface TrackRow {
  ti: number;
  title: string;
  artist: string;
  cover: string;
  local_path: string | null;
  clean_title: string | null;
  clean_artist: string | null;
}

function rowOf(db: Db, ti: number): TrackRow | undefined {
  return db
    .prepare(`SELECT ti, title, artist, cover, local_path, clean_title, clean_artist FROM tracks WHERE ti = ?`)
    .get(ti) as TrackRow | undefined;
}

const BILI_HOST = /hdslb\.com|biliimg\.com/i;

/* 内嵌封面解析搬到了 embeddedcover.ts（platform-info 也要用，避免模块成环） */
import { embeddedCover, type EmbeddedCover } from './embeddedcover.ts';
export { embeddedCover, type EmbeddedCover };

/* ------------------------------ 4 级降级链 ------------------------------ */

/**
 * 决定这首曲目该用哪一级封面（不下载图片，只给判定与地址）。
 * `refresh=true` 时忽略库里已有的在线封面，重新按 cleanMeta 查一次。
 *
 * 顺序（2026-12-12 按用户口径调整）：**本地优先**
 *   1) 有本地文件且文件里内嵌了封面（ID3 APIC / FLAC PICTURE / M4A covr）→ 用本地这张。
 *      本地音频自己带的图一定和这首歌对得上，比在线匹配更可信，也是用户要的「本地优先」。
 *   2) 库里已有的在线 1:1 封面（不重复打网络）
 *   3) 按 cleanMeta 在线查一次（网易云 → QQ）
 *   4) B 站原视频封面（16:9）
 *   5) 默认渐变占位（前端画）
 * 本地文件没有内嵌封面时照旧往上走 —— 「封面没有就再去网上取」。
 */
export async function pickCover(db: Db, ti: number, opts: { refresh?: boolean; offline?: boolean } = {}): Promise<CoverPick> {
  const row = rowOf(db, ti);
  if (!row) return { ti, kind: 'none', url: '', source: 'none', wide: false };
  const cleanT = (row.clean_title || '').trim();
  const cleanA = (row.clean_artist || '').trim();
  const cover = (row.cover || '').trim();

  // 1) 本地优先：本地音频内嵌封面
  if (row.local_path && existsSync(row.local_path)) {
    const emb = embeddedCover(row.local_path);
    if (emb) return { ti, kind: 'id3', url: `/api/cover/${ti}`, source: 'id3', wide: false };
  }

  // 2) 在线 1:1 高清（库里已有的在线封面直接用；否则按清洗后的元数据去查）
  if (!opts.refresh && cover && /^https?:/i.test(cover) && !BILI_HOST.test(cover)) {
    return { ti, kind: 'online', url: cover, source: 'stored', wide: false };
  }
  // offline=1：跳过在线那一级（自检用；也适合彻底断网时先看本地/占位）
  if (!opts.offline) {
    try {
      const r = await resolveCover(db, cleanT || row.title, cleanA || row.artist);
      if (r.cover && r.source !== 'none') {
        // 回写只改封面列：不动 local_path / boundSource / sourceLocked（边界 1 的红线）
        db.prepare(`UPDATE tracks SET cover = ? WHERE ti = ?`).run(r.cover, ti);
        return { ti, kind: 'online', url: r.cover, source: r.source, wide: false };
      }
    } catch {
      /* 在线查不到就往下走 */
    }
  }

  // 3) B 站原视频封面（16:9，前端 cover 裁切）
  if (cover && BILI_HOST.test(cover)) {
    return { ti, kind: 'bilibili', url: cover, source: 'bilibili', wide: true };
  }

  // 4) 默认渐变占位（前端画）
  return { ti, kind: 'none', url: '', source: 'none', wide: false };
}

/**
 * 取封面字节（`/api/cover/:ti` 用）：按 4 级链取第一份能拿到的图，
 * 结果缓存在 `data/meta-cache/img/`（与 5GB 音频池分家）。
 */
export async function coverBytes(
  db: Db,
  ti: number,
  opts: { refresh?: boolean; offline?: boolean } = {}
): Promise<{ buf: Buffer; mime: string; kind: CoverKind; source: string } | null> {
  const pick = await pickCover(db, ti, opts);
  if (pick.kind === 'none' || !pick.url) return null;

  const row = rowOf(db, ti) as TrackRow;
  const key = metaCacheKey('cover', [String(ti), pick.kind, pick.url, row.local_path || '']);
  const cached = opts.refresh ? null : readImgCache(key);
  if (cached) return { ...cached, kind: pick.kind, source: pick.source };

  if (pick.kind === 'id3') {
    const emb = row.local_path ? embeddedCover(row.local_path) : null;
    if (!emb) return null;
    writeImgCache(key, emb.buf, emb.mime, 'id3');
    return { buf: emb.buf, mime: emb.mime, kind: 'id3', source: 'id3' };
  }

  // 在线 / B 站：走安全图床拉取（域名白名单 + 非私网 IP + 光栅 MIME 校验 + 10MB 上限 + 并发去重）
  const running = inflightCovers.get(key);
  if (running) return running;
  const job = (async () => {
    try {
      const { buf, mime } = await fetchSafeImage(pick.url, {
        timeoutMs: 12_000,
        referer: pick.kind === 'bilibili' ? 'https://www.bilibili.com/' : 'https://music.163.com/',
      });
      writeImgCache(key, buf, mime, pick.kind);
      return { buf, mime, kind: pick.kind, source: pick.source };
    } catch {
      return null;
    }
  })().finally(() => inflightCovers.delete(key));
  inflightCovers.set(key, job);
  return job;
}

