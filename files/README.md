# EchoSoda

「汽水音乐 PC 主界面」的 React 重写版 + 一个完全独立的数据服务。
和 `D:\EchoRadio` **只共享数据、不共享文件**：运行时不引用 EchoRadio 的任何代码、配置或资源目录，数据通过 HTTP API 提供。

```
D:\EchoSoda
├─ data-service\        独立数据项目：SQLite 音乐库 + HTTP API（零运行时依赖）
│  ├─ src\              db / repo / http / server / importer / selftest
│  ├─ seed\library.json 随项目自带的库快照（离线可用）
│  └─ data\library.db   本服务自己的库文件（git 忽略）
├─ web\                 独立前端项目：Vite + React 18 + TypeScript
│  ├─ src\api\          契约类型 + fetch 客户端（只认 HTTP）
│  ├─ src\store\        全局状态与动作（useSyncExternalStore，无第三方状态库）
│  ├─ src\layout\       侧栏 / 顶栏 / 播放条 / 批量条 / 覆盖层
│  ├─ src\pages\        各页面
│  ├─ src\components\   MusicTable / Card / PlaylistHeader / icons（原型 SVG 抽出）
│  ├─ src\styles\       proto-core.css + proto-r4.css（原型的完整设计系统）
│  └─ CONVENTIONS.md    迁移约定（给后续开发者/代理看）
└─ tools\               一次性提取脚本（图标、页面占位）+ 一键 dev
```

## 跑起来

需要 Node ≥ 22.6（用到内置 `node:sqlite` 与 TS 类型擦除，无需编译步骤）。

**方式 A · 单端口（日常用这个，一个地址）**

```bash
cd D:\EchoSoda
pnpm install --dir data-service && pnpm install --dir web   # 首次
pnpm run serve            # 首次会自动导库 + 构建前端，然后开 http://127.0.0.1:7311/
```

数据服务同时托管前端构建产物，接口与页面同源，不需要第二个进程。

**方式 B · 开发模式（改代码热更新）**

```bash
cd D:\EchoSoda
pnpm run dev              # 数据服务 7311 + vite dev 5273
# 浏览器开 http://127.0.0.1:5273/（dev server 只绑回环地址，不接受局域网访问）
```

**方式 C · 启动器（带自更新落地，发给别人用这个）**

```bash
pnpm start                # = node tools/start.mjs，单端口 7311，由外层进程看护
```

`tools/start.mjs` 比 `tools/serve.mjs` 多一层：它盯着 `.update/pending.json`，一旦有下载好的新版本就
停服务 → 备份旧文件 → 搬新文件 → 起服务 → 探 `/api/health`，起不来整批回滚。
出包与发版流程见 [`docs/发布与热更新.md`](docs/发布与热更新.md)：

```bash
pnpm exe                    # = node tools/release.mjs --base <GitHub 通道> + node tools/make-exe.mjs
# → .release/EchoSoda-<版本>.exe（39 MiB 单文件，发给别人只发这一个）

pnpm publish:channel        # 把 .release/channel 推到 GitHub 通道仓库（GitHub Pages 直接对外伺服）
pnpm check:channel          # 逐个文件核对线上 sha256（更新能不能装成的唯一真凭据）
```

更新通道现在是 `https://towerstudios.github.io/EchoSoda-updates`（公开仓库
[`TowerStudios/EchoSoda-updates`](https://github.com/TowerStudios/EchoSoda-updates)，只放构建产物）。
对方装上 exe 之后，设置 → 应用更新点一下就能升到你最新推上去的版本。

**数据怎么来（二选一）**

```bash
cd D:\EchoSoda\data-service
node src/importer.ts --seed        # 用自带快照 seed/library.json
node src/importer.ts --echoradio   # 从本机 EchoRadio 的 state.db 只读导入（共享数据）
```

**连不上的时候**：页面会显示原因、启动命令，并按退避自动重试（1.2s→15s），数据服务恢复后**无需刷新**自动回到界面；不会再出现「整个壳子空白」的状态。

> 本机 `npx` / `npm run` 会报 `Class extends value undefined`（npm 自身的已知问题），
> 所以脚本里统一用 `node .\node_modules\...\bin\xxx` 直接调二进制；`pnpm run <script>` 正常。

## 数据流

```
SQLite(library.db) ──repo 读模型──▶ HTTP API ──fetch──▶ React store ──▶ 页面组件
        ▲                              │
        └── importer(seed / EchoRadio) ┘
```

- 唯一事实源在数据服务的 SQLite 里，前端不缓存写入。
- **库文件瘦身（防膨胀）**：启动时自动维护——播放历史只留最近 500 条（事件流，写一条清一条尾巴）；
  平台元数据缓存（`meta` 的 `pi:*`）只留 7 天；失败且过期的音源缓存 7 天后清掉；`PRAGMA wal_checkpoint(TRUNCATE)`
  收 WAL。封面磁盘缓存（`.cache/img`）最多 1500 张 / 400MB，超了按最旧先删。
- 前端启动只打一次 `GET /api/bootstrap`（整包：曲库 / 歌单 / 艺人 / 专辑 / 历史 / 每日推荐 / 红心 / 画像）。
- 写操作（红心、播放历史、歌单增删改）走对应 `POST/PATCH/DELETE`，成功后 `app.refresh()` 重新拉整包。
- 封面走 `GET /api/img?u=…` 由数据服务反代 + 磁盘缓存（B 站/网易图床直连在部分网络下会失败）。

### HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 存活检查 |
| GET | `/api/bootstrap` | 前端启动整包 |
| GET | `/api/tracks?q=&offset=&limit=` | 曲库查询 |
| GET | `/api/tracks/:ti` | 单曲 |
| GET | `/api/playlists`、`/api/playlists/:id` | 歌单 |
| POST/PATCH/DELETE | `/api/playlists`、`/api/playlists/:id` | 建 / 改名 / 删 |
| POST | `/api/playlists/:id/tracks` | 加曲（`{ti}`） |
| DELETE | `/api/playlists/:id/tracks/:position` | 按位置删曲并重排 |
| PUT | `/api/playlists/:id/tracks` | 整表重排（`{list:[ti…]}`） |
| GET/POST | `/api/likes`、`DELETE /api/likes/:ti` | 红心 |
| GET/POST/DELETE | `/api/history` | 播放历史（写入后自动重建「最近播放」歌单） |
| GET | `/api/artists`、`/api/albums` | 聚合索引 |
| GET | `/api/search?q=` | 搜索（曲目 / 艺人 / 专辑 / 歌单） |
| GET | `/api/search/web?q=&limit=` | 联网搜索：网易云 + QQ 音乐聚合（独立超时，单源失败不影响另一源与本地搜索；已在库的命中带 `ti`） |
| POST | `/api/search/web/add` | 把一条联网命中写进曲库（按「曲名 + 艺人」去重，返回 `{ti, existed}`；播放走既有 B 站音源管线） |
| POST | `/api/search/web/add-batch` | 批量入库（歌手页 / 专辑页「播放全部」）：body `{hits:[…]}` → `{ok, items:[{ti, existed}]}`（≤200 条，逐条走同一去重口径） |
| GET | `/api/artist/info?name=` | 艺人真实信息 + **平台目录**：头像 / 简介 / `songCount`(musicSize) / `albumCount`(albumSize) / `songs`(hotSongs ≤50，带本地 `ti` 标注) / `albums`(hotAlbums ≤30) |
| GET | `/api/album/info?name=&artist=` 或 `?id=` | 专辑真实信息 + **平台完整曲目表**：发行时间 / 简介 / 封面 / `songs`(网易云 `/api/v1/album/<id>`，QQ 兜底无曲目表) |
| GET | `/api/lyric/search?q=&artist=&dur=` | 平台歌词（网易云 song/lyric 优先，QQ fcg_query_lyric_new 兜底，LRC 明文） |
| POST | `/api/covers/backfill` | 手动触发封面回填（把无封面/B 站图床换成主流平台封面；启动时也会后台自动跑） |
| GET/PUT | `/api/fs/roots` | 本地搜索索引目录（不写死）：查 / 设 roots（PUT 后自动后台重建索引） |
| POST | `/api/fs/index` | 手动重建本地目录索引（增量：mtime 未变不重读标签） |
| POST | `/api/fs/import-file` | 本地索引命中后单文件入库（按 `local_path` 去重，返回 `{ti, existed}`） |
| GET | `/api/daily`、`/api/profile` | 每日推荐 / 画像（日推跳过 `play_history` 里听过的） |
| GET | `/api/modes` | 听歌模式：20 个模式（常用 8 + 探索 12）当天已生成的混排（只读缓存，不联网） |
| GET | `/api/modes/:key` | 某个模式的当天混排：没有就现场从网易云主题歌单取歌入库（按 `key+date` 缓存，每天换一批） |
| POST | `/api/modes/:key/refresh` | 强制重刷某个模式的混排 |
| GET | `/api/img?u=` | 封面反代（带磁盘缓存） |
| GET | `/api/lyric?u=` | 歌词反代（仅 lrclib.net） |
| GET | `/api/audio/:ti` | **真音源**：B 站 DASH 音频流代理（支持 Range / seek） |
| GET | `/api/audio-proxy?bvid=&cid=` | 已知 bvid/cid 的直连代理（对齐原型 serve.py 的同名接口） |
| GET | `/api/audio-url?bvid=&cid=` | 只解析地址不代理（返回 quality / expiresAt） |
| GET | `/api/tracks/:ti/stat` | 曲目真实统计（点赞/评论/播放/收藏/投币/分享） |
| GET | `/api/bs/ping` | B 站直连口探活（对齐 serve.py `/api/bs/ping`） |
| GET | `/api/bs/cid?bvid=` | cid + 真实统计 + 标题/UP 主（对齐 `/api/bs/cid`） |
| GET | `/api/bs/qr?u=` | 把 B 站给的登录页 URL 画成二维码 SVG（只放行 B 站域名） |
| GET | `/api/bs/login/qrcode`、`/poll?key=`、`/status` | 扫码登录：取码 / 轮询 / 账号态 |
| POST | `/api/bs/login/logout` | 清 cookie |
| POST | `/api/bilibili/search` | 按关键词搜视频候选（bvid/标题/UP 主/时长/播放/点赞） |
| GET | `/api/audio/:ti/info` | 音源状态：`{available, bvid, cid, quality, source, expiresAt}`（source = bili / netease / qq） |
| POST | `/api/audio/:ti/refresh` | 强制重新解析音源（直链约 2 小时过期） |

**搜索源**：搜索页以**本地优先** —— ①本地音乐目录索引（`local_index` 表，roots 可配：设置页或
`PUT /api/fs/roots`，env `ECHOSODA_MUSIC_DIRS` 作启动默认，不写死路径；启动时后台增量建索引，
SQL 查询毫秒级，点播放才按路径入库）②项目曲库 SQLite ③联网（网易云 `music.163.com/api/search/get/web`
与 QQ `c.y.qq.com/soso/fcgi-bin/client_search_cp` 聚合）依次排在「单曲」组。联网命中点播放 = 先入库
（去重）再走 B 站音源管线；本地文件命中点播放 = 单文件入库后走本地音源（`/api/local-audio/:ti`）。
封面：网易云入库时按歌曲 id 解析，QQ 直接用 `y.gtimg.cn` 图床，统一经 `/api/img` 反代；
**一律不用 B 站封面**，库里原有的 B 站图床封面由启动时的后台回填任务换成主流平台封面。

**歌手 / 专辑 / 歌词**：歌手页与专辑页收录的是**艺人 / 专辑本身在平台上的作品**（不是导入歌单里碰巧带到的那几首）：
`GET /api/artist/info` 给网易云 hotSongs（最多 50 首）+ hotAlbums（最多 30 张）+ musicSize/albumSize；
`GET /api/album/info`（`?name=&artist=` 或 `?id=<网易云专辑 id>`）给专辑完整曲目表（网易云 `/api/v1/album/<id>`，
QQ 兜底只有元数据）。目录行带 `ti` = 本地曲库已有，前端直接播本地行并标「曲库」；没有 `ti` 标「在线」，
点了先入库（`/api/search/web/add`）再播；「播放全部」走 `add-batch` 一次入完整张目录。
歌手页的专辑网格点平台专辑进 `#/album/n/<网易云专辑 id>`（`albn:<id>` 视图）。
网易云免费接口不提供粉丝数（恒为 0，不造假），歌手页的「单曲 / 专辑」数字改用平台 musicSize / albumSize。
服务端按 key 缓存 7 天（`pi:artist2:*` / `pi:album2:*`，本地 `ti` 标注每次读取时重算）。
歌词优先 lrclib（既有缓存），lrclib 没命中时回退 `/api/lyric/search`（网易云 song/lyric 优先，
QQ 歌词兜底），都不取 B 站。

## B 站后端（与原型 serve.py / EchoRadio backend 对齐）

原型那套「能连上音乐源」的后端已经整块搬进本服务，不依赖 EchoRadio 的 `serve.py` 或 8080 后端：

| 原型接口 | 本服务 | 说明 |
| --- | --- | --- |
| `/api/bs/ping` | ✅ `/api/bs/ping` | 探活，前端可做服务发现 |
| `/api/bs/cid?bvid=` | ✅ `/api/bs/cid` + `/api/tracks/:ti/stat` | cid + 点赞/评论/播放/收藏/投币/分享 |
| `/api/audio-proxy?bvid=&cid=` | ✅ 同名 | Range 透传、`audio/mp4`、`x-echosoda-quality` |
| `POST /api/bilibili/search` | ✅ 同名 | 关键词 → 候选（含时长/播放/点赞） |
| 扫码登录（二维码图 + 轮询） | ✅ `/api/bs/login/*` | 二维码 SVG 由服务端用 `qrcode-svg` 生成；cookie 存在**本服务**的 SQLite `meta` 表 |
| `/api/img`、`/api/lyric` | ✅ 同名 | 封面反代 / lrclib 反代（都带白名单） |
| HMAC Bearer 代签 | ➖ 不需要 | 那是 EchoRadio 后端的鉴权，本服务自持数据，无跨服务令牌 |

登录态收益：解析音源时带上 cookie，`playurl` 会给到 Hi-Res / FLAC；匿名态 192K 也能正常播。
退出登录：`POST /api/bs/login/logout`，前端「头像 → B站」面板里就有。

实测（匿名态）：
```
GET /api/tracks/0/stat → {"stat":{"like":43,"reply":6,"view":8678,"favorite":81,"coin":12,"share":13},
                          "title":"【𝐇𝐢-𝐑𝐞𝐬无损音质】｜《Sunset Glow (红霞)》- BIGBANG -'𝙈𝙑视听'"}
GET /api/audio-proxy?bvid=BV1PTpG6iEDY&cid=42630909225 (Range: bytes=0-1023)
   → 206 audio/mp4 bytes 0-1023/5638794，quality=192K
GET /api/bs/login/qrcode → key + imageUrl(SVG) ; GET /api/bs/qr?u=… → 200 image/svg+xml 240×240
```

## 音频是怎么播的

曲目一律没有内置音频文件，播放按「本地优先 → B 站为主 → 平台兜底」解析音源：

1. 本地导入曲目直接读磁盘（`/api/local-audio/:ti`，支持 Range），不进网络——**优先级最高**。
2. 库里带 `id = bili_BV…` 时直接解析该 B 站视频（确定性最高）。
3. 都没有时先走 **B 站搜索**（多数采用，因主流平台收费）：候选先按「曲名 / 艺人 / 时长」验证，
   再从验证通过的候选里挑**播放量最多**的一条（同播放量比匹配分）。
4. B 站没命中才回退：**网易云 + QQ 并发**，先验证通过者胜（网易云只收免费歌曲，
   QQ 只收 `payplay=0` 的完整免费曲，不收试听片段）。
5. `/api/audio/:ti` 把胜出流代理给浏览器（按来源带对应 `Referer`，`206` / `Content-Range` 透传），
   响应头 `x-echosoda-quality` 标明码率来源（如 `192K` / `标准` / `128K`）。
6. 解析结果写 `audio_cache`（含 `source` 来源列），直链 2 小时内复用；解析失败的记 6 小时内不重试。
7. 真失败（B 站/平台都没匹配到 / 反爬）时前端退回「模拟走带」并 toast 说明原因，不会假装在播。
8. 浏览器拦截自动播放（没有用户手势）不算失败：保持真音源，提示点一下播放键。


## 移动端（与基准 `汽水音乐-我的页.html` / `-播放页.html` 一致）

同一个 React 项目里带移动端外壳，路由：

| 路由 | 页面 | 基准 |
| --- | --- | --- |
| `#/m` | 发现 / 音乐 / 我的 三视图 + 底部 tab + 面板（队列 / 歌词 / 评论 / 设置 …） | 汽水音乐-我的页.html |
| `#/m/player` | 移动端播放页（封面翻页 / 歌词 / 操作条） | 汽水音乐-播放页.html |

- 窄屏（< 640px）从 `#/` 进入会自动跳到 `#/m`；PC 顶栏头像菜单里也有「移动端」入口。
- 样式来自两份原型 `<style>`，由 `tools/scope-mobile-css.mjs` 自动作用域化到 `#m-app` / `#m-player`（选择器与原 class 一一对应，新增样式一律不加）。
- 结构与 PC 共用一套 store / API / 音源 / 歌词模块，不重复实现数据层。

打开方式（保持一个手机视口）：

```bash
# 单端口模式
http://127.0.0.1:7311/#/m          # 我的页
http://127.0.0.1:7311/#/m/player   # 播放页
```

进度台账：`web/src/baseline-gap.md`（PC 178 个动作 / 移动端 187 个动作逐项状态）。

## 和 EchoRadio 的边界

| 项 | 状态 |
| --- | --- |
| 运行时代码 / 配置 / `node_modules` | 完全不共享，两个项目各自独立 |
| 设计系统 CSS | 从原型 `<style>` **复制**一份到 `web/src/styles/`，不引用原文件 |
| 图标 SVG | 一次性脚本抽成 `web/src/components/icons.tsx`，不引用原文件 |
| 数据 | 可以共享：`node src/importer.ts --echoradio` 只读打开 EchoRadio 的 `state.db` 取内容，写进自己的库 |
| 音频 | 本服务自己实现 B 站音源解析 + 流代理（见下节），不依赖 EchoRadio 的 serve.py |

## 迁移完成度

页面（全部走真实数据，交互可用）：推荐 · 歌单详情 · 我喜欢的音乐 · 历史播放 · 收藏的音乐 · 发现 · 歌单广场（列表 + 详情）· 搜索（5 个 Tab）· 专辑 · 歌手（含「所有单曲」）· 我的 · 设置 · 听歌模式（列表 + 场景详情）· 播放页（lrclib 同步歌词 + 真音源）· 用户主页。
外壳：侧栏 · 顶栏（搜索建议 / 前进后退）· 播放条（真音源 / 进度拖拽 / 音量 / 循环）· 批量管理条 · 播放队列 · 音效面板 · 新建歌单 · 文本导入 · 添加到歌单 · 评论面板。

已按需求移除：关于 · 开源许可 · 意见反馈 · 排行榜（列表 + 详情）· 下载管理 · 隐私设置。
这些路由/入口现在会重定向回首页（下载页源码移到 `.artifacts/removed-DownloadPage.tsx.bak`）。
设置页「更新详情 / 强制更新」两个入口也去掉，功能都收进「检查更新」弹窗（更新内容 + 立即更新 + 查看详情）。

占位页（原型本身就是「开发中」占位）：下载管理 · 草稿箱 · MV 页。

明确 stub（界面 toast 标「未迁移」）：专辑收藏持久化 · 关注/粉丝列表抽屉 · 桌面歌词独立窗口 · 快捷键自定义保存 · AI 写歌工作台 · 私信。

细节与证据见 `HANDOFF.md`，迁移约定见 `web/CONVENTIONS.md`。


## 音源路由 / 账号 / 缓存 / 代理（2026-12-10 规格书落地）

| 能力 | 入口 | 说明 |
| --- | --- | --- |
| 多语种音源顺位（方案 B） | `data-service/src/planb.ts` | 简中/粤语：5GB 缓存 → 网易云 → 酷我 → 咪咕 → B站 → YouTube Music；英文/日韩：缓存 → 网易云 → YouTube Music → B站。网易云 <50s 试听残片一律丢弃 |
| 统一登录中心 | 顶栏「头像 → 登录」 | 网易云音乐 + B 站双 Tab 扫码；Cookie 只落 `data-service/data/auth.json`（B 站沿用 `meta` 表），不进前端产物 |
| 5GB 音频缓存池 | 设置 →「使用相关 → 音频缓存」 | 完整播完自动落盘，第二次起 0 流量秒播；满 5GB 停止写入并在左下角队列 + 顶栏提示双端告警，点「清空音频缓存」复位 |
| 内置 mihomo 代理内核 | 设置 →「代理（VPN）」 | 只填订阅 URL，后端拉起 mihomo 子进程（回环端口 17892 / 控制口 19092 / url-test 打 `music.youtube.com/generate_204`）。国内源恒走直连客户端，代理只给 YouTube Music 用 |
| 防空跑播放状态机 | `web/src/lib/player.ts` | `idle/resolving/buffering/playing/paused/error`；解析与缓冲阶段底栏锁 `00:00` + 2px 微光轨，失败弹「无可用音源」卡片（换源重试 / 跳过下一首），**没有模拟进度** |
| 曲目语种（歌单列表 / 智能拆解 / 语种校对） | `data-service/src/langdet.ts` | 服务端一次判好落库 `tracks.language`：伴奏印记 → 艺人假名/谚文 → 韩日艺人词典 → 标题漂字 → 汉字/拉丁表决。手改过的行标 `language_src='user'`，重判与校准都不覆盖；前端「语种校对」逐首改 |

YouTube Music 档需要两件外部条件：`tools/mihomo/mihomo.exe`（或 `ECHOSODA_MIHOMO_BIN`）+ 设置页保存订阅；`yt-dlp` 在 PATH。缺任一该档自动跳过，其余档照常播放。

验收：`node tools/_planb-probe.mjs`（Chromium CDP 9333，36 条断言）+ `node data-service/src/selftest.ts`（126 条）。日常一键回归：**`pnpm test`**（tsc 双端 + selftest）、**`pnpm verify`**（再 + vite build）。证据与哈希见 `HANDOFF.md`（历史批次归档在 `docs/changelog/`）。

### 增量补丁（2026-12-10 晚，`echosoda_b.md`）

歌单内播放的判定顺位变成 **本地 → 直链锁定 → 方案 B**：

1. **P0 本地绝对优先**：按清洗后的 `曲名 + 歌手`（`cleanMeta`）双命中用户本地索引或 5GB 缓存池 → 直接读本地文件，不触发任何在线音源解析（只按歌名匹配一律不认）。
2. **P1 B 站直链锁定**：收藏夹导入（或手动绑定 bvid）的曲目写 `source_lock`，播放只按那个 bvid 出流，不会被同名 Live 版顶替；只有用户点「搜索其他版本」或原视频失效才解除/回退。
3. **P2 方案 B** 照旧兜底。

配套：标题分 `displayTitle`（展示）与 `cleanMeta`（匹配）；封面 4 级降级链（在线 1:1 → 本地 ID3 内嵌 → B 站原图 → 默认渐变）；音频池与 `data/meta-cache/`（封面/歌词/单曲偏移）物理分家，「清空音频缓存」不会误删元数据；锁定曲目歌词放宽时长差。

入口：侧栏「创建的歌单 +」→「导入歌单 · B 站收藏夹（直链锁定）」；播放条「更多」→「搜索其他版本」。

### 代理内核与 YouTube Music（2026-12-10 深夜）

`tools/mihomo/mihomo.exe` 已就位（Mihomo Meta v1.19.34）。两条用法：

1. **零配置**：设置 →「代理（VPN）」→ 打开「未填订阅时尝试检测本机系统代理」→ 自动挑本机能出海的那个回环端口（7897/7900/7890…）。
2. **订阅**：粘机场订阅 URL →「保存并检测」→ 后端拉起 mihomo（17892 / 控制口 19092，url-test 打 `music.youtube.com/generate_204`）。

YouTube 首次解析若碰到「Sign in to confirm you're not a bot」，会自动改用 `--cookies-from-browser firefox` 重试并记住该模式（也可用 `ECHOSODA_YTDLP_COOKIE_FILE` 指定 cookies.txt）。首次解析约 35~50s，之后 URL 缓存 5 小时、音频落 5GB 缓存池。

B 站私密收藏夹：粘贴后若读不到，会弹出「需要登录 B 站」的队列卡片 + 顶栏通知（点「去登录」扫码）。登录的必须是收藏夹归属账号，别人的私密夹登录也读不到。

### 版本标签与稳定性（2026-12-11，`echosoda (2).md`）

- **纯伴奏识别**：导入/入库时按平台印记（网易云别名、QQ 副标题、B站/YT 标题、本地文件名）判定 `isInstrumental`；歌单里只对它显示「纯伴奏」，搜索页则同时标「原唱 / 纯伴奏」。
- **寻源硬剔除**：翻唱 / Live / 演奏 / 改版 / 裁剪 一律丢弃；目标不是伴奏时伴奏候选直接拒收（例外：目标曲名本身带该词时放行）；歌名相同但歌手完全不符也拒收。解析缓存带 `resolverVersion`，换规则自动作废旧直链。
- **新建 / 导入歌单**：四组默认折叠，点击平滑展开、互斥收起。
- **切歌秒掐**：`playEpoch` + AbortController + 后端单槽位抢占；切歌瞬间断 `<audio>` 流、清状态队列、`taskkill /T` 收掉 yt-dlp 孙进程、删 `.part` 半截文件。
- **双语歌词**：网易云 `tlyric` 优先，±350ms 最近邻一对一合并；缓存键升 V2 并记录 `hasTranslation`，单语结果 10 分钟后可重拉。

### 代理与来源标签（2026-12-11 早）

- **代理内核按需启动**：填了订阅 URL 才会拉起 mihomo / 使用系统代理兜底；没填就完全不跑（状态显示「未配置 · 内核未启动」，YouTube Music 档自动跳过）。
- **侧栏歌单标签**：与搜索结果的来源 chip 同一套配色（网易云橙 / QQ绿 / B站粉 / Youtube深灰）；文件夹导入写「本地」；**用户自己创建的歌单不带标签**。

### 本地安全（2026-12-11）

数据服务只监听 127.0.0.1，且 CORS 收紧为白名单（同源 + `localhost:5273`）；非白名单网页发起的写请求直接 403，GET 读不到响应。别把 7311 端口暴露到局域网/公网——爬取音源 + 代理只适合个人自用。

## 回滚

这个项目是新增目录，不回写 EchoRadio。
- 删除整套：`Remove-Item D:\EchoSoda -Recurse -Force`（EchoRadio 不受影响）。
- 只回滚数据：删 `data-service\data\library.db*` 后重新 `node src/importer.ts --seed`。
- EchoRadio 侧唯一的接触面是 `--echoradio` 导入时**只读**打开 `D:\EchoRadio\backend\data\state.db`，不写、不改结构。

## 给 Agent 用：画像简报（统计的机器可读版）

统计页那套数字有一份**结构化 + 可直接进提示词**的版本，别让 Agent 自己去翻 `bootstrap` 原始行各算一遍：

```bash
pnpm run brief        # 落盘 docs/agent-brief.json + docs/agent-brief.md（读 data/library.db，不写库）
```

| 入口 | 形态 | 用途 |
| --- | --- | --- |
| `GET /api/agent/brief` | JSON（`echosoda.agent-brief/1`） | 程序读：五维偏好 + 覆盖率 + 收听时段 + 常听艺人/循环单曲 + 歌单 + 推荐候选池 + `rules` 硬约束 |
| `GET /api/agent/brief.md` | Markdown | 提示词读：表格 + 一句话画像 + 候选池 + 硬约束 + 接口清单 |
| `docs/agent-brief.md` | 同上（快照） | 不想起服务时直接读文件（**注意是快照，会过期**，用前先重跑 `pnpm run brief`） |
| 统计页右下「复制画像给 Agent」 | 剪贴板 | 一键把 Markdown 简报复制走 |

口径与统计页同源（都走 `tagdim.tagStats`），并且 `brief.rules` 里写死了 9 条硬约束（语种单源、歌单标签是集合级、
覆盖率 <30% 的维度只当软偏好、场景=播放时段行为、播放次数口径、候选池优先级、队列只能在客户端组……）。
`docs/agent-brief.md` 全文见仓库；改动这套口径时同步改 `data-service/src/agentbrief.ts` 的 `rules`。
