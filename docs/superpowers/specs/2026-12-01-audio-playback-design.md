# 音频转码播放能力设计(2026-12-01)

## 意图与背景

本项目(ffmpeg-mp4-player)目前只支持视频文件:ffprobe 探测要求存在视频流,策略链围绕视频编码展开,前端播放器页(`/player.html`)围绕 `<video>` + MSE 构建。宿主应用(etsme 系文件管理)需要一个音频文件的在线播放页面,交互参照 etsme-h5 的 `AudioPreview.vue`(实际渲染 media 子应用的 `MusicDetail` preview 模式),但技术栈必须落在本项目(服务端 Node + express + ffmpeg,前端无框架 TS)。

参照组件的形态(整页音乐播放器,preview 模式):canvas 取色渐变背景、旋转 CD、歌名/专辑/艺人信息、底部播放条(进度条含缓冲指示、播放/暂停、音量条与静音)。歌词、播放列表、上下曲、播放模式在 preview 模式下本就隐藏,本次不做。

## 目标

1. 服务端支持**音频文件的探测、策略决策与流式输出**:音频经 ffmpeg 输出为音频版 fMP4,走与视频完全相同的会话/流/seek/恢复架构(MSE 统一传输)。
2. 策略链延续视频哲学:`copy(remux) → transcode(AAC)`,浏览器 MSE 原生支持的编码只重新封装不重编码。
3. 提供音频元数据与内嵌封面的一次性提取端点,供前端渲染。
4. 前端新增 `audio.html` 播放页:取色背景 + 旋转 CD + 歌曲信息 + 播放条(无歌词),复用现有播放核心(水位线读泵、seek 重建 MediaSource、断流自动恢复)。
5. 视频路径零回归。

## 非目标

- ~~歌词解析与展示~~ → **已纳入范围**(2026-12-01 增补):ffprobe tags 提取歌词原始文本,前端复刻 MusicLyric 核心交互(逐行高亮 + 自动滚动);逐字 karaoke(yrc)与滚动选播不做
- 播放列表 / 上一曲 / 下一曲 / 播放模式
- 深色主题(单浅色主题)
- 移动端适配:目标环境为桌面浏览器 / PC 客户端 webview,纯鼠标交互,无 touch 事件与窄屏断点(审查定案)
- 原生 `<audio>` 直吃原文件的第二条播放路径(会引入双引擎与游离于会话管理之外的播放,明确否决)
- 逐格式兼容性保证(ape/dsf 等白名单外格式统一走转码路径,不单独验证)
- Firefox/Safari 兼容承诺(与项目现有口径一致,以 Chrome MSE 为准)
- 硬件音频编码(AAC 软编足够快,无价值)

## 反面目标(出现即失败)

- 封面 attached_pic 流(mjpeg/png)被编进输出轨——会立刻破坏 MSE append
- 视频路径任何行为回归
- 破坏「两份 fMP4 不得混入同一响应流」禁区(策略降级仅在零字节输出时允许)

## 已决策(与需求方确认过)

| 决策点 | 结论 |
|---|---|
| UI 范围 | B 方案:取色背景 + 旋转 CD + 歌曲信息 + 播放条,不做歌词 |
| 传输架构 | MSE 统一传输,音频走 ffmpeg → 音频版 fMP4,复用会话/水位线/seek/恢复全套机制 |
| 策略链 | copy(remux)优先,白名单 aac/mp3/flac/opus;白名单外转 AAC |
| 转码档位 | AAC 192kbps;多声道保持源布局(沿用 audioLayout 的 5.1/7.1 强制映射);采样率按源 |
| 元数据 | `GET /api/audio/metadata?src=…`:标题/艺人/专辑取容器 tags,标题缺失回退文件名(去扩展名),艺人/专辑缺失置空由 UI 隐藏行 |
| 封面 | 服务端 ffmpeg 提取 attached_pic → 统一转 jpeg 下发;内存缓存;无封面 `hasCover:false`,UI 用固定默认封面 + 中性背景 |
| 取色 | 前端 canvas 量化主色,服务端不参与 |
| 页面入口 | `src/client/audio.html` 构建进 `dist/client/`,iframe 嵌入,`?src=` 传源,与视频页同构;demo 页加音频入口 |
| 水位线 | 沿用 45s/15s 默认与 URL 覆盖机制 |
| 主题 | 单浅色,风格与现有播放器页一致 |

## 现状要点(实现者必读)

- `src/lib/ffprobe.ts` 当前**没有视频流直接 reject**("No video stream found"),音频文件现在连会话都建不了;且 mp3/flac 的内嵌封面在 ffprobe 输出中是 `codec_type === 'video'` 且 `disposition.attached_pic === 1` 的流,现有"取首个视频流"逻辑会把封面当视频流,必须先修。
- `Strategy.video` 类型为 `'copy' | 'transcode'`,音频会话需要 `'none'`。
- 客户端 `pickCodec` 恒产出 `video/mp4; codecs="avc1…[,mp4a.40.2]"`,音频会话需要 `audio/mp4` 变体。
- 输出 movflags 现恒为 `frag_keyframe+empty_moov+default_base_moof`:`frag_keyframe` 依赖视频关键帧,纯音频流会退化成逐 AAC 帧分片(每帧 ~23ms,moof 开销可能超过载荷)甚至不分片破坏流式性,音频会话必须显式指定分片策略(见下)。
- Windows 子进程一律 `windowsHide: true`;杀 ffmpeg 用 kill-tree(沿用 `createFfmpegProcess` 现成封装);日志统一 `log.<level>(tag, msg)` 中文文案。

## 服务端设计

### 1. ffprobe 改造(`src/lib/ffprobe.ts`)

- `ProbeResult` 增加 `kind: 'video' | 'audio'`;音频文件时 `width/height/fps` 为 0、`codec/pixFmt/profile` 为空串(字段保留,避免下游判空爆炸)。
- 流选择规则:视频流 = 首个 `codec_type === 'video'` 且 `disposition.attached_pic !== 1` 的流;`hasCover = 存在 attached_pic 流`。普通视频文件无 attached_pic 流,行为零变化。
- 音频文件要求存在音频流,否则维持报错(现状文案改中文并区分「非媒体文件/无音频流」)。
- 元数据另起纯函数 `probeAudioMetadata(url)`(同样一次性 ffprobe):返回 `{ title, artist, album, durationSec, hasCover, sampleRate, channels, codec }`,tags 取 `format.tags`(大小写按 ffprobe 输出原样,做首字母归一)。

### 2. 策略链(`src/lib/stream-strategy.ts`)

- `Strategy.video` 扩为 `'copy' | 'transcode' | 'none'`;新增可选字段 `audioBitrate?: number`(转码档,kbps)。
- 音频 copy 白名单:`aac / mp3 / flac / opus`(保守集合;白名单外即使 remux 技术可行也不试,统一转码)。
- **客户端能力协商**(审查定案):`POST /api/sessions` 新增可选参数 `audioCopyCodecs?: string[]`——客户端建会话前用 `MediaSource.isTypeSupported` 探测四种 copy 编码的 `audio/mp4; codecs=…`,只上报自己支持的子集;服务端实际白名单 = 内置白名单 ∩ 上报子集(缺省 = 全白名单,向后兼容)。否则浏览器不支持 flac/opus 时客户端无法跳过 copy,必然失配。
- 音频策略链:白名单内 → `[copy, sw-aac]`;白名单外 → `[sw-aac]`。降级机制沿用 session-manager 的零字节重试,remux 兜底自动成立。
- `transcode-aac` 策略:`label: 'sw'`,`video: 'none'`,`encoder: null`,`audio: 'aac'`,`audioBitrate: 192`,`audioLayout` 沿用现函数(>2 声道强制 5.1/7.1 标准布局)。
- quality/mode 语义:音频源 `availableQualities` 恒 `['origin']`(现有 400 路径自然拦截画质档);显式 `mode=hw/sw` 时跳过 copy(与视频语义一致),链内转码步骤不受 mode 影响(无硬编音频)。

### 3. ffmpeg 参数(`src/lib/ffmpeg-process.ts` 的 `buildArgs`)

- `strategy.video === 'none'`:输出恒以 `-map 0:a:0` 开头(显式映射仅音频轨,mp3 的 attached_pic 封面流被自然排除——压过 ffmpeg 默认流选择,`-vn` 的职责由显式映射取代);不进任何视频编码分支。
- 音频会话显式 `-map 0:a:0`(审查定案):probe 口径是「首个音频流」,而 ffmpeg 默认流选择偏爱声道数最多的轨——多音轨文件(mka 等)下两者会不一致,copy 场景输出编码与声明 mime 失配。显式映射让两者对齐。视频路径不动(多视频轨选择口径本就复杂,零收益不冒回归风险)。
- 音频 copy:`-c:a copy`。flac/opus 进 mp4 若实测要求 `-strict -2`,按 codec 追加(实现时以 ffmpeg-static 实测为准,e2e 锁定)。
- 音频转码:`-c:a aac -b:a 192k`;`audioLayout` 时追加 `-af aformat=channel_layouts=…`(沿用现逻辑)。源采样率 > 96kHz 时追加 `-ar 96000`(原生 aac 编码器上限,超限直接失败到终态;≤96k 一律不写 `-ar`,保持「采样率按源」口径)(审查定案)。
- 音频会话 movflags:`empty_moov+default_base_moof` + `-frag_duration 1000000`(1 秒),不用 `frag_keyframe`(依赖视频关键帧,纯音频会逐帧分片或不分片)。e2e 断言数据渐进到达(非一次性吐完)即锁住分片行为。
- `-map_chapters -1` 等既有输出不变式全部保留。

### 4. 新端点

- `GET /api/audio/metadata?src=…` → `200 { title, artist, album, durationSec, hasCover }`;无音频流 → 400。一次性 ffprobe,不建会话、不入会话生命周期。标题回退规则:URL 解码后取 basename 去扩展名。
- `GET /api/audio/cover?src=…` → `200 image/jpeg`;`hasCover === false` → 404。实现:`ffmpeg -ss 0 -i url -map 0:v:0(attached_pic 流) -frames:v 1 -vf format=yuvj420p -c:v mjpeg -f image2pipe pipe:1`,重编码统一格式避免 png/jpeg Content-Type 分叉。内存 LRU 缓存(键 = src;容量与淘汰参数留给实现者,建议按字节设上限);响应带 `Cache-Control: public, max-age=3600`。子进程用完即杀(封面单帧,进程毫秒级退出),同样 `windowsHide: true`。
- 两端点的 `src` 处理沿用 `normalizeLocalhostUrl`;错误统一 `log` + json `{ error }`。

### 5. 会话 API 扩展(`POST /api/sessions`)

- 响应新增 `kind: 'video' | 'audio'`(视频响应补 `kind: 'video'`,向后兼容)。
- 音频会话响应:`width/height/pixFmt` 置 0/null,`qualities: ['origin']`,`streamMode` 为 `'copy' | 'sw'`,另附 `sampleRate / channels / audioCodec(源编码) / outputAudioCodec(copy 时同源值,转码时 'aac')`。
- 空闲/繁忙状态机、TCP keepalive、5 分钟空闲清理、子进程模式 IPC 上报:音频会话就是普通会话,全部自动生效,无额外接线。

### 6. 流响应输出编码头(审查定案)

- copy 策略可能在零字节时降级为 AAC,而会话创建响应里的 `outputAudioCodec` 是**创建时**算的——降级后两者失配,客户端按旧 mime 建 SourceBuffer,append 全部失败,表现为无声卡死且现有错误链路(视频 copy/转码输出编码恒相同)覆盖不到。
- 修法:`GET /api/sessions/:id/stream` 按 kind 分支——**视频会话行为逐字节不变**(Content-Type 照旧在请求时同步设置;输出编码恒 h264+aac,无失配面);**音频会话**的 `Content-Type`(audio/mp4)与新增响应头 `X-Fmp4-Output-Codec`(如 `aac` / `flac`)推迟到**首个数据回调时**设置(express 首次 `write` 前均可 setHeader),头反映实际生效的策略输出。
- 客户端音频页改为:fetch 流拿到响应头 → 按头里的输出编码建 SourceBuffer → 再 append init segment。mime 失配问题就此闭环(协商挡住「浏览器不支持」,响应头挡住「服务端降级」)。视频前端不改。

## 与视频服务的共存边界(需求方硬性要求)

三条要求与落实方式:

1. **共用一个 server**:同一 `createApp`、同一 express 实例、同一端口、同一 sessions Map;音频会话复用 `POST /api/sessions` 与 `/stream` 两条现有路由(kind 分支仅加不改),metadata/cover 为纯新增路由。
2. **共用 stop / idle / busy / crash 状态与消息**:音频会话就是普通会话——idle-monitor 只看 sessions Map 计数(`onSessionCountChange`),子进程模式 IPC `sessions`/`idle`/`ready` 按计数上报、无 kind 概念,crash 为子进程级事件,`stop()` → `destroyAllSessions` 一并清理音频会话,TCP keepalive 按连接生效。全部自动覆盖,零额外接线。
3. **不影响视频播放服务**:一切共享改动均为加法——`ProbeResult.kind`、`Strategy.video: 'none'`、会话响应 `kind` 字段;视频策略链、buildArgs 视频分支、视频流路由行为(含响应头时序)逐字节不变;带内嵌封面的视频文件今天本就探测错乱(封面被当视频流转码),修后行为变正确,属修正而非回归;视频前端与 player 页零改动。

## 前端设计(src/client/)

### 复用与新增

- **复用** `player-core.ts`(增加 `kind: 'video' | 'audio'` 创建选项,默认 video,零破坏):audio 时 SourceBuffer mime 走 `audio/mp4; codecs=…` 候选链,候选由**流响应头 `X-Fmp4-Output-Codec`** 决定(aac→`mp4a.40.2`、mp3→`mp3`、flac→`flac`、opus→`opus`),建 SourceBuffer 的时机移到 fetch 拿到响应头之后(见服务端设计第 6 节);媒体元素继续用 `<video>`(黑帧被 UI 覆盖,改造最小);seek 重建、水位线读泵、断流恢复、音量持久化逻辑零改动。
- **新增**:`audio.html`、`audio-entry.ts`、`audio-ui.ts`、`audio.css`、`color-extract.ts`(纯函数:ImageData → 主色 rgb,算法细节留给实现者,下采样 + 量化即可)、默认封面资源(SVG,放 `client/icons/` 同级)。
- **自动播放兜底**(审查定案):页面起播 `play()` promise 被浏览器策略拒绝时,不静默停在暂停态,展示「点击起播」覆盖层(与 loading/错误态互斥,点击后重新 `play()`)。宿主已确认 iframe 恒带 `allow="autoplay"`,该层仅作保险,正常永不出现。
- 桌面形态:纯鼠标交互(pointer 事件),无 media query 断点;窗口 resize 仅影响背景 canvas 重绘(throttle)。
- `vite.config.client.ts` 的 rollup input 增加 `audio`。

### UI 结构(对照 MusicDetail preview 模式)

- **背景**:全屏 canvas;有封面 → 主色与浅底按 60% 混合做垂直渐变;无封面 → 固定 `#EFF2FF → #FFFFFF` 渐变。窗口 resize 重绘(throttle)。
- **中央旋转 CD**:封面圆形裁切,播放时 CSS 旋转动画,暂停时 `animation-play-state: paused`;无封面用默认占位。
- **歌曲信息**:歌名 / 专辑 / 艺人三行,空值隐藏对应行(全空时 CD 居中,与参照行为一致)。
- **底部播放条**:顶部细进度条(缓冲量灰色底条 + 播放进度 + 拖拽圆点,拖动中抑制进度回写、松手触发 seek,语义与视频页一致)、时间「当前 / 总时长」、居中播放/暂停圆钮、音量图标(0 值切静音图标,点击回恢复)+ 音量滑条(volume-persist 复用)。
- 单浅色主题;图标沿用 `?raw` 内联 + currentColor 体系。

## 测试计划(vitest,真实 ffmpeg-static)

- **纯函数单测**:`stream-strategy` 音频链(白名单内外、显式 mode 跳 copy、quality 恒 origin、`audioCopyCodecs` 协商交集)、`buildArgs` 音频参数(`-vn`、`-map 0:a:0`、`-frag_duration`、192k、声道布局、>96kHz 采样率 clamp、copy 分支)、`color-extract`、metadata 标题回退。
- **探测集成**(生成真实样本:mp3 带 id3v2 + 内嵌 png 封面 / flac / wav pcm / opus):kind 判定、attached_pic 识别不误选、hasCover;视频样本回归探测不变。
- **端点集成**:metadata 标题回退;cover 有封面 200 jpeg、无封面 404。
- **e2e**:音频会话创建(响应字段 + `audioCopyCodecs` 协商)→ stream 响应头 `X-Fmp4-Output-Codec` 与实际输出一致(copy 成功与降级两种情形)→ 渐进输出(验证分片策略)+ init segment 为音频单轨 fMP4 → seek 重启正常 → 会话空闲清理正常。
- **转码路径**:pcm wav(白名单外)走 sw-aac 输出 ape 无法用 ffmpeg 生成样本,白名单外行为由 wav pcm + wavpack(如可编码)覆盖,不单独造 ape 用例)。
- **回归**:现有全部视频测试保持绿(Strategy 联合类型扩展只加不改;视频响应新增 kind 字段属加法);视频流路由行为(同步 Content-Type、头时序)由现有 server 测试锁定,设头推迟仅作用于音频会话,音频 e2e 锁定首字节头语义。

## 文档同步

- README:API 表补两个新端点与 `kind` 字段;功能说明加音频支持。
- AGENTS.md:架构段补一句音频策略链与 `-frag_duration` 分片要点;踩坑记录补 attached_pic 陷阱。

## 建设者审查定案(2026-12-01,实现者拍板项)

首轮建设者审查发现的设计缺口与定案:

1. **copy 降级 / 编码失配闭环**:协商参数 `audioCopyCodecs` 挡住「浏览器不支持」,流响应头 `X-Fmp4-Output-Codec`(仅音频会话,首字节时确定)挡住「服务端零字节降级」,客户端按头建 SourceBuffer。三处一体,缺一不可;视频会话响应头行为保持原样(逐字节不变)。
2. **多音轨口径对齐**:音频会话显式 `-map 0:a:0`,与 probe「首个音频流」一致;视频路径不动。
3. **>96kHz 白名单外源**:转码分支仅在源采样率超 96kHz 时加 `-ar 96000` 兜底,≤96k 严格按源。
4. **自动播放兜底**:「点击起播」覆盖层常态存在,仅 `play()` 被拒时显示;需求方确认宿主恒带 `allow="autoplay"`,该层为纯保险。目标环境确认为桌面浏览器 / PC 客户端 webview,移动端适配列为非目标。

## 留给实现者的决策(已可自行定夺,不必回问)

- color-extract 量化算法与采样尺寸
- cover 缓存的容量与淘汰参数
- audio.css 与 player.css 的复用切分
- demo 页音频入口的具体形态
- flac/opus 进 mp4 是否需要 `-strict -2`(以实测为准)
- 音频进度条/滑杆组件的复用或新建方式
