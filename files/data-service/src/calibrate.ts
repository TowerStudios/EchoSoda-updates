/**
 * 歌单曲目信息校准：把导入歌单（网易云 / QQ / 本地文件夹）里的曲目信息
 * （艺人 / 专辑 / 封面）与网易云的权威元数据比对，一致就不动，不一致就改。
 *
 * 设计约束：
 *   - 只改「艺人 / 专辑 / 封面 / 色相」，不动标题（用户认的是标题）也不动时长
 *     （时长是音频文件的真实长度，动了会把歌词对齐带偏）。
 *   - 本地文件的 local_path / 音源完全不受影响：改的是展示信息，不是播放通道。
 *   - 「这一行还要不要联网」由**校对账本**（`calibration-ledger.ts` 的 `track_calibration`）决定：
 *     键是内容身份（bvid / 归一后曲名+主艺人 / 纯曲名）+ 判定口径版本（`CAL_ENGINE`），
 *     所以 wipe/重导入之后能重新挂上，口径升版后旧行会自动重跑一次。force=true 强制全量重来。
 *     （旧实现把这件事记成 tags_json 里的一个 'calibrated' 字符串，见 calibration-ledger.ts 文件头。）
 *   - 判决收敛在 `caljudge.ts` 的等级表里：标题完全一致也要过时长门槛，三轮共用一张表。
 *   - 一次请求有 20s 时间预算，超时就返回进度（done=false），前端接着调下一次。
 */
import type { Db } from './db.ts';
import { echoHue } from './repo.ts';
import { neteaseSongCover, searchNetease, searchQQ, type OnlineHit } from './musicsearch.ts';
import { audioFileForTrack, recognizeFile } from './recognize.ts';
import { recognizeSourceHybrid } from './recognize/recognizeService.ts';
import { ensureStream } from './srv-audio-resolve.ts';
import { proxyReady } from './recognize/shazamProvider.ts';
import { artistTrusted, fillClean, inferArtistSrc, type ArtistSrc } from './clean.ts';
import { detectLanguage, languageSrcOf, normalizeLanguage, type TrackLanguage } from './langdet.ts';
import { primaryArtist } from './match.ts';
import {
  arbitrateWithRecognition,
  fold,
  judgeHits,
  type JudgeWant,
  type Judgement,
} from './caljudge.ts';
import {
  identityKeys,
  ledgerShouldSkip,
  ledgerWrite,
  migrateCalibratedTags,
  type CalKey,
  type LedgerWriteInput,
} from './calibration-ledger.ts';
import { rebuildTrackTags } from './tagdim.ts';
import { allowUpstream, runPool } from './upstream-health.ts';

const UNKNOWN_ARTIST = /^(未知艺人|未知歌手|unknown artist|unknown)$/i;

export interface CalibrateChange {
  ti: number;
  title: string;
  from: { artist: string; album: string };
  to: { artist: string; album: string };
  /** 语种跟着改了才有这两个字段（校对：导入后「语种」也要是对的） */
  lang?: { from: string; to: string };
  /** 曲名被改了才有（只有 B 站收藏夹导入、且投稿标题把歌手写在歌名前面时才会发生） */
  newTitle?: string;
}

export interface CalibrateProgress {
  /** 这一轮把预算内的候选都跑完了 */
  done: boolean;
  /** 本次实际联网核对的条数 */
  checked: number;
  /** 本次改了元数据的条数 */
  updated: number;
  /** 本次连语种一起纠正了的条数（艺人校准后语种跟着重判） */
  languageFixed: number;
  /** B 站导入的行里把视频缩略图换成专辑封面的条数 */
  coversFixed: number;
  /** 靠「听歌识曲」认回来的条数（文本匹配全失败但本地有音频；未配置识曲服务时恒为 0） */
  recognized?: number;
  /** 查过但本来就一致 */
  unchanged: number;
  /** 联网没匹配上（下次校准还会再试） */
  unmatched: number;
  /** 联网请求失败 */
  failed: number;
  /** 因为已标记 calibrated 而跳过 */
  skipped: number;
  /** 跳过里有几条是「账本已按当前口径命中」 */
  skippedFresh?: number;
  /** 跳过里有几条是「上次未匹配，退避期未到」 */
  skippedBackoff?: number;
  /** 账本里口径过旧、本轮重新核对过的条数（判定逻辑升版后自动重跑的那批） */
  rerunStale?: number;
  /** 靠声纹在并列候选里仲裁出结果的条数 */
  arbitrated?: number;
  /** 写了库但仍有并列候选（同名不同曲）待人工确认的条数 */
  ambiguous?: number;
  /** 本轮遇到的「艺人来历不可信」行数（UP 主名 / 未知艺人）：只按曲名找，最容易错的一批 */
  suspect?: number;
  /**
   * 需要人确认的曲目（艺人不可信 / 没匹配上）：前端把它推到侧栏底部状态栏，
   * 点开卡片就能就地改曲名/艺人在线校对，不用再去翻歌单。
   */
  reviewItems?: Array<{ ti: number; title: string; artist: string; reason: string }>;
  /** 累计处理（含之前几轮） */
  processed: number;
  /** 曲目总数（去重后） */
  total: number;
  /** 明细（最多 20 条） */
  changes: CalibrateChange[];
  /**
   * 没匹配上的曲目明细（最多 20 条）——
   * 「N 首未匹配」这种数字对用户没用，得能说出是哪几首、为什么没对上。
   */
  unmatchedItems?: Array<{ ti: number; title: string; artist: string; reason: string }>;
  /** 平台被风控/限流时带上原因（前端「更多→校对」弹窗能直接展示） */
  error?: string;
}

interface TrackRow {
  ti: number;
  /** `tracks.id`（B 站行形如 `bili_BV…`）：判「这行来自 B 站」的第二道依据，见 isBiliRow */
  id?: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  cover: string;
  tags_json: string;
  clean_title?: string;
  clean_artist?: string;
  is_instrumental?: number;
  language?: string;
  language_src?: string;
  /** B 站收藏夹导入的原始投稿标题（非空说明这一行是从视频标题洗出来的，允许按对齐结果改曲名） */
  raw_title?: string;
  /** 艺人来历（title/uploader/unknown/platform/seed）：决定要不要把艺人塞进搜索词 */
  artist_src?: string;
  /** B 站 bvid 锁定（source_lock.bvid）：迁库进来的 B 站行 id 是数字、raw_title 也空，只能靠它认 */
  bvid?: string | null;
}

/** 单条曲目按平台结果校准出艺人/专辑（不联网拿封面，封面回填归「更多」菜单里的整单校准）。
 *  searchFn 可注入（自检/预览批量用同一个打分口径）。判决与整单校准共用 caljudge 的等级表。 */
export async function calibrateOne(
  title: string,
  artist: string,
  duration: number,
  searchFn: (q: string, limit: number) => Promise<OnlineHit[]> = searchNetease
): Promise<{ artist: string; album: string } | null> {
  const q = `${title} ${UNKNOWN_ARTIST.test(artist) ? '' : artist}`.trim();
  let hits: OnlineHit[];
  try {
    hits = await searchFn(q, 5);
  } catch {
    return null;
  }
  const j = judgeHits({ title, artist, duration, artistOk: !UNKNOWN_ARTIST.test(artist) }, hits);
  if (!j) return null;
  const hit = j.hit;
  return {
    artist: hit.artist && !UNKNOWN_ARTIST.test(hit.artist) ? hit.artist : artist,
    album: (hit.album || '').trim(),
  };
}

export async function calibratePlaylist(
  db: Db,
  plId: number,
  opts: {
    budgetMs?: number;
    throttleMs?: number;
    force?: boolean;
    /** 测试注入用：默认走网易云搜索 */
    searchFn?: (q: string, limit: number) => Promise<OnlineHit[]>;
    /** 测试注入用：按歌曲 id 取专辑封面（默认走网易云） */
    coverFn?: (id: string) => Promise<string | null>;
  } = {}
): Promise<CalibrateProgress> {
  const budgetMs = Math.min(Math.max(opts.budgetMs ?? 20000, 3000), 30000);
  const throttleMs = Math.min(Math.max(opts.throttleMs ?? 150, 0), 2000);
  const force = !!opts.force;
  const search = opts.searchFn ?? searchNetease;
  const coverOf = opts.coverFn ?? neteaseSongCover;
  const started = Date.now();

  const pl = db.prepare(`SELECT id, title, source FROM playlists WHERE id = ?`).get(plId) as
    | { id: number; title: string; source: string }
    | undefined;
  if (!pl) throw new Error(`没有 id=${plId} 的歌单`);
  if (!['netease', 'qq', 'folder', 'bilibili_fav'].includes(pl.source)) {
    throw new Error(`「${pl.title}」不是导入的歌单（本地新建/历史播放无需校准）`);
  }

  // 旧实现写在 tags_json 里的 'calibrated' 记号 → 账本（幂等，meta 里记标记，只跑一次）。
  // 迁移出来的记录 engine=0 低于 CAL_ENGINE，所以下一轮会自动重跑一次 ——
  // 这正是「判定逻辑改好了、但老数据带着旧标记永不重跑」的解药，不需要人手动 force。
  migrateCalibratedTags(db);

  const rows = db
    .prepare(
      `SELECT DISTINCT t.ti, t.id, t.title, t.artist, t.album, t.duration, t.cover, t.tags_json,
              t.clean_title, t.clean_artist, t.is_instrumental, t.language, t.language_src, t.raw_title, t.artist_src,
              s.bvid AS bvid
       FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti
       LEFT JOIN source_lock s ON s.ti = t.ti
       WHERE pt.playlist_id = ? ORDER BY pt.position`
    )
    .all(plId) as unknown as TrackRow[];

  const out: CalibrateProgress = {
    done: false,
    checked: 0,
    updated: 0,
    languageFixed: 0,
    coversFixed: 0,
    unchanged: 0,
    unmatched: 0,
    failed: 0,
    skipped: 0,
    suspect: 0,
    reviewItems: [],
    processed: 0,
    total: rows.length,
    changes: [],
    unmatchedItems: [],
  };

  /**
   * 待办筛选：**账本**（内容身份 + 判定口径版本）说了算。
   *
   * 旧实现看 `tags_json` 里有没有 'calibrated'，四个坏账见 calibration-ledger.ts 文件头：
   * 键是 ti（wipe 后挂错）、只是布尔（无法审计）、没有口径版本（逻辑改好老行永不重跑）、
   * 还把标记写进了标签维度。账本里 status=matched 且 engine 已是最新 → 跳过；
   * 未匹配过且退避期未到 → 也跳过（force 可越过）。
   */
  const pending: TrackRow[] = [];
  for (const r of rows) {
    const d = ledgerShouldSkip(db, r, { force });
    if (d.skip) {
      out.skipped += 1;
      if (d.why === 'fresh' || d.why === 'user') out.skippedFresh = (out.skippedFresh ?? 0) + 1;
      if (d.why === 'backoff') out.skippedBackoff = (out.skippedBackoff ?? 0) + 1;
      continue;
    }
    if (d.why === 'stale-engine') out.rerunStale = (out.rerunStale ?? 0) + 1;
    pending.push(r);
  }

  const upd = db.prepare(
    `UPDATE tracks SET title = ?, artist = ?, artist_src = ?, album = ?, cover = ?, hue = ?, language = ?, language_src = ? WHERE ti = ?`
  );

    /**
     * 校准硬红线（增量补丁 边界 1）：这里只允许写 title（仅限 B 站洗出来的行）/ artist / album /
     * cover / hue / tags / clean_* / language。
     * `local_path`（本地文件路径）、`source_lock`（B 站 bvid 锁定）一个字都不许碰 ——
     * 上面的 UPDATE 列清单就是这条红线的实现，新增列时别往里加 source 相关字段。
     */

  let budgetExceeded = false;
  const touchedTis: number[] = [];
  const concurrency = opts.searchFn ? 1 : throttleMs >= 500 ? 1 : 3;

  const processRow = async (r: TrackRow): Promise<void> => {
    if (budgetExceeded || Date.now() - started > budgetMs) {
      budgetExceeded = true;
      return;
    }
    out.processed += 1;

    const isBiliRow =
      /^bili_/i.test(r.id || '') ||
      Boolean((r.raw_title || '').trim()) ||
      Boolean(r.bvid) ||
      /hdslb\.com|biliimg\.com/i.test(r.cover || '');

    const src: ArtistSrc = (r.artist_src || '') as ArtistSrc || inferArtistSrc(r.artist, r.raw_title);
    const artistOk = artistTrusted(src) && !UNKNOWN_ARTIST.test(r.clean_artist || r.artist);
    if (!artistOk) {
      out.suspect = (out.suspect || 0) + 1;
      if (out.reviewItems && out.reviewItems.length < 20) {
        out.reviewItems.push({ ti: r.ti, title: r.title, artist: r.artist || '未知艺人', reason: `艺人来自${src === 'uploader' ? 'UP 主名' : '占位'}，需人工确认` });
      }
    }

    const calKey: CalKey | undefined = identityKeys(r)[0];
    const writeLedger = (input: Omit<LedgerWriteInput, 'ti' | 'key'>): void => {
      if (calKey) ledgerWrite(db, { ti: r.ti, key: calKey, ...input });
    };

    const want: JudgeWant = {
      title: (r.clean_title || r.title || '').trim(),
      artist: (r.clean_artist || r.artist || '').trim(),
      duration: Number(r.duration || 0),
      artistOk,
    };

    let hit: OnlineHit | undefined;
    let hitTier = '';
    let durDiff = -1;
    let blocked = false;
    let sawCandidates = false;
    let swapped = false;
    let query = '';

    const ask = async (q: string, w: JudgeWant, limit: number): Promise<Judgement | null> => {
      let hits: OnlineHit[];
      const useCustom = Boolean(opts.searchFn);
      if (!useCustom && !allowUpstream('netease') && allowUpstream('qq')) {
        hits = await searchQQ(q, limit);
      } else {
        try {
          hits = await search(q, limit);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/风控|限流/.test(msg)) blocked = true;
          hits = await searchQQ(q, limit);
        }
      }
      if (hits.length) sawCandidates = true;
      return judgeHits(w, hits);
    };

    let judge: Judgement | null = null;
    try {
      query = `${want.title} ${artistOk ? want.artist : ''}`.trim();
      judge = await ask(query, want, 5);

      if (!judge && isBiliRow && artistOk) {
        query = `${want.artist} ${want.title}`.trim();
        const j2 = await ask(query, { ...want, title: want.artist, artist: want.title }, 5);
        if (j2) {
          judge = j2;
          swapped = true;
        }
      }

      if (!judge && (isBiliRow || !artistOk) && want.title) {
        query = want.title;
        judge = await ask(query, { ...want, artist: '' }, 8);
      }

      if (judge && judge.rivals.length) {
        const rec = await recognizeByAudio(db, r.ti, want.duration);
        const picked = rec
          ? arbitrateWithRecognition([judge.hit, ...judge.rivals], { title: rec.title, artist: rec.artists })
          : null;
        if (picked) {
          judge = { ...judge, hit: picked, rivals: [] };
          out.arbitrated = (out.arbitrated ?? 0) + 1;
        } else {
          out.ambiguous = (out.ambiguous ?? 0) + 1;
          if (out.reviewItems && out.reviewItems.length < 20) {
            out.reviewItems.push({
              ti: r.ti,
              title: r.title,
              artist: r.artist || '未知艺人',
              reason: `同名不同曲：${[judge.hit, ...judge.rivals].map((h) => h.artist).join(' / ')} 都对得上，暂按时长最接近的落库`,
            });
          }
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/风控|限流/.test(msg)) blocked = true;
      out.failed += 1;
      out.error = blocked ? msg : out.error;
      writeLedger({ status: 'unmatched', query, tier: 'request-failed' });
      if (out.unmatchedItems && out.unmatchedItems.length < 20) {
        out.unmatchedItems.push({
          ti: r.ti,
          title: r.title,
          artist: r.artist || '未知艺人',
          reason: `平台请求失败：${msg.slice(0, 80)}`,
        });
      }
      if (throttleMs > 0) await sleep(throttleMs);
      return;
    }

    if (!judge) {
      const rec = await recognizeByAudio(db, r.ti, want.duration);
      if (rec) {
        hit = await recognizedToHit(rec, r, search, coverOf);
        hitTier = 'recognize';
        swapped = true;
        out.recognized = (out.recognized ?? 0) + 1;
      }
    } else {
      hit = judge.hit;
      hitTier = judge.rivals.length ? `${judge.tier}+rival` : judge.tier;
      durDiff = judge.durDiff;
    }

    if (!hit) {
      out.unmatched += 1;
      writeLedger({ status: 'unmatched', query, tier: sawCandidates ? 'candidates-rejected' : 'no-candidates' });
      if (out.unmatchedItems && out.unmatchedItems.length < 20) {
        out.unmatchedItems.push({
          ti: r.ti,
          title: r.title,
          artist: r.artist || '未知艺人',
          reason: sawCandidates
            ? '平台搜到了候选，但曲名/艺人/时长对不上（宁可不错配，也不拿别人的专辑封面）'
            : '网易云和 QQ 都搜不到这首（换歌名写法，或过段时间再校对一次）',
        });
      }
      if (throttleMs > 0) await sleep(throttleMs);
      return;
    }

    const keepUserText = String(r.artist_src || '') === 'user';
    const newArtist = keepUserText
      ? r.artist
      : hit.artist && !UNKNOWN_ARTIST.test(hit.artist)
        ? hit.artist
        : r.artist;
    const newAlbum = (hit.album || '').trim() || r.album;
    const hitTitle = String(hit.title || '').trim();
    const newTitle = !keepUserText && swapped && hitTitle && fold(hitTitle) !== fold(r.title) ? hitTitle : r.title;
    const artistChanged = fold(newArtist) !== fold(r.artist);
    const albumChanged = fold(newAlbum) !== fold(r.album);
    const titleChanged = newTitle !== r.title;
    const fromBili = isBiliRow;
    let cover = r.cover;
    let coverChanged = false;
    if (!r.cover || fromBili) {
      const pic =
        (hit.cover || '').trim() ||
        (hit.source === 'netease' && hit.id ? ((await coverOf(hit.id)) || '').trim() : '');
      if (pic && pic !== (r.cover || '').trim()) {
        cover = pic;
        coverChanged = true;
        if (fromBili) out.coversFixed += 1;
      }
    }

    const prevLang = (r.language || '') as TrackLanguage | '';
    const prevSrc = languageSrcOf(r.language_src);
    const keepLang = prevSrc !== 'auto' && !!normalizeLanguage(prevLang);
    const newLang: TrackLanguage = keepLang
      ? (normalizeLanguage(prevLang) as TrackLanguage)
      : detectLanguage({ title: newTitle, artist: newArtist, instrumental: !!r.is_instrumental }).lang;
    const langChanged = newLang !== prevLang;

    if (artistChanged || albumChanged || coverChanged || langChanged || titleChanged) {
      upd.run(
        newTitle,
        newArtist,
        keepUserText ? 'user' : artistChanged ? 'platform' : src || inferArtistSrc(r.artist, r.raw_title),
        newAlbum,
        cover,
        echoHue(`${newTitle}${newArtist}`),
        newLang,
        keepLang ? prevSrc : 'auto',
        r.ti
      );
      fillClean(db, r.ti, newTitle, newArtist);
      writeLedger({ status: 'matched', hit, tier: hitTier, query, durDiff });
      out.updated += 1;
      touchedTis.push(r.ti);
      if (langChanged) out.languageFixed += 1;
      if (out.changes.length < 20) {
        out.changes.push({
          ti: r.ti,
          title: r.title,
          from: { artist: r.artist, album: r.album },
          to: { artist: newArtist, album: newAlbum },
          ...(titleChanged ? { newTitle } : {}),
          ...(langChanged ? { lang: { from: prevLang || '（未判）', to: newLang } } : {}),
        });
      }
    } else {
      writeLedger({ status: 'matched', hit, tier: hitTier, query, durDiff });
      out.unchanged += 1;
    }
    out.checked += 1;
    if (throttleMs > 0) await sleep(throttleMs);
  };

  try {
    await runPool(pending, {
      concurrency,
      budgetMs,
      shouldStop: () => budgetExceeded,
      worker: processRow,
    });
    out.done = !budgetExceeded;
    return out;
  } finally {
    // 即使预算用完提前返回，也要把本批已改动的曲目增量刷新五维标签
    if (touchedTis.length > 0) {
      try {
        rebuildTrackTags(db, touchedTis);
      } catch {
        /* 标签重建失败不影响校对本身 */
      }
    }
  }
}

/* ------------------------------ 声纹 ------------------------------ */

/** 一次识曲的归一结果：不管是 ACRCloud/AcoustID 还是两段式指纹，调用方只认这个形状 */
export interface AudioRecognition {
  title: string;
  artists: string;
  album: string;
  /** 网易云歌曲 id（两段式指纹给得出；ACRCloud/AcoustID 给不出，留空） */
  neteaseId: string;
  coverUrl: string;
  via: 'acr' | 'local-fp' | 'stream-fp';
}

/**
 * 音频识曲（三档合一，全程吞异常，返回 null = 认不出来）：
 *   ① 本地音频 + ACRCloud/AcoustID（recognize.ts，需要配 key）
 *   ② 本地音频 + 网易云指纹 / Shazam 两段式（recognize/recognizeService.ts，无需 key）
 *   ③ **解析出的音源直链** + 同一套两段式（ffmpeg 直接读 URL 抽中段 8s）—— B 站行基本走这条
 *
 * 两个职责：搜索全失败时的兜底（唯一不看写法：假名/谚文/搬运标题）与并列候选的仲裁。
 */
export async function recognizeByAudio(db: Db, ti: number, duration: number): Promise<AudioRecognition | null> {
  const audio = audioFileForTrack(db, ti);
  // ① ACRCloud / AcoustID
  if (audio) {
    try {
      const rec = await recognizeFile(audio.file);
      if (rec && rec.title) {
        return { title: rec.title, artists: rec.artists, album: rec.album, neteaseId: '', coverUrl: '', via: 'acr' };
      }
    } catch {
      /* 换下一档 */
    }
  }
  // ②③ 两段式指纹：本地文件优先，没有再解析音源直链（B 站曲目没有本地文件，只能走直链）
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    let source = audio?.file || '';
    let via: AudioRecognition['via'] = 'local-fp';
    if (!source) {
      const info = await ensureStream(db, ti, false, { signal: ctrl.signal });
      source = (info && info.url) || '';
      via = 'stream-fp';
    }
    if (!source) return null;
    const rec = await recognizeSourceHybrid({
      filePath: source,
      sessionId: `calibrate-${ti}`,
      offsetSec: duration && duration > 30 ? Math.round(duration * 0.3) : null,
      allowFallback: proxyReady(),
      signal: ctrl.signal,
    });
    const title = String(rec?.track?.title || '').trim();
    if (!rec?.matched || !title) return null;
    const artists = Array.isArray(rec.track?.artists)
      ? rec.track!.artists.join(', ')
      : String(rec?.track?.artist || '');
    return {
      title,
      artists,
      album: String(rec.track?.album || ''),
      neteaseId: String(rec.track?.neteaseId || ''),
      coverUrl: String(rec.track?.coverUrl || ''),
      via,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 识曲结果 → 一条可写库的命中。
 *
 * 关键补强（2026-12-13）：识曲只负责回答「这段录音是谁」，**平台字段（专辑 / 封面 / 平台 id）
 * 还得回平台拿**。旧实现把识曲结果硬塞成 `{source:'netease', id:''}`，于是后面按 id 取封面
 * 永远拿空串 —— 识曲救回来的行艺人对了、封面还是视频缩略图。这里用识曲给出的
 * **干净曲名 + 艺人**再搜一次（脏标题搜不到的歌，干净标题通常一次就中），把 id/封面/专辑补齐。
 */
export async function recognizedToHit(
  rec: AudioRecognition,
  row: { ti: number; artist?: string; duration?: number },
  search: (q: string, limit: number) => Promise<OnlineHit[]>,
  coverOf: (id: string) => Promise<string | null>
): Promise<OnlineHit> {
  const hit: OnlineHit = {
    source: rec.neteaseId ? 'netease' : 'qq',
    id: rec.neteaseId || '',
    title: rec.title,
    artist: rec.artists || String(row.artist || '').trim(),
    album: rec.album || '',
    duration: Number(row.duration || 0),
    cover: rec.coverUrl || '',
  };
  if (hit.id && hit.cover) return hit;
  try {
    const q = `${hit.title} ${primaryArtist(hit.artist)}`.trim();
    let hits: OnlineHit[] = [];
    try {
      hits = await search(q, 5);
    } catch {
      hits = await searchQQ(q, 5);
    }
    const j = judgeHits({ title: hit.title, artist: hit.artist, duration: hit.duration, artistOk: true }, hits);
    if (j) {
      if (!hit.id) {
        hit.id = j.hit.id;
        hit.source = j.hit.source;
      }
      hit.album = hit.album || j.hit.album;
      hit.cover = hit.cover || j.hit.cover;
      if (!hit.cover && j.hit.source === 'netease' && j.hit.id) hit.cover = (await coverOf(j.hit.id)) || '';
    }
  } catch {
    /* 补平台字段失败就保持识曲给的那份：艺人/曲名已经是对的，只是没有封面 */
  }
  return hit;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

