# 音频转码播放能力实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不影响视频服务的前提下,为 ffmpeg-mp4-player 增加音频探测/转码/流式播放与音频播放器页面(取色背景 + 旋转 CD + 歌曲信息 + 播放条,无歌词)。

**Architecture:** 音频会话复用视频的会话/流/seek/恢复全套机制(同一 server、同一 sessions Map、同一 idle/busy/crash 状态机),按 kind 分支仅在零字节降级与响应头设置上有音频特有逻辑。前端复用 PlayerCore,新增 audio.html 页面。

**Tech Stack:** Node + express + ffmpeg/ffprobe(ffmpeg-static);前端无框架 TS + MSE;vitest + 真实 ffmpeg 样本。

**Spec:** `docs/superpowers/specs/2026-12-01-audio-playback-design.md`(实现前必读,本计划从它出发)

## Global Constraints

- 所有子进程 spawn 带 `windowsHide: true`;杀 ffmpeg 进程树复用现成封装,不写新杀进程逻辑
- 服务端日志走 `log.<level>(tag, msg)`,中文文案,禁止 `console.*`
- ffmpeg/ffprobe 路径一律走 `ffmpeg-path.ts` 解析链,禁止系统 ffmpeg 或硬编码路径
- 策略决策放纯函数(`stream-strategy.ts` / `buildArgs`),便于单测
- 水位线默认值 45/15 勿动(`config.ts` 与 `player-core.ts` 两端一致)
- 注释、日志、测试名全部中文
- 视频路径行为逐字节不变:视频流路由保持同步设头,`Strategy.video` 现有取值语义不变
- AAC 转码档位恒 192k;音频 copy 白名单恒 `['aac','mp3','flac','opus']`

## Review Focus

1. **mp3/flac 内嵌封面(attached_pic 流)混入输出** → 播放无声卡死且无报错。测试:Task 1 探测断言 + Task 8 e2e 断言 init segment 无 `vide` 轨。
2. **多音轨文件 probe 取首轨、ffmpeg 默认选声道最多轨** → 输出与声明失配。测试:Task 3 断言 `-map 0:a:0`。
3. **浏览器不支持 flac/opus** → 客户端协商 `audioCopyCodecs` 跳过 copy。测试:Task 2 策略交集 + Task 5 路由透传。
4. **copy 零字节降级后 mime 失配** → 响应头须反映实际输出。测试:Task 6 双情形(降级/未降级)。
5. **>96kHz 白名单外源(如 192k wav)** → 转码 clamp 到 96k,不终态失败。测试:Task 3 断言 `-ar 96000`。

---

### Task 1: ffprobe 音频探测与元数据

**Files:**
- Modify: `src/lib/ffprobe.ts`
- Modify: `test/helpers/samples.ts`
- Test: `test/ffprobe.test.ts`

**Interfaces:**
- Produces: `ProbeResult` 新增 `kind: 'video' | 'audio'` 与 `hasCover: boolean`;新导出:
  - `probeAudioMetadata(url: string): Promise<AudioMetadata>`,`AudioMetadata = { title: string; artist: string | null; album: string | null; durationSec: number; hasCover: boolean; codec: string; sampleRate: number; channels: number }`
  - `titleFromUrl(url: string): string`(纯函数:decodeURIComponent → basename → 去扩展名)
- Produces: `test/helpers/samples.ts` 的 `Samples` 新增 `mp3Cover / mp3NoCover / flacFile / wavPcm / opusOgg` 五个音频样本字段

- [ ] **Step 1: 扩展样本生成器**

`ensureSamples` 增加音频样本(同为 1 秒 `sine`,懒加载缓存不变):
- `mp3Cover`:`ffmpeg -f lavfi -i sine=... -i <生成的 png> -map 0:a -map 1:v -c:a libmp3lame -b:a 128k -c:v png -disposition:v attached_pic -metadata title=测试歌曲 -metadata artist=测试艺人 -metadata album=测试专辑 out.mp3`;png 用 `testsrc` 单帧生成(`-frames:v 1`)
- `mp3NoCover`:同上但无 png 输入、无 `-disposition`
- `flacFile`:`-c:a flac` 输出 .flac
- `wavPcm`:`-c:a pcm_s16le` 输出 .wav
- `opusOgg`:`-c:a libopus` 输出 .ogg

- [ ] **Step 2: 写失败测试**

`test/ffprobe.test.ts` 增加用例:
- `probe(mp3Cover)` → `kind==='audio'`、`hasCover===true`、`codec==='mp3'`、`width===0`、`audio.codec==='mp3'`(关键断言:封面 mjpeg/png 流**没有**被当成视频流,故 `kind` 不为 video)
- `probe(mp3NoCover)` → `kind==='audio'`、`hasCover===false`
- `probe(flacFile / wavPcm / opusOgg)` → `kind==='audio'`
- `probe(samples.h264Aac)` → `kind==='video'`、`hasCover===false`(视频路径不变)
- `probeAudioMetadata(mp3Cover)` → `title==='测试歌曲'`、`artist==='测试艺人'`、`album==='测试专辑'`、`hasCover===true`、`durationSec>0`
- `titleFromUrl` 纯函数:`titleFromUrl('http://h/a/b/%E6%B5%8B%E8%AF%95.mp3')==='测试'`、`titleFromUrl('file:///x/song.flac')==='song'`

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run test/ffprobe.test.ts`
Expected: FAIL(kind/hasCover 字段不存在、样本字段缺失)

- [ ] **Step 4: 实现**

- `FfprobeStream` 增加 `disposition?: { attached_pic?: number }` 与 `format.tags?: Record<string, string>`
- 流选择:视频流 = 首个 `codec_type==='video'` 且 `disposition.attached_pic !== 1`;`hasCover = 存在 attached_pic 流`;无视频流且有音频流 → 音频文件(`kind:'audio'`,视频字段置 0/空串);两者皆无 → reject(中文报错「源不包含可播放的媒体流」)
- `probeAudioMetadata`:同一次 ffprobe JSON 里取 `format.tags`(title/artist/album,大小写原样取 ffprobe 输出)、首个音频流、attached_pic 存在性;title 经 `titleFromUrl` 回退
- `titleFromUrl`:见接口签名,try/catch 包 decodeURIComponent(畸形编码回退原文)

- [ ] **Step 5: 运行测试通过**

Run: `npx vitest run test/ffprobe.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/lib/ffprobe.ts test/helpers/samples.ts test/ffprobe.test.ts
git commit -m "feat: ffprobe 支持音频文件探测与元数据提取"
```

### Task 2: 音频策略链

**Files:**
- Modify: `src/lib/stream-strategy.ts`
- Test: `test/stream-strategy.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `ProbeResult.kind`
- Produces: `Strategy` 扩展——`video: 'copy' | 'transcode' | 'none'`、`audioBitrate?: number | null`、`ar?: number | null`(采样率 clamp,仅转码策略且源 >96k 时为 96000)、`strictExperimental?: boolean`(copy 的 flac/opus 为 true);新导出 `const AUDIO_COPY_CODECS = ['aac', 'mp3', 'flac', 'opus'] as const`;`StrategyOpts` 新增 `audioCopyCodecs?: string[]`;`strategyChain(probe, caps, opts)` 对 `probe.kind==='audio'` 走音频分支
- Produces: 音频策略对象形态——copy:`{ label:'copy', video:'none', audio:'copy', encoder:null, hwDecode:null, decoder:null, strictExperimental }`;转码:`{ label:'sw', video:'none', encoder:null, hwDecode:null, decoder:null, audio:'aac', audioBitrate:192, audioLayout(>2 声道时), ar(>96k 时 96000), scale:null }`

- [ ] **Step 1: 写失败测试**

`test/stream-strategy.test.ts` 增加用例(用手工构造的 `ProbeResult`,含 `kind:'audio'`):
- mp3 源、缺省 opts → 链为 `[copy, sw]`,copy 策略 `video==='none'`、`audio==='copy'`;sw 策略 `audio==='aac'`、`audioBitrate===192`
- flac 源 copy 策略 `strictExperimental===true`;aac 源 copy 策略 `strictExperimental` 为 falsy
- pcm_s16le 源(wav) → 链为 `[sw]` 单步
- `audioCopyCodecs:['aac']` + mp3 源 → 链为 `[sw]`(协商交集生效);`audioCopyCodecs:['aac','mp3','flac','opus']` + mp3 → `[copy, sw]`
- 44100Hz pcm 源转码策略 `ar===null`;96000Hz → `ar===null`;192000Hz → `ar===96000`
- `mode:'sw'` 显式 + mp3 源 → `[sw]`(跳过 copy,与视频语义一致)
- 音频 probe 传入 `strategyChain` 时 `availableQualities(probe)===['origin']`(quality.ts 现状断言,防回归)

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/stream-strategy.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`strategyChain` 开头按 `probeResult.kind==='audio'` 分流到新私有函数 `audioStrategyChain(probeResult, opts)`;实际白名单 = `AUDIO_COPY_CODECS ∩ (opts.audioCopyCodecs ?? 全量)`;`copyAllowed` 判定沿用现有 `quality==='origin' && mode==='auto'`;音频分支不受 caps 影响(无硬编音频,不使用 caps 参数)。视频分支零改动。

- [ ] **Step 4: 运行测试通过**

Run: `npx vitest run test/stream-strategy.test.ts`
Expected: PASS(含既有视频用例)

- [ ] **Step 5: Commit**

```bash
git add src/lib/stream-strategy.ts test/stream-strategy.test.ts
git commit -m "feat: 音频策略链 copy 白名单与能力协商"
```

### Task 3: buildArgs 音频分支

**Files:**
- Modify: `src/lib/ffmpeg-process.ts`(仅 `buildArgs`)
- Test: `test/ffmpeg-process.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `Strategy` 新字段(`video:'none'` / `audioBitrate` / `ar` / `strictExperimental`)
- Produces: 音频会话 ffmpeg 参数契约——输入段无视频解码参数;输出段:
  - 恒以 `-map 0:a:0` 开头(显式对齐 probe 首轨口径,顺带排除封面流)
  - copy:`-c:a copy`(flac/opus 追加 `-strict -2`)
  - 转码:`-c:a aac -b:a 192k`(+ `audioLayout` 时 `-af aformat=channel_layouts=…`;`ar` 时 `-ar 96000`)
  - 尾部:`-map_chapters -1 -f mp4 -movflags empty_moov+default_base_moof -frag_duration 1000000 pipe:1`(音频不用 frag_keyframe;视频分支尾部参数不变)

- [ ] **Step 1: 写失败测试**

`test/ffmpeg-process.test.ts` 增加用例(手工构造音频 Strategy):
- copy(mp3):含 `-map 0:a:0`、`-c:a copy`,不含 `-vn`、不含任何 `-c:v`、不含 `-b:a`;movflags 为 `empty_moov+default_base_moof` 且含 `-frag_duration 1000000`,不含 `frag_keyframe`
- copy(flac):含 `-strict -2`;copy(mp3)不含
- 转码(pcm):含 `-c:a aac -b:a 192k`,不含 `-c:v`/`-vf`;`ar===96000` 时含 `-ar 96000`,`ar===null` 时不含 `-ar`;5.1 布局时含 `-af aformat=channel_layouts=5.1`
- 既有视频用例全部不动、保持通过(回归哨兵)

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/ffmpeg-process.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`buildArgs` 中 `strategy.video === 'none'` 时不进任何视频分支,输出段先推 `-map 0:a:0`,尾部 movflags/frag 参数按 `video==='none'` 分支;音频 copy/转码参数按 Task 3 接口契约。

- [ ] **Step 4: 运行测试通过**

Run: `npx vitest run test/ffmpeg-process.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/lib/ffmpeg-process.ts test/ffmpeg-process.test.ts
git commit -m "feat: buildArgs 音频会话参数分支"
```

### Task 4: session-manager 透传协商参数

**Files:**
- Modify: `src/lib/session-manager.ts`
- Test: `test/session-manager.test.ts`

**Interfaces:**
- Consumes: Task 2 的 `StrategyOpts.audioCopyCodecs`
- Produces: `Session` 新增字段 `audioCopyCodecs: string[]`;`createSession(url, opts)` 的 opts 新增 `audioCopyCodecs?: string[]`(存入会话);`startStream` 内 quality/mode 变更重算链时携带 `audioCopyCodecs: session.audioCopyCodecs`
- Consumes(测试用): 现有 `opts.createProc` 注入点断言生成的策略

- [ ] **Step 1: 写失败测试**

`test/session-manager.test.ts` 增加用例(用本地音频样本文件路径,`setSessionIdleTimeoutForTests` 照旧):
- `createSession(mp3路径, { audioCopyCodecs: ['aac'] })` → `session.audioCopyCodecs` 深等于 `['aac']`,且 `currentStrategy(session)` 起步为 sw(协商跳过 copy)
- 缺省创建 → `session.audioCopyCodecs` 为全量白名单,链为 `[copy, sw]`
- startStream 显式换 mode 触发重算 → 注入的 `createProc` 收到的 strategy 无 copy 残留(重算携带了持久化的协商值)

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/session-manager.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

按接口契约加字段与透传;重算处 `strategyChain(session.probeResult, session.caps, { quality, mode, audioCopyCodecs: session.audioCopyCodecs })`。

- [ ] **Step 4: 运行测试通过**

Run: `npx vitest run test/session-manager.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/lib/session-manager.ts test/session-manager.test.ts
git commit -m "feat: 会话持久化音频编码协商参数"
```

### Task 5: 会话路由 kind 分支

**Files:**
- Modify: `src/server.ts`(仅 `POST /api/sessions`)
- Test: `test/audio-server.test.ts`(新建)

**Interfaces:**
- Consumes: Task 1 probe kind、Task 2 策略、Task 4 createSession opts
- Produces: 请求体新增 `audioCopyCodecs?: string[]`(非数组 → 400「audioCopyCodecs 需为字符串数组」;数组值逐项过滤到内置白名单交集,无需 400);音频会话响应:
  `{ sessionId, kind:'audio', duration, codec(源音频编码), audioCodec(同 codec), sampleRate, channels, outputAudioCodec(copy→源编码,转码→'aac'), streamMode('copy'|'sw'), qualities:['origin'], hwAvailable, requestedQuality, requestedMode }`
  视频会话响应在现字段基础上新增 `kind:'video'`,其余不动

- [ ] **Step 1: 写失败测试**

新建 `test/audio-server.test.ts`,复用 `test/server.test.ts` 的 startServer/afterEach 模式:
- `POST /api/sessions { url: mp3样本 }` → 响应含 `kind:'audio'`、`outputAudioCodec==='mp3'`(copy)、`qualities` 深等于 `['origin']`、`streamMode==='copy'`、`sampleRate>0`
- `{ url: wav样本, audioCopyCodecs: ['aac'] }` → `outputAudioCodec==='aac'`、`streamMode==='sw'`
- `{ url: mp3样本, audioCopyCodecs: 'x' }` → 400
- `{ url: mp3样本, quality: '720p' }` → 400(现有不可用路径)
- `{ url: h264Aac样本 }` → `kind:'video'`,且其余字段与既有断言一致(视频回归)

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/audio-server.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

`createApp` 的 sessions 路由:解析并过滤 `audioCopyCodecs` 透传 `createSession`;响应按 `session.probeResult.kind` 组装音频/视频两形态;画质档校验对音频自然走「不可用」路径(qualities 只剩 origin,零改动)。

- [ ] **Step 4: 运行测试通过**

Run: `npx vitest run test/audio-server.test.ts test/server.test.ts`
Expected: PASS(两者)

- [ ] **Step 5: Commit**

```bash
git add src/server.ts test/audio-server.test.ts
git commit -m "feat: 会话创建支持音频与编码协商"
```

### Task 6: 流路由音频响应头

**Files:**
- Modify: `src/server.ts`(仅 `GET /api/sessions/:id/stream`)
- Test: `test/audio-server.test.ts`

**Interfaces:**
- Consumes: Task 5 的会话 kind;`currentStrategy(session)`
- Produces: 音频会话流响应——请求时**不**设任何头;首个数据回调时设 `Content-Type: audio/mp4` 与 `X-Fmp4-Output-Codec`(copy → `session.probeResult.audio.codec`,转码 → `'aac'`);视频会话分支与今天逐字节一致(同步设 `Content-Type: video/mp4`,不加新头)。错误在首字节前到达时音频响应以无头状态 end(客户端按空响应走恢复链)

- [ ] **Step 1: 写失败测试**

`test/audio-server.test.ts` 增加:
- mp3 会话(copy)取流:响应头 `content-type` 含 `audio/mp4`、`x-fmp4-output-codec === 'mp3'`,且 body 前 64KB 含 `ftyp`
- `audioCopyCodecs: ['aac']` 的 mp3 会话(协商跳 copy,链 [sw-aac])取流:头 `x-fmp4-output-codec === 'aac'`(协商路径,非降级路径,但同样断言头的实际性)
- 视频会话取流:响应头**无** `x-fmp4-output-codec`、`content-type` 含 `video/mp4`(视频逐字节不变哨兵)

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/audio-server.test.ts`
Expected: FAIL

- [ ] **Step 3: 实现**

流路由按 `session.probeResult.kind` 分支:视频路径代码原样保留;音频路径把两个 setHeader 移入 `startStream` 的 onData 首次回调(局部 `headersSent` 标志)。

- [ ] **Step 4: 运行测试通过**

Run: `npx vitest run test/audio-server.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/server.ts test/audio-server.test.ts
git commit -m "feat: 音频流响应头按实际输出编码下发"
```

### Task 7: metadata / cover 端点

**Files:**
- Create: `src/lib/cover-art.ts`
- Modify: `src/server.ts`(新增两条 GET 路由)
- Test: `test/cover-art.test.ts`(新建)、`test/audio-server.test.ts`(路由)

**Interfaces:**
- Consumes: Task 1 的 `probeAudioMetadata`
- Produces: `src/lib/cover-art.ts` 导出 `getCoverArt(url: string): Promise<Buffer | null>`(null = 无封面;内置 LRU 缓存,键 url,总字节上限 8MB,超限逐出最旧);路由:
  - `GET /api/audio/metadata?src=…` → `200 { title, artist, album, durationSec, hasCover }`;探测失败或无音频流 → 400 `{ error }`;缺 src → 400
  - `GET /api/audio/cover?src=…` → `200 Content-Type: image/jpeg` + `Cache-Control: public, max-age=3600`;无封面 → 404 `{ error }`;缺 src → 400

- [ ] **Step 1: 写失败测试(lib)**

`test/cover-art.test.ts`:
- `getCoverArt(mp3Cover)` → Buffer 非空、以 `0xFF 0xD8` 开头(jpeg 魔数)
- `getCoverArt(mp3NoCover)` → `null`
- 连续两次调用同 url → 返回深相等 Buffer(缓存命中,不重复提取)

- [ ] **Step 2: 写失败测试(路由)**

`test/audio-server.test.ts` 增加:
- `GET /api/audio/metadata?src=<mp3Cover 本地路径>` → `title==='测试歌曲'`、`hasCover===true`
- `GET /api/audio/metadata`(缺参)/ `src=<wav 样本>`(wav 无 tags,title 回退文件名)→ 分别 400 / 200 且 `title` 为去扩展名文件名
- `GET /api/audio/cover?src=<mp3Cover>` → 200 且 `content-type` 含 `image/jpeg`;`src=<mp3NoCover>` → 404;缺参 → 400

- [ ] **Step 3: 运行确认失败**

Run: `npx vitest run test/cover-art.test.ts test/audio-server.test.ts`
Expected: FAIL

- [ ] **Step 4: 实现**

- `cover-art.ts`:提取命令 `['-v','error','-ss','0','-i',normalizeLocalhostUrl(url),'-map','0:v:0','-frames:v','1','-vf','format=yuvj420p','-c:v','mjpeg','-f','image2pipe','pipe:1']`,spawn 带 `windowsHide:true`,15s 超时 kill(参照 `ffprobe.ts` 的 timer 写法),stderr 尾部进错误信息;缓存命中前先 `probeAudioMetadata` 判 `hasCover`(false 直接 null,不 spawn)
- `server.ts` 两条路由为薄壳:参数校验 → 调 lib → 响应;日志照 `log.info/error('audio', …)`

- [ ] **Step 5: 运行测试通过**

Run: `npx vitest run test/cover-art.test.ts test/audio-server.test.ts`
Expected: PASS

- [ ] **Step 6: Commit**

```bash
git add src/lib/cover-art.ts src/server.ts test/cover-art.test.ts test/audio-server.test.ts
git commit -m "feat: 音频元数据与内嵌封面提取端点"
```

### Task 8: 音频 e2e 与生命周期共用验证

**Files:**
- Test: `test/audio-e2e.test.ts`(新建)

**Interfaces:**
- Consumes: Task 1–7 全部产物;`ensureSamples()` 音频字段;`startServer` / `setIdleConfirmDelayForTests`

- [ ] **Step 1: 写失败测试**

`test/audio-e2e.test.ts`(真实 server + 真实 ffmpeg):
- **渐进输出**:mp3 会话取流,分两次 `reader.read()` 且数据均非空、间隔读取仍有新数据(锁 `-frag_duration` 分片行为;一次性吐完即失败)
- **init segment 为音频单轨**:首个 chunk 起的 init 段(前 64KB 内)含 `'soun'` handler 且不含 `'vide'`(封面/视频轨混入即失败,锁 Review Focus 1)
- **seek**:同会话先取 `start=0` 再取 `start=0.5`,两次都正常出流、头一致
- **空闲状态机共用**:`setIdleConfirmDelayForTests(500)` 起服务 → 建 mp3 会话 → 等待 >1s 无 idle 事件 → 删会话 → idle 事件到达(锁「音频会话阻塞/恢复 idle」)
- **stop 清理**:活跃 mp3 流存在时 `server.stop()` 正常返回(stop → destroyAllSessions 覆盖音频会话)

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/audio-e2e.test.ts`
Expected: 视任务完成度 FAIL 或部分 PASS(此前任务已实现的断言通过,新断言失败)

- [ ] **Step 3: 修复至全部通过**(若前面任务有缺口,在本任务内补齐)

- [ ] **Step 4: 运行测试通过 + 全量回归**

Run: `npx vitest run`
Expected: 全部 PASS(既有视频测试无一失败)

- [ ] **Step 5: Commit**

```bash
git add test/audio-e2e.test.ts
git commit -m "test: 音频流 e2e 与生命周期共用验证"
```

### Task 9: player-core 音频支持

**Files:**
- Modify: `src/client/player-core.ts`

**Interfaces:**
- Consumes: Task 5/6 的响应字段(`kind`、`X-Fmp4-Output-Codec` 头)
- Produces(后续 Task 11 使用):
  - `PlayerCoreCreateOptions` 新增 `kind?: 'video' | 'audio'`(缺省 video)
  - `SessionMeta` 新增 `kind?: 'video' | 'audio'`、`outputAudioCodec?: string | null`
  - 导出 `AUDIO_COPY_MIMES: readonly { codec: 'aac'|'mp3'|'flac'|'opus'; mime: string }[]`(aac→`mp4a.40.2`、mp3→`mp3`、flac→`flac`、opus→`opus`)
  - `PlayerCoreCallbacks` 新增 `onPlayBlocked?(): void`;`PlayerCore` 新增 `retryPlay(): void`(video.play() 一次,catch 忽略)
  - 音频建流契约:`startStreamAt` 在 `meta.kind==='audio'` 时先 fetch 流(响应头到达)→ mime = 按 `x-fmp4-output-codec` 映射的 `audio/mp4; codecs=…`(`isTypeSupported` 兜底 aac mime)→ 再建 MediaSource/addSourceBuffer → 泵 body;视频路径流程不变
  - `create()` 在 `kind==='audio'` 时请求体附 `audioCopyCodecs: AUDIO_COPY_MIMES.filter(m => MediaSource.isTypeSupported(m.mime)).map(m => m.codec)`(在 MS 环境不可用时回退全量白名单)

- [ ] **Step 1: 实现**(纯 TS 改造,MSE 无法在 node 单测;由 Task 8 e2e 与 Task 11 冒烟覆盖行为)

按接口契约改造;`startStreamAt` 的 fetch 与 MediaSource 建立顺序按 kind 分支,泵读/水位线/seek 重建/恢复逻辑共用;`play()` 的 catch 里追加 `this.cb.onPlayBlocked?.()`(视频路径无人订阅,行为不变);日志沿用 `logTag`,音频创建日志打 `kind=audio codec=<输出编码>`。

- [ ] **Step 2: 验证**

Run: `npm run typecheck && npx vitest run`
Expected: typecheck 通过、全部既有测试 PASS(纯加法)

- [ ] **Step 3: Commit**

```bash
git add src/client/player-core.ts
git commit -m "feat: PlayerCore 支持音频会话与响应头建流"
```

### Task 10: 前端取色纯函数

**Files:**
- Create: `src/client/color-extract.ts`
- Test: `test/color-extract.test.ts`(新建)

**Interfaces:**
- Produces: `export interface Rgb { r: number; g: number; b: number }`;`export function extractPrimaryColor(img: { data: Uint8ClampedArray | number[]; width: number; height: number }): Rgb | null`(null = 无有效像素)

- [ ] **Step 1: 写失败测试**

`test/color-extract.test.ts`(node 无 DOM,直接喂 `{data,width,height}` 形状):
- 全红像素(255,0,0) → 返回 r 明显大于 g/b(r>200, g<80, b<80)
- 全白(255,255,255)与全黑(0,0,0)混合 → `null`(近白/近黑全部被滤除)
- 2x2 空 data → `null`

- [ ] **Step 2: 运行确认失败**

Run: `npx vitest run test/color-extract.test.ts`
Expected: FAIL(模块不存在)

- [ ] **Step 3: 实现**

算法:步长采样(步长使总采样 ~2–4k 像素)→ 滤除近白(亮度>240)/近黑(<16)与低饱和(max-min<24)→ 按 RGB 高 4bit 量化入桶 → 取最大桶内像素均值。

- [ ] **Step 4: 运行测试通过**

Run: `npx vitest run test/color-extract.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/client/color-extract.ts test/color-extract.test.ts
git commit -m "feat: 封面主色提取纯函数"
```

### Task 11: 音频播放器页面

**Files:**
- Create: `src/client/audio.html`、`src/client/audio.css`、`src/client/audio-entry.ts`、`src/client/audio-ui.ts`
- Create: `src/client/icons/default-cover.svg` + `src/client/icons.ts` 注册
- Modify: `vite.config.client.ts`(rollup input 增加 `audio`)

**Interfaces:**
- Consumes: Task 9 的 `PlayerCore`(kind 选项/retryPlay/onPlayBlocked)、Task 10 的 `extractPrimaryColor`、`volume-persist.ts`、`clientLog`、`loadWaterConfig` 同款逻辑(从 player-entry 提取或复制,保持两端默认 45/15)
- Produces: `/audio.html` 页面;`mountAudioUI` 入口签名:
  ```ts
  export interface AudioUIOptions {
    root: HTMLElement;
    core: PlayerCore;
    callbacks: PlayerCoreCallbacks;
    info: { title: string; artist: string | null; album: string | null; hasCover: boolean };
    coverUrl: string | null;   // hasCover 时为 /api/audio/cover?src=…
  }
  export function mountAudioUI(opts: AudioUIOptions): void
  ```

- [ ] **Step 1: audio.html 骨架**

参照 `player.html` 结构:`<div id="app">` + `<script type="module" src="/audio-entry.ts">`;`audio.css` 由 entry `import './audio.css'` 引入(与 player-entry 同款)。

- [ ] **Step 2: audio-ui.ts 构建 UI**

DOM 结构(全部 TS 动态构建,与 player-ui.ts 同风格):
- 全屏 `<canvas class="audio-bg">`:封面加载成功后 `drawImage` 到 64×64 离屏 canvas → `extractPrimaryColor` → 渐变底色 = `mix('#ffffff', primary, 0.6)`(hex 混色小函数放 audio-ui 内)到 `#ffffff`;无封面/取色失败 → `#EFF2FF` 到 `#ffffff`;`window resize` 重绘(300ms 节流)
- 旋转 CD:`.cd-disc`(默认封面 SVG 或封面图圆形裁切);CSS `animation: cd-spin 20s linear infinite`,`animation-play-state` 由 video `play`/`pause` 事件切换;无歌曲信息行时 CD 居中
- 信息区:歌名 / 专辑 / 艺人三行,null 值隐藏对应行
- 播放条:顶部细进度条(缓冲灰底 + 播放进度 + 拖拽圆点,pointerdown/move/up——桌面鼠标交互,无 touch 分支)、时间「当前 / 总时长」(复用 player-core 的 `formatTime` 需导出或本地复制,二者取一)、居中播放/暂停圆钮(复用 icons.ts 的 play/pause)、音量图标(mute/unmute 切换)+ 音量滑条(`loadVolumeCache`/`saveVolumeCache` 接入,语义:图标点击切静音,取消静音恢复缓存音量)
- 「点击起播」覆盖层:`core` 的 `onPlayBlocked` 回调显示,点击调 `core.retryPlay()`;loading 态(loader)由 `onLoading` 驱动,与覆盖层互斥
- 进度条拖拽语义与视频页一致:拖动中抑制进度回写,pointerup 才 `core.seek(t)`

- [ ] **Step 3: audio-entry.ts 装配**

URL 参数:`src`(必需,缺失显示「缺少 src 参数」)、`autoplay`(默认 1)、`volume`/`mute`(解析逻辑与 player-entry 同款)、`highwater`/`lowwater`(同款校验)。流程:fetch `/api/audio/metadata?src=`(失败显示错误文案)→ PlayerCore.create(src, { kind:'audio', 水位线 }, callbacks) → mountAudioUI → core.start(0, autoplay)。

- [ ] **Step 4: vite 配置与图标注册**

`vite.config.client.ts` input 加 `audio: …audio.html`;`icons.ts` 增加 default-cover 条目(`?raw` 内联,SVG 用 `currentColor` 体系外的固定色——唱片底色场景)。

- [ ] **Step 5: 验证构建与页面可服务**

Run: `npm run build && npx vitest run test/server.test.ts`
Expected: 构建通过;`dist/client/audio.html` 存在并被静态服务(server.test 的 dist/client 断言模式);在此基础上 `test/audio-server.test.ts` 追加一条:`GET /audio.html` → 200 且 body 含 `audio-entry`

- [ ] **Step 6: Commit**

```bash
git add src/client/audio.html src/client/audio.css src/client/audio-entry.ts src/client/audio-ui.ts src/client/icons/default-cover.svg src/client/icons.ts vite.config.client.ts test/audio-server.test.ts
git commit -m "feat: 音频播放器页面"
```

### Task 12: demo 入口与文档同步

**Files:**
- Modify: `public/index.html`、`public/demo.js`、`README.md`、`AGENTS.md`

**Interfaces:**
- Consumes: Task 11 的 `/audio.html?src=…` 页面契约

- [ ] **Step 1: demo 页音频入口**

`index.html` 在 URL 输入上方加媒体类型单选(视频/音频,默认视频);`demo.js` 读取选中值:`audio` 时 `buildEmbedUrl` 改为 `/audio.html?src=<encodeURIComponent(v)>`,错误提示文案改「请输入音频 URL」,嵌入代码示例的 iframe 属性保持 `allow="autoplay; fullscreen"`。

- [ ] **Step 2: README 更新**

- 功能说明加音频支持一段(copy 白名单 / 转码 AAC 192k / 音频版 fMP4)
- API 表补 `GET /api/audio/metadata`、`GET /api/audio/cover`、`POST /api/sessions` 的 `kind` 响应字段与 `audioCopyCodecs` 参数、流响应头 `X-Fmp4-Output-Codec`
- 前端页参数表补 `/audio.html`(`src` 等)

- [ ] **Step 3: AGENTS.md 更新**

- 架构段补一句:音频会话同链路(kind 分支),copy 白名单 aac/mp3/flac/opus → sw-aac 192k
- 踩坑记录补两条:attached_pic 封面流会被当成视频流(探测必须排除、输出必须 `-map 0:a:0`);纯音频 fMP4 不能用 `frag_keyframe`(无视频关键帧,需 `-frag_duration`)

- [ ] **Step 4: 全量验证**

Run: `npm test`
Expected: build 成功 + 全部测试 PASS

- [ ] **Step 5: Commit**

```bash
git add public/index.html public/demo.js README.md AGENTS.md
git commit -m "docs: 音频播放能力文档与 demo 入口"
```
