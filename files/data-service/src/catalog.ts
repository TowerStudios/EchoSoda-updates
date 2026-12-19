/**
 * 歌曲表 / 歌手表的维护（artists · songs · song_artists）。
 *
 * 为什么要这三张表：
 *   - `tracks` 是「一次导入留下的可播放行」，ti 被歌单 / 历史 / 喜欢 / 队列 / 音源缓存引用；
 *     同一首歌被网易云歌单和 B 站收藏夹各导入一遍，就有两行 tracks —— 以前只能按
 *     「清洗曲名 + 清洗艺人 + 时长」现算，去重规则散在 dedupe.ts 里。
 *   - `songs` 是**歌曲本体**：同一首歌只有一行；`tracks.song_id` 指向同一行 = 同一首。
 *     去重就是 `SELECT song_id FROM tracks GROUP BY song_id HAVING COUNT(*) > 1`。
 *   - `artists` 是**歌手本体**（一人一行，`name_key` = artistKeyOf(name) 归一）——
 *     它跟「歌手页上的歌」不是一回事：页面上那列是歌曲（平台目录 / 本地曲库的 ti），
 *     歌手表只存歌手这个实体本身；`song_artists` 才是 歌曲↔歌手 的关联
 *     （合作曲 `A / B` 是两位歌手，`pos=0` 是主艺人 = `songs.artist_id`）。
 *
 * 维护方式：ensureSongCatalog(db) 先比一下 tracks 的指纹（行数 / ti 和 / 标题·艺人·时长·专辑
 * 的长度加权和），变了才整表重算 —— 855 行也就几毫秒。任何改 tracks 的路径
 * （导入、校对、合并、手改）之后下一次 bootstrap 会自动对齐。
 */
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { artistKeyOf } from './clean.ts';
import { artistList, cleanTitle, normArtist, normForMatch, primaryArtist, stripTrailingTranslationParen } from './match.ts';

export interface CatalogSyncResult {
  rebuilt: boolean;
  artists: number;
  songs: number;
  linked: number;
}

const SIG_KEY = 'song_catalog_sig';

/** tracks 的指纹（轻量聚合，逐行扫 855 行，几百微秒） */
function tracksFingerprint(db: Db): string {
  const r = db
    .prepare(
      `SELECT count(*) AS c, coalesce(max(ti), -1) AS m,
              coalesce(sum(length(title) * (ti + 1)), 0) AS lt,
              coalesce(sum(length(artist) * (ti + 1)), 0) AS la,
              coalesce(sum(duration * (ti + 1)), 0) AS ld,
              coalesce(sum(length(coalesce(album, '')) * (ti + 1)), 0) AS lb
         FROM tracks`
    )
    .get() as Record<string, number>;
  return `${r.c}|${r.m}|${r.lt}|${r.la}|${r.ld}|${r.lb}`;
}

/** 歌曲的归一键：cleanTitle 去括号补充说明后 normForMatch；艺人是 clean_artist 的主艺人 norm */
function songKeys(title: string, cleanT: string, artist: string, cleanA: string): { titleKey: string; artistKey: string } {
  const t = cleanTitle(cleanT || title) || cleanTitle(title) || title;
  const a = cleanA || artist;
  return {
    titleKey: normForMatch(t),
    artistKey: normArtist(stripTrailingTranslationParen(primaryArtist(a))) || String(a || '').trim().toLowerCase(),
  };
}

/** 全量重算 artists / songs / song_artists，并把 tracks.song_id 写回去 */
export function rebuildSongCatalog(db: Db): CatalogSyncResult {
  const rows = db
    .prepare(
      `SELECT ti, title, artist, clean_title, clean_artist, album, duration FROM tracks ORDER BY ti`
    )
    .all() as unknown as Array<{
    ti: number;
    title: string;
    artist: string;
    clean_title: string;
    clean_artist: string;
    album: string;
    duration: number;
  }>;

  // 歌手展示名：同一 name_key 下出现最多的写法赢（并列取更短、更干净的那个）
  const spellings = new Map<string, Map<string, number>>();
  for (const r of rows) {
    const parts = artistList(r.artist);
    for (const p of parts.length ? parts : [r.artist]) {
      const nm = String(p || '').trim();
      if (!nm) continue;
      const nk = artistKeyOf(nm) || nm.toLowerCase();
      let m = spellings.get(nk);
      if (!m) {
        m = new Map();
        spellings.set(nk, m);
      }
      m.set(nm, (m.get(nm) || 0) + 1);
    }
  }
  const displayName = new Map<string, string>();
  for (const [nk, m] of spellings) {
    displayName.set(
      nk,
      [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || (a[0] < b[0] ? -1 : 1))[0][0]
    );
  }

  let linked = 0;
  tx(db, () => {
    db.exec(`DELETE FROM song_artists; DELETE FROM songs; DELETE FROM artists;`);
    const insArtist = db.prepare(`INSERT INTO artists (name, name_key) VALUES (?, ?)`);
    const getArtist = db.prepare(`SELECT id FROM artists WHERE name_key = ?`);
    const insSong = db.prepare(
      `INSERT INTO songs (title, title_key, artist_id, artist_key, album, duration) VALUES (?, ?, ?, ?, ?, ?)`
    );
    const insRel = db.prepare(`INSERT OR IGNORE INTO song_artists (song_id, artist_id, pos) VALUES (?, ?, ?)`);
    const setSong = db.prepare(`UPDATE tracks SET song_id = ? WHERE ti = ?`);

    /** 已有歌（title_key|artist_key → 若干行，按时长差 ≤8s 认同一首） */
    const buckets = new Map<string, Array<{ id: number; duration: number }>>();

    for (const r of rows) {
      const parts = (artistList(r.artist).length ? artistList(r.artist) : [r.artist]).map((x) => String(x || '').trim()).filter(Boolean);
      const artistIds: number[] = [];
      for (const nm of parts) {
        const nk = artistKeyOf(nm) || nm.toLowerCase();
        let row = getArtist.get(nk) as { id: number } | undefined;
        if (!row) {
          const info = insArtist.run(displayName.get(nk) || nm, nk);
          row = { id: Number(info.lastInsertRowid) };
        }
        if (!artistIds.includes(row.id)) artistIds.push(row.id);
      }
      if (!artistIds.length) continue; // 没有艺人名的行不建歌（保持原样，song_id 留空）
      const primaryId = artistIds[0];

      const { titleKey, artistKey } = songKeys(r.title, r.clean_title, r.artist, r.clean_artist);
      const bucketKey = `${titleKey}|${artistKey}`;
      const bucket = buckets.get(bucketKey) || [];
      const dur = Number(r.duration) || 0;
      let song = bucket.find((x) => !x.duration || !dur || Math.abs(x.duration - dur) <= 8);
      if (!song) {
        const info = insSong.run(r.title, titleKey, primaryId, artistKey, r.album || '', dur);
        song = { id: Number(info.lastInsertRowid), duration: dur };
        bucket.push(song);
        buckets.set(bucketKey, bucket);
      }
      artistIds.forEach((aid, i) => insRel.run(song.id, aid, i));
      setSong.run(song.id, r.ti);
      linked += 1;
    }

    db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      SIG_KEY,
      tracksFingerprint(db)
    );
  });

  const counts = db
    .prepare(`SELECT (SELECT COUNT(*) FROM artists) AS a, (SELECT COUNT(*) FROM songs) AS s`)
    .get() as { a: number; s: number };
  return { rebuilt: true, artists: counts.a, songs: counts.s, linked };
}

/** 指纹没变就什么都不做；变了就整表重算。任何读曲库的入口先调它。 */
export function ensureSongCatalog(db: Db, force = false): CatalogSyncResult {
  const prev = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(SIG_KEY) as { value?: string } | undefined)?.value;
  if (!force && prev === tracksFingerprint(db)) {
    const counts = db
      .prepare(`SELECT (SELECT COUNT(*) FROM artists) AS a, (SELECT COUNT(*) FROM songs) AS s`)
      .get() as { a: number; s: number };
    return { rebuilt: false, artists: counts.a, songs: counts.s, linked: 0 };
  }
  return rebuildSongCatalog(db);
}

/** 同一首歌被导入多次时：song_id 相同的 tracks 行（去重用） */
export function duplicateSongGroups(db: Db): Array<{ songId: number; title: string; artist: string; tis: number[] }> {
  const rows = db
    .prepare(
      `SELECT s.id AS songId, s.title AS title, ar.name AS artist, GROUP_CONCAT(t.ti, ',') AS tis
         FROM tracks t
         JOIN songs s ON s.id = t.song_id
         JOIN artists ar ON ar.id = s.artist_id
        WHERE t.song_id IS NOT NULL
        GROUP BY s.id
       HAVING COUNT(*) > 1
        ORDER BY COUNT(*) DESC, s.id`
    )
    .all() as unknown as Array<{ songId: number; title: string; artist: string; tis: string }>;
  return rows.map((r) => ({
    songId: r.songId,
    title: r.title,
    artist: r.artist,
    tis: String(r.tis)
      .split(',')
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n)),
  }));
}
