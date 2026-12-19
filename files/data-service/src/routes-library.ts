/**
 * 曲库域路由：bootstrap / tracks / playlists / likes / history / artists / albums / daily / profile / search / 语种。
 * 行为与原 server.ts 一致，只是搬了家。
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { dbPath } from './db.ts';
import { HttpError, rawResponse } from './http.ts';
import type { Route } from './http.ts';
import type { SrvDeps } from './srv-deps.ts';
import { num } from './srv-helpers.ts';
import { buildAgentBrief, briefMarkdown } from './agentbrief.ts';
import {
  createManualBackup,
  exportPlaylistJson,
  exportPlaylistM3u8,
  libraryHealth,
  listAllBackups,
  restoreBackupLive,
} from './library-health.ts';
import { upstreamHealthSnapshot } from './upstream-health.ts';
import { readLyricCache } from './metacache.ts';
import {
  bootstrap,
  clearHistory,
  createPlaylist,
  deletePlaylist,
  likeTrack,
  playlistExists,
  pushHistory,
  readDaily,
  readHistorySnapshot,
  readLiked,
  readLikedCover,
  readPlaylist,
  readPlaylists,
  readProfile,
  readTrack,
  readTracks,
  reorderPlaylist,
  search,
  setLikedCover,
  setPlaylistCover,
  unlikeTrack,
  updatePlaylist,
  updateTrackMeta,
} from './repo.ts';
import { searchIndex } from './localindex.ts';
import { calibratePlaylist } from './calibrate.ts';
import {
  bindSingleSourceInPlaylist,
  ensureAnchor,
  listRemovals,
  removalCount,
  removeTrackTracked,
  restoreRemovals,
  transferTrack,
} from './playlistops.ts';
import {
  LANGUAGES,
  LANGUAGE_LABELS,
  languageFromLyrics,
  normalizeLanguage,
  rescanTracks,
  resetLanguage,
  setUserLanguage,
  applyLanguage,
} from './langdet.ts';
import { platformLanguagePlaylist } from './qqsong.ts';
import { getLock, lockedCount } from './locks.ts';
import { CAL_ENGINE, ledgerMarkUser, ledgerStats } from './calibration-ledger.ts';
import { lyricSearch } from './platform-info.ts';
import { ensureDaily, rebuildDaily } from './daily.ts';
import { dedupeLibrary, findDuplicateGroups } from './dedupe.ts';
import {
  DIM_LABELS,
  TAG_DIMS,
  rebuildTags,
  rebuildTrackTags,
  removeUserTag,
  removeUserTagBulk,
  setUserTag,
  setUserTagBulk,
  tagInventory,
  tagStats,
  trackTags,
} from './tagdim.ts';

const COVER_FILE_RE = /^(?:pl_\d+|liked)_\d+\.(jpg|png|webp)$/;
const COVER_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

function playlistCoverDir(): string {
  return resolve(dirname(dbPath()), 'playlist-covers');
}

function parseCoverDataUrl(raw: unknown): { buf: Buffer; ext: 'jpg' | 'png' | 'webp' } {
  const s = String(raw || '').trim();
  const m = /^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
  if (!m) throw new HttpError(400, '封面图只支持 PNG / JPEG / WebP 格式');
  const mimeSub = m[1].toLowerCase();
  const ext: 'jpg' | 'png' | 'webp' = mimeSub === 'png' ? 'png' : mimeSub === 'webp' ? 'webp' : 'jpg';
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) throw new HttpError(400, '图片内容为空');
  if (buf.length > 4 * 1024 * 1024) throw new HttpError(413, '封面图大小不能超过 4MB');
  return { buf, ext };
}

function removeOldCoverFile(coverUrl: string | undefined): void {
  const url = String(coverUrl || '').trim();
  const prefix = '/api/playlist-cover/';
  if (!url.startsWith(prefix)) return;
  const file = url.slice(prefix.length);
  if (!COVER_FILE_RE.test(file)) return;
  try {
    rmSync(resolve(playlistCoverDir(), file), { force: true });
  } catch {
    /* 清理旧文件失败不影响主写入 */
  }
}

let coverSeq = 0;

function saveCoverFile(prefixName: string, rawDataUrl: unknown, prevUrl?: string): string {
  const { buf, ext } = parseCoverDataUrl(rawDataUrl);
  const dir = playlistCoverDir();
  mkdirSync(dir, { recursive: true });
  coverSeq = (coverSeq + 1) % 10000;
  const file = `${prefixName}_${Date.now()}${String(coverSeq).padStart(4, '0')}.${ext}`;
  const url = `/api/playlist-cover/${file}`;
  writeFileSync(resolve(dir, file), buf);
  if (prevUrl && prevUrl !== url) removeOldCoverFile(prevUrl);
  return url;
}

export function libraryRoutes(d: SrvDeps): Route[] {
  const { db } = d;
  return [
    {
      /**
       * 首屏整包：顺带把「今天的日推」补齐（今天已有就直接读库，不联网）。
       * 链路：网易云每日推荐歌曲 → 网易云推荐歌单 → 本机曲库兜底，见 daily.ts。
       */
      method: 'GET',
      path: '/api/bootstrap',
      handler: async () => {
        await ensureDaily(db);
        return bootstrap(db);
      },
    },

    {
      method: 'GET',
      path: '/api/tracks',
      handler: (ctx) => {
        const all = readTracks(db);
        const q = (ctx.query.q || '').trim().toLowerCase();
        const filtered = q
          ? all.filter(
              (t) => t.t.toLowerCase().includes(q) || t.a.toLowerCase().includes(q) || t.al.toLowerCase().includes(q)
            )
          : all;
        const offset = ctx.query.offset ? num(ctx.query.offset, 'offset') : 0;
        const limit = ctx.query.limit ? num(ctx.query.limit, 'limit') : filtered.length;
        return { total: filtered.length, items: filtered.slice(offset, offset + limit) };
      },
    },
    {
      method: 'GET',
      path: '/api/tracks/:ti',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const t = readTrack(db, ti);
        if (!t) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        return t;
      },
    },
    {
      /**
       * 手工改曲目元数据（曲名/艺人/专辑）：校对结果卡片里的「就地改」走这里。
       * 只改展示字段，写 `artist_src='user'`，之后自动校对不会再拿它当脏数据覆盖。
       */
      method: 'PATCH',
      path: '/api/tracks/:ti',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const patch = {
          title: ctx.body?.title != null ? String(ctx.body.title) : undefined,
          artist: ctx.body?.artist != null ? String(ctx.body.artist) : undefined,
          album: ctx.body?.album != null ? String(ctx.body.album) : undefined,
        };
        if (!patch.title && !patch.artist && patch.album === undefined) {
          throw new HttpError(400, '至少要给 title / artist / album 中的一个');
        }
        const t = updateTrackMeta(db, ti, patch);
        if (!t) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        try {
          ledgerMarkUser(db, { ti, id: t.id, title: t.t, artist: t.a, clean_title: t.ct, clean_artist: t.ca });
          rebuildTrackTags(db, [ti]);
        } catch {
          /* 派生更新失败不影响主写入 */
        }
        return { ok: true, track: t };
      },
    },
    {
      // 语种校对：单曲手改语种（落库 + 标 user，之后回填/重判都不覆盖）。
      // body = { language: 'zh'|'en'|'ja'|'ko'|'instrumental'|'other' }，或 { reset: true } 回到规则判定。
      method: 'POST',
      path: '/api/tracks/:ti/language',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const reset = !!ctx.body?.reset;
        if (!reset && !normalizeLanguage(ctx.body?.language)) {
          throw new HttpError(400, `language 只能是 ${LANGUAGES.join(' / ')}（收到 ${String(ctx.body?.language)}）`);
        }
        const lang = reset ? resetLanguage(db, ti) : setUserLanguage(db, ti, ctx.body?.language);
        if (!lang) throw new HttpError(404, `没有 ti=${ti} 的曲目`);
        try {
          rebuildTrackTags(db, [ti]);
        } catch {
          /* ignore */
        }
        return { ok: true, ti, lang, label: LANGUAGE_LABELS[lang], langSrc: reset ? 'auto' : 'user', track: readTrack(db, ti) };
      },
    },
    {
      // 语种校对：整单按当前规则重判（手改过的保留），顺带返回各语种数量分布
      method: 'POST',
      path: '/api/playlists/:id/language/rescan',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const p = readPlaylist(db, id);
        if (!p) throw new HttpError(404, `没有 id=${id} 的歌单`);
        const r = rescanTracks(db, [...new Set(p.list)]);
        try {
          rebuildTrackTags(db, [...new Set(p.list)]);
        } catch {
          /* ignore */
        }
        return { ok: true, playlistId: id, ...r, labels: LANGUAGE_LABELS };
      },
    },
    {
      // 语种校对：整单「联网核对」——逐首查 QQ 音乐曲目详情的 language 字段（平台权威语种），
      // 按证据等级写库（手改的 preserved）。预算内跑多少给多少，done=false 表示还有剩。
      method: 'POST',
      path: '/api/playlists/:id/language/platform',
      handler: async (ctx) => {
        const id = num(ctx.params.id, 'id');
        if (!playlistExists(db, id)) throw new HttpError(404, `没有 id=${id} 的歌单`);
        const b = ctx.body || {};
        const r = await platformLanguagePlaylist(db, id, {
          budgetMs: b.budgetMs ? num(String(b.budgetMs), 'budgetMs') : undefined,
          throttleMs: b.throttleMs ? num(String(b.throttleMs), 'throttleMs') : undefined,
        });
        return { ok: true, playlistId: id, ...r, labels: LANGUAGE_LABELS };
      },
    },

    { method: 'GET', path: '/api/playlists', handler: () => readPlaylists(db) },
    {
      method: 'GET',
      path: '/api/playlists/:id',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const p = readPlaylist(db, id);
        if (!p) throw new HttpError(404, `没有 id=${id} 的歌单`);
        return p;
      },
    },
    {
      method: 'POST',
      path: '/api/playlists',
      handler: (ctx) => {
        const title = String(ctx.body?.title || '').trim();
        if (!title) throw new HttpError(400, 'title 不能为空');
        const id = createPlaylist(db, title, String(ctx.body?.description || ''));
        return { id, playlist: readPlaylist(db, id) };
      },
    },
    {
      method: 'PATCH',
      path: '/api/playlists/:id',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        if (!playlistExists(db, id)) throw new HttpError(404, `没有 id=${id} 的歌单`);
        updatePlaylist(db, id, {
          title: ctx.body?.title,
          description: ctx.body?.description,
          tags: Array.isArray(ctx.body?.tags) ? ctx.body.tags : undefined,
        });
        return readPlaylist(db, id);
      },
    },
    {
      method: 'DELETE',
      path: '/api/playlists/:id',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const cur = readPlaylist(db, id);
        if (!cur) throw new HttpError(404, `没有 id=${id} 的歌单`);
        if (cur.customCover) removeOldCoverFile(cur.cv);
        deletePlaylist(db, id);
        return { ok: true };
      },
    },
    {
      method: 'GET',
      path: '/api/playlist-cover/:file',
      handler: (ctx) => {
        const file = String(ctx.params.file || '').trim();
        const m = COVER_FILE_RE.exec(file);
        if (!m) throw new HttpError(404, '封面文件不存在');
        const full = resolve(playlistCoverDir(), file);
        if (!existsSync(full)) throw new HttpError(404, '封面文件不存在');
        return rawResponse(readFileSync(full), {
          'content-type': COVER_MIME[m[1]] || 'application/octet-stream',
          'cache-control': 'public, max-age=31536000, immutable',
        });
      },
    },
    {
      method: 'POST',
      path: '/api/playlists/:id/cover',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const cur = readPlaylist(db, id);
        if (!cur) throw new HttpError(404, `没有 id=${id} 的歌单`);
        const url = saveCoverFile(`pl_${id}`, ctx.body?.dataUrl, cur.customCover ? cur.cv : undefined);
        setPlaylistCover(db, id, url);
        return { ok: true, cover: url, playlist: readPlaylist(db, id) };
      },
    },
    {
      method: 'DELETE',
      path: '/api/playlists/:id/cover',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const cur = readPlaylist(db, id);
        if (!cur) throw new HttpError(404, `没有 id=${id} 的歌单`);
        if (cur.customCover) removeOldCoverFile(cur.cv);
        setPlaylistCover(db, id, '');
        return { ok: true, playlist: readPlaylist(db, id) };
      },
    },
    {
      method: 'POST',
      path: '/api/liked/cover',
      handler: (ctx) => {
        const prev = readLikedCover(db);
        const url = saveCoverFile('liked', ctx.body?.dataUrl, prev);
        setLikedCover(db, url);
        return { ok: true, likedCover: url };
      },
    },
    {
      method: 'DELETE',
      path: '/api/liked/cover',
      handler: () => {
        const prev = readLikedCover(db);
        if (prev) removeOldCoverFile(prev);
        setLikedCover(db, '');
        return { ok: true, likedCover: '' };
      },
    },
    {
      // 校准导入歌单的曲目信息（艺人/专辑/封面与网易云权威元数据对齐；本地文件夹导入的尤其需要）
      method: 'POST',
      path: '/api/playlists/:id/calibrate',
      handler: async (ctx) => {
        const id = num(ctx.params.id, 'id');
        const b = ctx.body || {};
        return await calibratePlaylist(db, id, {
          budgetMs: b.budgetMs ? num(String(b.budgetMs), 'budgetMs') : undefined,
          throttleMs: b.throttleMs ? num(String(b.throttleMs), 'throttleMs') : undefined,
          force: !!b.force,
        });
      },
    },
    {
      method: 'POST',
      path: '/api/playlists/:id/tracks',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const ti = num(String(ctx.body?.ti), 'ti');
        // 手加到任何歌单都顺手补一次锚点（bili_<bvid> 但老库没锁的曲目），并按「单歌单单音源 + 本地优先」落库
        ensureAnchor(db, ti);
        const bound = bindSingleSourceInPlaylist(db, id, ti);
        return { ok: true, position: bound.position, ti: bound.ti, deduped: bound.deduped, upgraded: bound.upgraded };
      },
    },
    {
      /**
       * 转移一首：加进目标歌单，可选从源歌单移出（body.move=true）。
       * 去重按「同 ti → 归一化曲名+艺人」，并优先保住 bvid 锚点；
       * move 时在源歌单记墓碑，上游歌单重新导入不会把它加回来。
       */
      method: 'POST',
      path: '/api/playlists/:id/transfer',
      handler: (ctx) => {
        const targetId = num(ctx.params.id, 'id');
        if (!playlistExists(db, targetId)) throw new HttpError(404, `没有 id=${targetId} 的歌单`);
        const ti = num(String(ctx.body?.ti), 'ti');
        const fromPlaylistId = ctx.body?.fromPlaylistId != null ? num(String(ctx.body.fromPlaylistId), 'fromPlaylistId') : null;
        const fromPosition = ctx.body?.fromPosition != null ? num(String(ctx.body.fromPosition), 'fromPosition') : null;
        try {
          return transferTrack(db, { targetId, ti, fromPlaylistId, fromPosition, move: ctx.body?.move === true });
        } catch (err) {
          throw new HttpError(404, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      /** 这个歌单里「用户移出过」的曲目（重导入会跳过；可一键恢复） */
      method: 'GET',
      path: '/api/playlists/:id/removals',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        return { ok: true, playlistId: id, count: removalCount(db, id), removals: listRemovals(db, id) };
      },
    },
    {
      /** 恢复移出的曲目：曲库还在且歌单里没有的，加回去并清墓碑 */
      method: 'POST',
      path: '/api/playlists/:id/removals/restore',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const r = restoreRemovals(db, id);
        return { ok: true, playlistId: id, ...r, count: removalCount(db, id) };
      },
    },
    {
      method: 'DELETE',
      path: '/api/playlists/:id/tracks/:position',
      handler: (ctx) => {
        // 删歌一律记墓碑：外部歌单日后重新导入时，用户去掉的歌不会被加回来
        const removed = removeTrackTracked(db, num(ctx.params.id, 'id'), num(ctx.params.position, 'position'));
        return { ok: true, removed: removed ? { ti: removed.ti, title: removed.title } : null };
      },
    },
    {
      method: 'PUT',
      path: '/api/playlists/:id/tracks',
      handler: (ctx) => {
        const list = ctx.body?.list;
        if (!Array.isArray(list)) throw new HttpError(400, 'list 必须是曲目下标数组');
        reorderPlaylist(db, num(ctx.params.id, 'id'), list.map((x: unknown) => num(String(x), 'ti')));
        return { ok: true };
      },
    },

    { method: 'GET', path: '/api/likes', handler: () => readLiked(db) },
    {
      method: 'POST',
      path: '/api/likes',
      handler: (ctx) => {
        const ti = num(String(ctx.body?.ti), 'ti');
        likeTrack(db, ti);
        return { ok: true, liked: readLiked(db) };
      },
    },
    {
      method: 'DELETE',
      path: '/api/likes/:ti',
      handler: (ctx) => {
        unlikeTrack(db, num(ctx.params.ti, 'ti'));
        return { ok: true, liked: readLiked(db) };
      },
    },

    { method: 'GET', path: '/api/history', handler: () => readHistorySnapshot(db) },
    {
      method: 'POST',
      path: '/api/history',
      handler: (ctx) => {
        const ti = num(String(ctx.body?.ti), 'ti');
        const trig = ctx.body?.trigger;
        pushHistory(db, ti, trig === 'user_initiated' || trig === 'ai_dj' ? trig : 'ai_recommended');
        return { ok: true };
      },
    },
    {
      method: 'DELETE',
      path: '/api/history',
      handler: () => {
        clearHistory(db);
        return { ok: true };
      },
    },

    { method: 'GET', path: '/api/artists', handler: () => bootstrap(db).artists },
    {
      method: 'GET',
      path: '/api/artists/:idx',
      handler: (ctx) => {
        const idx = num(ctx.params.idx, 'idx');
        const a = bootstrap(db).artists[idx];
        if (!a) throw new HttpError(404, `没有 idx=${idx} 的艺人`);
        return a;
      },
    },
    { method: 'GET', path: '/api/albums', handler: () => bootstrap(db).albums },
    {
      method: 'GET',
      path: '/api/albums/:idx',
      handler: (ctx) => {
        const idx = num(ctx.params.idx, 'idx');
        const a = bootstrap(db).albums[idx];
        if (!a) throw new HttpError(404, `没有 idx=${idx} 的专辑`);
        return a;
      },
    },

    {
      /** 今天的日推：今天没有就现建（网易云 → 本机曲库兜底），建完再读库 */
      method: 'GET',
      path: '/api/daily',
      handler: async () => {
        await ensureDaily(db);
        return readDaily(db);
      },
    },
    {
      /** 手动重建今天的日推（不看日期，强制重新走一遍网易云）；body 可带 { limit } */
      method: 'POST',
      path: '/api/daily/rebuild',
      handler: async (ctx) => {
        const limit = ctx.body?.limit != null ? num(ctx.body.limit, 'limit') : undefined;
        const r = await rebuildDaily(db, limit ? { limit } : {});
        return {
          ok: true,
          date: r.date,
          modeLabel: r.modeLabel,
          source: r.source,
          count: r.tracks.length,
          tracks: r.tracks,
          notes: r.notes,
        };
      },
    },
    { method: 'GET', path: '/api/profile', handler: () => readProfile(db) },

    /* ------------------------ Agent 简报（统计的机器可读版） ------------------------ */
    {
      /**
       * Agent 简报 JSON：五维偏好 + 收听时段 + 常听艺人/循环单曲 + 歌单 + 推荐候选池 + 硬约束。
       * 与统计页同源（tagdim.tagStats），字段口径写在 brief.rules 里，Agent 直接读不用自己算。
       */
      method: 'GET',
      path: '/api/agent/brief',
      handler: () => buildAgentBrief(db),
    },
    {
      /** 同一份简报的 Markdown 版：直接塞进提示词（表格 + 硬约束 + 接口清单） */
      method: 'GET',
      path: '/api/agent/brief.md',
      handler: () => {
        const md = briefMarkdown(buildAgentBrief(db));
        return rawResponse(Buffer.from(md, 'utf8'), {
          'content-type': 'text/markdown; charset=utf-8',
          'cache-control': 'no-store',
        });
      },
    },

    /* ------------------------ 五维标签（语种/风格/场景/情感/主题） ------------------------ */
    {
      /** 五维统计：统计页 / 画像直接读这一份（与 bootstrap.tagDims 同源） */
      method: 'GET',
      path: '/api/tag/stats',
      handler: () => tagStats(db),
    },
    {
      /** 单曲的维度标签（校对 / 详情面板用） */
      method: 'GET',
      path: '/api/tracks/:ti/tags',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        return { ok: true, ti, tags: trackTags(db, ti), dims: DIM_LABELS };
      },
    },
    {
      /** 手打一条标签（src='user'，之后任何重建都不会覆盖它） */
      method: 'POST',
      path: '/api/tracks/:ti/tags',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const tag = setUserTag(db, ti, ctx.body?.dim, ctx.body?.value);
        return { ok: true, ti, tag, tags: trackTags(db, ti), stats: tagStats(db) };
      },
    },
    {
      /** 撤掉一条手工标签（机器推导出来的行下一次重建会自己回来） */
      method: 'DELETE',
      path: '/api/tracks/:ti/tags/:dim/:value',
      handler: (ctx) => {
        const ti = num(ctx.params.ti, 'ti');
        const removed = removeUserTag(db, ti, ctx.params.dim, ctx.params.value);
        return { ok: true, ti, removed, tags: trackTags(db, ti), stats: tagStats(db) };
      },
    },
    {
      /**
       * 批量落标签：`{ dim, value, playlistId }` 或 `{ dim, value, tis: [...] }`。
       * 用途 = 把一张歌单上挂着的集合级标签落到曲目（`ACG` 歌单 → 主题·二次元），
       * 写的是 src='user'，重建不会抹掉。
       */
      method: 'POST',
      path: '/api/tags/apply',
      handler: (ctx) => {
        const dim = ctx.body?.dim;
        const value = ctx.body?.value;
        let tis: number[] = [];
        if (ctx.body?.playlistId != null) {
          const id = num(String(ctx.body.playlistId), 'playlistId');
          const p = readPlaylist(db, id);
          if (!p) throw new HttpError(404, `没有 id=${id} 的歌单`);
          tis = [...p.list];
        } else if (Array.isArray(ctx.body?.tis)) {
          tis = ctx.body.tis.map((x: unknown) => num(String(x), 'ti'));
        }
        const r = setUserTagBulk(db, tis, dim, value);
        return { ok: true, ...r, stats: tagStats(db) };
      },
    },
    {
      /** 批量撤销手工标签（`{dim, value, playlistId | tis}`），与 /api/tags/apply 成对 */
      method: 'POST',
      path: '/api/tags/remove',
      handler: (ctx) => {
        const dim = ctx.body?.dim;
        const value = ctx.body?.value;
        let tis: number[] = [];
        if (ctx.body?.playlistId != null) {
          const id = num(String(ctx.body.playlistId), 'playlistId');
          const p = readPlaylist(db, id);
          if (!p) throw new HttpError(404, `没有 id=${id} 的歌单`);
          tis = [...p.list];
        } else if (Array.isArray(ctx.body?.tis)) {
          tis = ctx.body.tis.map((x: unknown) => num(String(x), 'ti'));
        }
        const r = removeUserTagBulk(db, tis, dim, value);
        return { ok: true, ...r, stats: tagStats(db) };
      },
    },
    {
      /** 现有自由标签按 5 大维度归位（集合级视图，不参与曲目画像） */
      method: 'GET',
      path: '/api/tag/inventory',
      handler: () => tagInventory(db),
    },
    {
      /**
       * 全量重建五维标签（规则升级 / 导入完之后手动触发）。
       * 手工标签保留，顺手补空语种；返回行数与耗时。
       */
      method: 'POST',
      path: '/api/tags/rebuild',
      handler: () => ({ ok: true, dims: TAG_DIMS, ...rebuildTags(db) }),
    },
    {
      method: 'GET',
      path: '/api/search',
      handler: (ctx) => {
        const q = ctx.query.q || '';
        const hit = search(db, q, ctx.query.limit ? num(ctx.query.limit, 'limit') : 30);
        const b = bootstrap(db);
        const trackMap = new Map(b.tracks.map((t) => [t.ti, t]));
        const artistMap = new Map(b.artists.map((a) => [a.name, a]));
        const albumMap = new Map(b.albums.map((a) => [`${a.name}\u0001${a.artist}`, a]));
        const plMap = new Map(b.playlists.map((p) => [p.id, p]));
        return {
          q,
          fuzzy: hit.fuzzy,
          suggest: hit.suggest,
          tracks: hit.tracks.map((ti) => trackMap.get(ti)).filter(Boolean),
          artists: hit.artists.map((name) => artistMap.get(name)).filter(Boolean),
          albums: hit.albums.map((key) => albumMap.get(key)).filter(Boolean),
          playlists: hit.playlists.map((id) => plMap.get(id)).filter(Boolean),
          /* 本地音乐目录索引（D:\MUSIC 之类，roots 可配）：与曲库一起本地先返回，点播放才入库 */
          localFiles: searchIndex(db, q, 20),
        };
      },
    },
    {
      // 平台歌词（网易云 song/lyric 优先，QQ fcg_query_lyric_new 兜底；LRC 明文）
      method: 'GET',
      path: '/api/lyric/search',
      handler: async (ctx) => {
        const q = (ctx.query.q || '').trim();
        if (!q) throw new HttpError(400, 'q 不能为空');
        // 增量补丁 边界 4：sourceLocked 的 B 站曲目放宽歌词时长差（音频带片头留白 / MV 前奏是常态）
        const tiParam = ctx.query.ti ? num(ctx.query.ti, 'ti') : null;
        if (tiParam !== null) {
          const custom = readLyricCache(`user:ti:${tiParam}`);
          if (custom) return { lrc: custom, tlyric: '', yrc: '', src: 'user' };
        }
        const locked = ctx.query.relax === '1' || (tiParam !== null && Boolean(getLock(db, tiParam)?.bvid));
        const info = await lyricSearch(db, q, (ctx.query.artist || '').trim(), ctx.query.dur ? num(ctx.query.dur, 'dur') : 0, {
          relax: locked,
        });
        /**
         * 歌词本身就是语种证据（谚文→韩 / 假名→日 / 只汉字→中 / 拉丁→英），而且播放时这份歌词本来就要拉：
         * 顺手按「歌词」等级校一次语种 —— 0 额外请求，用得越多语种越准。
         * 只在带了 ti、且歌词正文拿得到时做；手改过的（user）等级更高，applyLanguage 会拒绝覆盖。
         */
        if (tiParam !== null && info.lrc) {
          const fromLyric = languageFromLyrics(info.lrc, info.tlyric);
          if (fromLyric) {
            try {
              if (applyLanguage(db, tiParam, fromLyric, 'lyric')) rebuildTrackTags(db, [tiParam]);
            } catch {
              /* 校对失败不影响歌词返回 */
            }
          }
        }
        return info;
      },
    },
    /* ------------------------ 曲库健康 / 校对账本 / 备份恢复 / 歌单导出 / 上游熔断 ------------------------ */
    {
      method: 'GET',
      path: '/api/calibration/stats',
      handler: () => ({ ok: true, ...ledgerStats(db) }),
    },
    {
      /**
       * 曲库体检。**前端契约是「summary + 分类数组」**（web/src/api/client.ts libraryHealth）——
       * 之前直接 `{ ok, ...libraryHealth(db) }` 吐的是扁平的 totalTracks/duplicateGroups/…，
       * 设置页一点「运行一次曲库全量体检」就 `Cannot read properties of undefined (reading 'tracks')`
       * → 整页「页面渲染异常」（2026-12-15 用户报）。这里按契约整形，旧的扁平字段原样保留做兼容。
       */
      method: 'GET',
      path: '/api/library/health',
      handler: () => {
        const h = libraryHealth(db);
        return {
          ok: true,
          ...h,
          summary: {
            tracks: h.totalTracks,
            localTracks: h.localTracks,
            lockedTracks: lockedCount(db),
            duplicateGroups: h.duplicateGroups.length,
            brokenLocalCount: h.brokenLocalFiles.length,
            suspectArtistCount: h.suspectTotal,
            failedAudioCount: h.failedAudio.length,
          },
          duplicates: h.duplicateGroups.map((g) => ({
            key: g.key,
            title: g.title,
            artist: g.artist,
            tis: g.tracks.map((t) => t.ti),
          })),
          brokenLocal: h.brokenLocalFiles,
          suspectArtists: h.suspectArtists.map((s) => ({ ti: s.ti, title: s.t, artist: s.a, artSrc: s.artSrc })),
          failedAudio: h.failedAudio.map((f) => ({ ti: f.ti, title: f.t, artist: f.a, reason: f.reason, updatedAt: f.updatedAt })),
          calibration: {
            engine: CAL_ENGINE,
            ...h.calibration,
            conflicts: h.conflictItems.map((c) => ({
              key: `${c.keyKind}:${c.idKey}`,
              title: c.title,
              artist: c.artist,
              reason: `${c.status}${c.tier ? ` · ${c.tier}` : ''}`,
              tries: c.tries,
            })),
          },
        };
      },
    },
    {
      /** 重复曲目分组：同一首歌被两次导入留下的行（按 清洗曲名+清洗艺人 同组、时长差 ≤8s） */
      method: 'GET',
      path: '/api/library/duplicates',
      handler: () => ({ ok: true, groups: findDuplicateGroups(db) }),
    },
    {
      /**
       * 合并重复曲目：`{ dryRun?: boolean, tis?: number[][] }`
       * 真合并前先留一份热备份；歌单/喜欢/历史/日推/源锁全部改指 keeper，缺的字段补齐，删掉多余行。
       */
      method: 'POST',
      path: '/api/library/dedupe',
      handler: (ctx) => {
        const dryRun = Boolean(ctx.body?.dryRun);
        const raw = Array.isArray(ctx.body?.tis) ? (ctx.body.tis as unknown[][]) : undefined;
        const tis = raw
          ? raw.filter(Array.isArray).map((g) => g.map(Number).filter((n) => Number.isFinite(n)))
          : undefined;
        const backup = dryRun ? null : createManualBackup(db);
        const r = dedupeLibrary(db, { tis, dryRun });
        return { ok: true, ...r, backup: backup ? backup.dir : null };
      },
    },
    {
      method: 'GET',
      path: '/api/upstream/health',
      handler: () => ({ ok: true, upstreams: upstreamHealthSnapshot() }),
    },
    {
      method: 'GET',
      path: '/api/backups',
      handler: () => ({ ok: true, ...listAllBackups() }),
    },
    {
      method: 'POST',
      path: '/api/backups',
      handler: () => {
        const b = createManualBackup(db);
        return { ok: true, backup: b, ...listAllBackups() };
      },
    },
    {
      method: 'POST',
      path: '/api/backups/:name/restore',
      handler: (ctx) => restoreBackupLive(db, ctx.params.name),
    },
    {
      method: 'GET',
      path: '/api/playlists/:id/export',
      handler: (ctx) => {
        const id = num(ctx.params.id, 'id');
        const fmt = (ctx.query.format || 'm3u8').toLowerCase();
        if (fmt === 'json') {
          const out = exportPlaylistJson(db, id);
          return rawResponse(Buffer.from(JSON.stringify(out.data, null, 2), 'utf8'), {
            'content-type': 'application/json; charset=utf-8',
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
            'cache-control': 'no-store',
          });
        }
        const out = exportPlaylistM3u8(db, id);
        return rawResponse(Buffer.from(out.content, 'utf8'), {
          'content-type': 'audio/x-mpegurl; charset=utf-8',
          'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(out.filename)}`,
          'cache-control': 'no-store',
        });
      },
    },
  ];
}
