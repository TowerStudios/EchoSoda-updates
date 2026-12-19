-- 汽水音乐 UI 数据服务 · 自有库结构（与本机 EchoRadio 无任何文件耦合）
-- 说明：ti 是从原型继承下来的「曲目稳定下标」，前端所有列表/历史/喜欢都用它做引用。

CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tracks (
  ti         INTEGER PRIMARY KEY,
  id         TEXT    NOT NULL DEFAULT '',
  title      TEXT    NOT NULL,
  artist     TEXT    NOT NULL,
  album      TEXT    NOT NULL DEFAULT '',
  duration   INTEGER NOT NULL DEFAULT 200,
  cover      TEXT    NOT NULL DEFAULT '',
  hue        INTEGER NOT NULL DEFAULT 0,
  tags_json  TEXT    NOT NULL DEFAULT '[]',
  hist_only  INTEGER NOT NULL DEFAULT 0,
  stream_url TEXT,
  -- 本地导入的曲目在这里记绝对路径（音源走 /api/local-audio/:ti 从磁盘读，不进库）
  local_path TEXT,
  -- 清洗元数据（增量补丁 边界 1）：title/artist 是 displayTitle（原样给用户看），
  -- 这两列是剥掉 Hi-Res/无损/4K/MV/官方/搬运 等噪音后的标准曲名与主艺人，只用于在线匹配。
  clean_title  TEXT NOT NULL DEFAULT '',
  clean_artist TEXT NOT NULL DEFAULT '',
  -- 「纯伴奏」版本标记（规格书 v2 第一节）：导入/入库时按平台印记判定，寻源时据此硬剔除/加权
  is_instrumental INTEGER NOT NULL DEFAULT 0,
  -- 曲目语种（zh/en/ja/ko/instrumental/other，由 langdet.ts 判定）。
  -- 歌单列表、智能拆解、语种校对只读这一列，前端不再自己按字符集猜；
  -- language_src='user' 表示用户在校对窗口手改过，回填与重判都不会覆盖。
  language      TEXT NOT NULL DEFAULT '',
  language_src  TEXT NOT NULL DEFAULT '',
  -- B 站收藏夹导入：title/artist 洗成「曲名 / 艺人」，原始投稿标题留在这里（可追溯、可重洗）
  raw_title     TEXT NOT NULL DEFAULT '',
  -- 艺人字段的可信度来源（写入方：bilimeta.cleanBiliTrack / calibrate / importer）：
  --   title=从投稿标题里切出来的（可信）· uploader=UP 主或搬运号兜底（多半不是艺人）
  --   unknown=什么都没切出来（占位「未知艺人」）· platform=校对时由网易云/QQ 权威元数据写入
  --   seed=种子/迁库直接带的（没有来源信息）
  -- 校对据此决定「要不要把艺人塞进搜索词」；界面 / Agent 简报据此标「艺人待确认」。
  artist_src    TEXT NOT NULL DEFAULT ''
);

-- 索引在 db.ts migrate() 里建（老库要先 ALTER 补列，schema.sql 阶段建会报 no such column）

CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
CREATE INDEX IF NOT EXISTS idx_tracks_album  ON tracks(album);

CREATE TABLE IF NOT EXISTS playlists (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  title       TEXT    NOT NULL,
  source      TEXT    NOT NULL DEFAULT 'local',
  description TEXT    NOT NULL DEFAULT '',
  tags_json   TEXT    NOT NULL DEFAULT '[]',
  plays       INTEGER NOT NULL DEFAULT 0,
  owner       TEXT    NOT NULL DEFAULT 'Mark',
  cover       TEXT    NOT NULL DEFAULT '',
  sort_index  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 允许同一首歌在一个歌单里出现多次（真实歌单里就是有重复），所以按 position 主键
CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  ti          INTEGER NOT NULL,
  added_at    TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  PRIMARY KEY (playlist_id, position)
);

CREATE INDEX IF NOT EXISTS idx_playlist_tracks_ti ON playlist_tracks(ti);

-- 外部导入歌单的「上游身份」：同一个网易云 / QQ / B 站收藏夹 / 本地文件夹反复导入时，
-- 认领同一张本地歌单并进去，而不是新建一张重名的、内容还跟原来部分重复的歌单。
CREATE TABLE IF NOT EXISTS playlist_origin (
  playlist_id    INTEGER PRIMARY KEY,
  source         TEXT NOT NULL,
  ext_id         TEXT NOT NULL,
  title          TEXT NOT NULL DEFAULT '',
  last_import_at TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_playlist_origin_ext ON playlist_origin(source, ext_id);

-- 用户从歌单里移出/删掉的曲目（墓碑）。重新导入上游歌单时按它跳过，
-- 免得「用户明确去掉了的歌」又被加回来；想找回就调 /api/playlists/:id/removals/restore。
CREATE TABLE IF NOT EXISTS playlist_removals (
  playlist_id INTEGER NOT NULL,
  song_key    TEXT    NOT NULL,
  ext_id      TEXT    NOT NULL DEFAULT '',
  ti          INTEGER,
  title       TEXT    NOT NULL DEFAULT '',
  artist      TEXT    NOT NULL DEFAULT '',
  removed_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  PRIMARY KEY (playlist_id, song_key)
);

-- 五维标签（语种 · 风格 · 场景 · 情感 · 主题）：见 tagdim.ts。
-- 一首歌在一维上可以有多个值（`纯音乐` 同时是语种·纯音乐 + 风格·器乐），所以按 (ti,dim,value) 唯一。
-- src 记证据来源：lang=语种判定 / tag=歌单或曲目标签 / rule=标题词表 / artist=艺人流派先验 /
-- behavior=播放时段行为（只在统计时现算，不落这张表）/ user=用户手打（重建不覆盖）。
CREATE TABLE IF NOT EXISTS track_tags (
  ti         INTEGER NOT NULL,
  dim        TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  label      TEXT    NOT NULL DEFAULT '',
  src        TEXT    NOT NULL DEFAULT 'rule',
  updated_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  PRIMARY KEY (ti, dim, value)
);
CREATE INDEX IF NOT EXISTS idx_track_tags_dim ON track_tags(dim, value);

CREATE TABLE IF NOT EXISTS likes (
  ti         INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS play_history (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ti        INTEGER NOT NULL,
  trigger   TEXT    NOT NULL DEFAULT 'ai_recommended',
  played_at TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_history_played ON play_history(played_at DESC);

CREATE TABLE IF NOT EXISTS daily (
  date        TEXT PRIMARY KEY,
  mode_label  TEXT NOT NULL DEFAULT '',
  tracks_json TEXT NOT NULL DEFAULT '[]'
);

CREATE TABLE IF NOT EXISTS profile (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  tags_json        TEXT    NOT NULL DEFAULT '[]',
  description      TEXT    NOT NULL DEFAULT '',
  top_artists_json TEXT    NOT NULL DEFAULT '[]',
  diversity        INTEGER NOT NULL DEFAULT 0
);

-- 音源解析缓存：B 站直链约 2 小时过期，过期就重新解析。
-- failed_reason 非空表示这条曲目解析失败（搜索没命中/接口反爬），隔 6 小时再试。
CREATE TABLE IF NOT EXISTS audio_cache (
  ti            INTEGER PRIMARY KEY,
  bvid          TEXT,
  cid           INTEGER,
  stream_url    TEXT,
  quality       TEXT,
  expires_at    TEXT,
  failed_reason TEXT,
  source        TEXT,
  source_id     TEXT,
  -- 解析规则版本（规格书 v2 2.3）：旧规则解析出来的直链一律当脏缓存，重新解析
  resolver_version INTEGER NOT NULL DEFAULT 0,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 5GB 音频缓存池的索引（文件在 data/audio-cache/，库里只记路径与大小）。
-- 命中就直接走磁盘 + Range：0 流量、0ms 起播；溢出（>=5GB）时停止写入新的，等用户清理。
CREATE TABLE IF NOT EXISTS audio_blobs (
  ti        INTEGER PRIMARY KEY,
  file      TEXT    NOT NULL,
  size      INTEGER NOT NULL DEFAULT 0,
  source    TEXT    NOT NULL DEFAULT '',
  quality   TEXT    NOT NULL DEFAULT '',
  mime      TEXT    NOT NULL DEFAULT 'audio/mp4',
  url       TEXT    NOT NULL DEFAULT '',
  -- 落盘时用的解析规则版本：规则升版后，旧版本抓下来的音频体可能是错的版本（八音盒 / 翻奏），
  -- 与 audio_cache.resolver_version 同一口径，一起作废重解析。
  resolver_version INTEGER NOT NULL DEFAULT 0,
  cached_at TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- B 站直链锁定（增量补丁 P1）：用户意图的持久化，和 audio_cache（解析结果）分开。
-- locked=1 时播放只认 bvid，绝不拿歌名重搜；只有用户主动换源或原视频失效才回退。
CREATE TABLE IF NOT EXISTS source_lock (
  ti          INTEGER PRIMARY KEY,
  locked      INTEGER NOT NULL DEFAULT 0,
  source_type TEXT    NOT NULL DEFAULT 'bilibili',
  bvid        TEXT,
  cid         INTEGER,
  created_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime'))
);

-- 本地音乐目录索引（不写死路径：roots 存 meta 表）。只索引、不入库，
-- 搜索时本地文件与曲库一起先返回，点击播放时才按路径入库。
CREATE TABLE IF NOT EXISTS local_index (
  path      TEXT PRIMARY KEY,
  title     TEXT NOT NULL,
  artist    TEXT NOT NULL,
  album     TEXT NOT NULL DEFAULT '',
  duration  INTEGER NOT NULL DEFAULT 0,
  size      INTEGER NOT NULL DEFAULT 0,
  mtime_ms  INTEGER NOT NULL DEFAULT 0,
  -- P0「本地绝对优先」用的归一列（曲名 + 主艺人双命中），老库由 hydrateNorms 按需补算
  norm_title  TEXT NOT NULL DEFAULT '',
  norm_artist TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_local_index_title ON local_index(title);
CREATE INDEX IF NOT EXISTS idx_local_index_artist ON local_index(artist);
CREATE INDEX IF NOT EXISTS idx_local_index_album ON local_index(album);
-- 同上：norm_* 索引由 migrate() 负责

-- 校对账本（见 calibration-ledger.ts）：决定「这一行还要不要联网再核对一次」。
-- 主键是**内容身份**而不是 ti —— importer --seed 会 wipe 并重排 ti，按 ti 记的账会挂到别的歌上。
-- key_kind：bvid（上游视频 id）/ clean_pair（归一后曲名+主艺人）/ title_only（只剩曲名）
-- status：matched 命中并写库 / unmatched 没匹配上（等退避）/ conflict 并列候选待仲裁 / user 用户手改（永不覆盖）
-- engine：写入时的判定口径版本（CAL_ENGINE）；低于当前的记录会被当作「待重跑」。
CREATE TABLE IF NOT EXISTS track_calibration (
  key_kind    TEXT    NOT NULL,
  id_key      TEXT    NOT NULL,
  ti          INTEGER,
  status      TEXT    NOT NULL DEFAULT 'unmatched',
  engine      INTEGER NOT NULL DEFAULT 0,
  hit_source  TEXT    NOT NULL DEFAULT '',
  hit_id      TEXT    NOT NULL DEFAULT '',
  hit_title   TEXT    NOT NULL DEFAULT '',
  hit_artist  TEXT    NOT NULL DEFAULT '',
  hit_album   TEXT    NOT NULL DEFAULT '',
  tier        TEXT    NOT NULL DEFAULT '',
  query       TEXT    NOT NULL DEFAULT '',
  dur_diff    INTEGER NOT NULL DEFAULT -1,
  tries       INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  updated_at  TEXT    NOT NULL DEFAULT (datetime('now', 'localtime')),
  PRIMARY KEY (key_kind, id_key)
);
CREATE INDEX IF NOT EXISTS idx_track_cal_status ON track_calibration(status, engine);
CREATE INDEX IF NOT EXISTS idx_track_cal_ti ON track_calibration(ti);

-- ---------------------------------------------------------------------------
-- 歌曲表 / 歌手表（2026-12-15）
--
--   tracks   = 一份「可播放的曲目行」：ti 被歌单 / 历史 / 喜欢 / 队列 / 音源缓存引用，一行对应一次导入
--   songs    = 歌曲本体：同一首歌只有一行（`tracks.song_id` 指同一行 = 同一首，去重看它就够）
--   artists  = 歌手本体：一位歌手一行（`name_key` = artistKeyOf(name) 归一，BIGBANG / BIGBANG (빅뱅) 同一位）
--   song_artists = 歌曲 ↔ 歌手的全部关系（合作曲 `A / B` 是两位歌手，`pos=0` 是主艺人）
--
-- 三者由 catalog.ts 的 ensureSongCatalog() 维护（tracks 指纹变了才整表重算），
-- `/api/library/duplicates` 直接按 `tracks.song_id` 归组。
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS artists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  name_key   TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS songs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT NOT NULL,
  title_key  TEXT NOT NULL,
  artist_id  INTEGER NOT NULL REFERENCES artists(id),
  artist_key TEXT NOT NULL DEFAULT '',
  album      TEXT NOT NULL DEFAULT '',
  duration   INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_songs_key ON songs(title_key, artist_key);
CREATE INDEX IF NOT EXISTS idx_songs_artist ON songs(artist_id);

CREATE TABLE IF NOT EXISTS song_artists (
  song_id   INTEGER NOT NULL,
  artist_id INTEGER NOT NULL,
  pos       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (song_id, artist_id)
);
CREATE INDEX IF NOT EXISTS idx_song_artists_artist ON song_artists(artist_id);

-- ---------------------------------------------------------------------------
-- 听歌模式（常用 8 + 探索 12）按天缓存：网易云主题歌单 → 曲库，见 modes.ts
--   key        = 前端 demo-mode.ts 里的模式 key（familiar / kpop / …）
--   date       = YYYY-MM-DD：换一天就是新的一批（「每天可以都不一样」）
--   tracks_json= [{ ti, why }]，why 写来源歌单名
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mode_mixes (
  key         TEXT NOT NULL,
  date        TEXT NOT NULL,
  name        TEXT NOT NULL DEFAULT '',
  title       TEXT NOT NULL DEFAULT '',
  source      TEXT NOT NULL DEFAULT '',
  tracks_json TEXT NOT NULL DEFAULT '[]',
  built_at    TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (key, date)
);
