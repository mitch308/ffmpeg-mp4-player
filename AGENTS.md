# AGENTS.md

## 常用命令

- `npm run dev` — 零构建开发编排（`scripts/dev.mjs`）：后端 `tsx watch src/bin.ts` 源码直跑（固定 `--port 21000`，仅 dev 传参，生产 CLI 端口逻辑不变；源码改动自动重启，前端凭恢复链自动接上）+ vite dev server 前端（固定 `:5273`，`strictPort`；CSS 真 HMR，TS 改动整页刷新；`/api` 全量代理到后端）。入口 `http://localhost:5273/`（demo，publicDir 指仓库根 `public/`）、`/player.html`、`/audio.html`。`public/` 静态文件改动无热更需手动刷新；`childProcess` 模式依赖 `dist/child.cjs`，属构建路径，dev 不构建。
- `npm start` — 启动 CLI（`node dist/bin.cjs`）；开发用 `npm run dev`，起构建产物时先 `npm run build`
- `npm run build` — vite 四连构建（主库 es+cjs → `dist/index.*`，child → `dist/child.cjs`，bin → `dist/bin.cjs`，前端 → `dist/client/`）
- `npm test` — 运行 vitest（先自动构建：`npm run build && vitest run`）
- 跑单个测试文件：`npx vitest run test/ffmpeg-process.test.ts`
- 无 lint；`npm run typecheck` 校验两端 TS（根 tsconfig 面向 Node，`tsconfig.client.json` 面向 DOM）。运行时唯一依赖是 `express`。
- `FFMPEG_HW_ENCODER=none npm start` 强制软件编码；也可设为具体编码器名（如 `h264_qsv`）。不设置时探测顺序：nvenc > qsv > amf > vaapi > videotoolbox > libx264。

## ffmpeg/ffprobe 二进制

二进制不入库。测试用 ffmpeg 来自 devDependency `ffmpeg-static`/`ffprobe-static`；运行时路径经 `src/lib/ffmpeg-path.ts` 解析链（显式配置 > `FFMPEG_PATH`/`FFPROBE_PATH` 环境变量 > static 包）。绝不要调用系统 ffmpeg 或硬编码路径。

## 架构

调用链：`src/index.ts`（startServer API）→ `src/server.ts`（Express app 工厂）→ `src/lib/session-manager.ts`（内存 sessions Map，5 分钟空闲清理）→ `src/lib/ffmpeg-process.ts`（spawn；fMP4 通过 stdout 输出）。子进程模式经 `src/child.ts` fork + IPC 回报端口；杀进程树统一走 `src/lib/kill-tree.ts`。

- 日志统一走 `src/lib/logger.ts`：格式恒为 `[fmp4][<组件>:<上下文>] <消息>`，服务端禁止直接 `console.*`；`startServer({ logger })` 可注入自定义日志函数，子进程模式经 IPC（`type:'log'` 消息）转发回父进程统一输出——IPC 发送必须走 `src/lib/ipc-safe.ts`（不可序列化消息/通道竞态会抛错杀死子进程）。前端日志在 `src/client/logger.ts`（console + 批量 POST /api/logs），与服务端同一前缀体系。
- `startServer` 返回 `PlayerServer`（`src/config.ts`，继承 EventEmitter）：`start`/`stop`/`idle`/`busy`/`crash` 生命周期事件，on/once/off 有 TS 类型约束。`start` 在 resolve 后用 setImmediate 延迟一拍发出（保证 await 后挂监听不丢）；`stop()` 幂等，仅首次真实关闭并发事件；`crash` 仅子进程模式（子进程意外退出，`stopping` 标志排除 stop() 发起的退出）——本进程模式不发 crash，http server 运行期 error 只走 error 日志。
- 空闲/繁忙状态机在 `src/lib/idle-monitor.ts`：口径 = **无任何会话**（暂停/断连期间会话存在，不误判，`test/pause-alive.test.ts` 锁定），Map 变空后经 10s 确认期发 `idle`（边缘触发），IDLE 态新会话立即发 `busy`；确认期内建会不产生状态转变。本进程模式由 `startInProcess` 内接线；子进程模式状态机跑在子进程内，状态转变经 IPC（`type:'idle'`）上报父进程发事件，确认延迟经环境变量 `FFMPEG_PLAYER_IDLE_CONFIRM_MS` 注入（测试用）。会话数量变化通知走 `session-manager.onSessionCountChange`（多订阅，返回退订函数），monitor 订阅后必须立即评估初始会话数（启动空转也要进确认期）。**子进程模式 idle 消息可能先于 ready 到达**（确认期短于子进程硬件探测时长）：父进程缓存 pendingIdle，实例就绪后 setImmediate 延迟一拍补发（直接补发会在 startServer resolve 前发事件，调用方挂不上监听）。
- `server.getStatus()` 状态快照（`src/config.ts` 的 `PlayerServerStatus`）：port/url/pid/childProcess/stopped/idle/activeSessions/hw/uptimeSec。子进程模式的会话数由子进程经 IPC（`type:'sessions'`）持续上报缓存，硬件能力随 ready 消息一次性携带（缺失回退父进程自行探测）。
- 读泵水位线（`PlayerServerOptions.readHighWaterSec/readLowWaterSec`，默认 45/15）经 `resolveWaterConfig` 校验（0 < low < high ≤ 600，非法抛错），由 `GET /api/player-config` 下发前端；播放器页 URL 参数 `highwater`/`lowwater` 可逐页覆盖，非法组合整体回退默认。水位线可配但不可删（AGENTS.md 踩坑记录），两端默认值常量保持一致勿单方面改动。

- `src/lib/stream-strategy.ts` 和 `ffmpeg-process.ts` 里的 `buildArgs` 是纯函数——新的决策逻辑放在这里，便于单测。
- 每个会话的策略链：copy（remux 直通）→ hw（硬编）→ sw（软编），只在策略**尚未输出任何字节**时失败才降级（把两份 fMP4 混进同一响应流会损坏数据）。
- 音频会话（`probeResult.kind === 'audio'`）与视频共用同一套会话/流/seek/恢复机制与生命周期事件，策略链为 copy（白名单 `aac/mp3/flac/opus` 只 remux，客户端可经 `audioCopyCodecs` 协商收窄）→ sw-aac 192k（白名单外转码，多声道强制标准布局，>96kHz clamp 96k）；前端 `/audio.html` 按流响应头 `X-Fmp4-Output-Codec` 建 SourceBuffer（防 copy 降级后 mime 失配）。
- 输出不变式：视频恒为 H.264；音频为 AAC（拷贝或转码）或不存在。源必须是 H.264 8bit yuv420p 才有直通资格。
- 硬件编码采用「混合」管线（`-hwaccel` 硬解提示 + 硬件编码器）；全 GPU 帧驻留方案已实测并被有意放弃（见 `src/lib/hw-accel.ts` 注释）。
- 构建：三个 vite 配置（主库/child/bin）均设 `copyPublicDir: false`——`public/` 经 package `files` 直接发布，拷进 `dist/` 只会让包体积翻倍。
- 前端播放器源码在 `src/client/`（TS，无运行时框架），经 `vite.config.client.ts` 构建到 `dist/client/`，server 静态服务按 `public/` → `dist/client/` fallback；`public/` 只剩 demo 页（iframe 嵌入 `/player.html`）。图标在 `src/client/icons/`（`?raw` 内联注入保留 currentColor）。

## 踩坑记录

- Windows 上 Node `child_process`（spawn/execFile/fork）默认 `windowsHide: false`，每个控制台程序子进程（ffmpeg/ffprobe/taskkill/node）都会新建控制台窗口，进程退出即关闭——表现为测试时终端窗口不停闪现。所有子进程调用点必须带 `windowsHide: true`（POSIX 无操作，跨平台安全）；`ForkOptions` 类型未收录该选项（运行时会透传给 spawn），需用 `...({ windowsHide: true } as object)` 展开绕过 TS 多余属性检查。

- Windows 上杀 ffmpeg 必须用 `taskkill /pid X /T /F`（杀进程树）；直接 `proc.kill()` 会留孤儿进程。用 `src/lib/ffmpeg-process.ts` 里现成的异步 spawn 写法——不要改成同步。
- Seek = 杀旧 ffmpeg + 带 `-ss` 重新拉起。新的流请求不能杀掉不是自己启动的进程：调用方需比较 `session.process` 身份（见 `src/server.ts` 的 close handler）。
- ffmpeg 自然退出时必须清掉 `session.process = null`，否则空闲清理定时器会无限续期，导致会话泄漏。
- stdout 管道必须用 `pipe:1`（不能是 `-`），且要用 fMP4 的 movflags（`frag_keyframe+empty_moov+default_base_moof`）；普通 mp4 输出到管道会破坏 MSE。
- 必须带 `-map_chapters -1`：MKV 章节表会被 mov muxer 写成 QuickTime 章节文本轨（`gmhd`+`tref chap`），Chrome MSE 的 fMP4 解析器拒绝含该轨的 init segment。
- 环绕声源转 AAC 必须经 `aformat=channel_layouts=5.1/7.1` 强制标准布局：ffmpeg AAC 编码器对 `5.1(side)` 等布局会写出 `channelConfiguration=0`（声道信息放 PCE）的 ASC，Chrome MSE 拒绝。立体声/单声道源不需要。
- 音频文件的**内嵌封面**在 ffprobe 输出里是 `codec_type === 'video'` 且 `disposition.attached_pic === 1` 的流（mp3/flac 均如此）：「取首个视频流」会把封面当视频流（探测错乱、转码把封面图当视频编进输出）。探测必须排除 attached_pic，音频输出必须 `-map 0:a:0` 显式映射（`-vn` 不够稳）。
- 纯音频 fMP4 **不能用 `frag_keyframe`**：分片切点依赖视频关键帧，音频流要么逐 AAC 帧分片（moof 开销超载荷）要么不分片破坏流式性；必须显式 `-frag_duration 1000000`（1s）。同理封面提取命令不要带 `-ss`：mp3 的 attached_pic 包位于 ID3 附近 seek 边界，输入 seek 会随机丢帧。
- 以上两类问题在浏览器端均只表现为 `CHUNK_DEMUXER_ERROR_APPEND_FAILED`（UI 上是泛泛的"播放错误"），服务端与 console 都无报错——遇到"播放失败但无日志"先用无头浏览器对 init segment 做最小 append 实验。
- QSV 硬解必须用显式解码器（`-c:v hevc_qsv` 等，见 `src/lib/hw-accel.ts` 的 `decoderByCodec`），不要用 `-hwaccel qsv` 提示：提示路径 + 硬件编码器组合存在每帧表面泄漏（内存 ~48MB/s 增长，数分钟后 ffmpeg 无声崩溃，表现为播放中途断流且无任何日志）；显式解码器稳定且约 3-4x 实时。其他厂商（nvenc/amf）未经本机验证，暂保留 -hwaccel 提示。
- 客户端 `pumpReader` 的水位线（45s 暂停 / 15s 恢复）不能删：转码速度远快于实时，无水位线时缓冲无上限增长，配额自救分支会被**正常文件**触达——表现为停泵-涓流自平衡、播放追平缓冲即停顿（现语义见下条「配额压力 = 停泵自愈」，不再丢 chunk）；水位线保证领先 ≤45s，配额分支对正常文件零触达。
- 配额压力 = 停泵自愈（`src/client/quota.ts` 纯函数三态决策）：QuotaExceededError 时分片无条件回队头——可驱逐（缓冲起点 < 播放头 20s 前）就单周期 `sb.remove`；无可驱逐就停泵（`quotaParked`，1s 定时器是恒定唤醒源，暂停态没有 timeupdate）；buffered 为空走恢复链。任何分支不丢分片（丢分片 = buffered 空洞 = 撞洞卡死的种子）。park 播放头冻结且 5s 无进展 → 走恢复链逃生，杜绝"既不续播也不报错"的静默挂死。正常文件配额分支零触达（水位线保证领先 ≤45s ≪ 配额）。病态文件（时间戳损坏致 MSE 内部核算异常膨胀）会进入涓流自平衡；日志降噪 = 压力期首条 warn + 缓解/销毁时汇总。
- 工具脚本（.mjs）解析 CLI 路径必须用 `createRequire(...).resolve()` 只取字符串路径，**绝不能 `require('tsx/cli')`**：那是 ESM CLI 模块，加载即执行其顶层参数解析——拿宿主 process.argv 当 tsx 参数，找不到脚本后 `process.exit(0)`，整个编排进程静默消失（无报错无日志，exit 0）。vite 的 exports 不暴露 bin 入口，需 `resolve('vite/package.json')` 定位包目录再拼 `bin/vite.js`。
- vite dev（非 middlewareMode）会把 **stdin EOF 当 SIGTERM**：`setupSIGTERMListener` 除挂 SIGTERM 外还挂 `process.stdin.on('end')` → `server.close()` 后**无条件 `process.exit()`**。宿主 stdin 关闭的场景（CI/后台任务/管道）会在启动后数百毫秒内静默自杀。编排脚本 spawn 子进程时 stdin 必须用父进程持有的 pipe（`stdio: ['pipe', ...]` 且永不关闭）。另：vite 默认绑 `localhost`（Windows 上常解析为 ::1），`127.0.0.1` 直连会被拒——dev 配置显式 `server.host: '127.0.0.1'`。
- 0s-seek 竞态 = 逻辑播放位 + 值匹配自拨：`video.load()` 会把 currentTime 重置为 0，重建窗口内（`rebuilding`）任何恢复点/换档位置必须经 `logicalPosition()`（= `pendingSeekStart ?? currentTime`）取值，否则流被重建到片头（实测尾部 seek 后落在 0s）。程序化拨头在 `loadedmetadata` 执行，其 seeking 事件由 onSeeking 的**值匹配**识别（目标 ≈ `pendingSeekStart` ±0.25s）——不要改回布尔标志（`selfSeeking` 已删）：标志会被窗口内其他 seeking 事件误消费，真实自拨反被当作用户 seek 而误重建。autoPlay 的消费必须避开拨头落地前：canplay 守卫须同时含 `rebuilding || pendingSeekStart !== undefined`（teardown→sourceopen 窗口内 pendingSeekStart 短暂为 undefined，旧媒体翻腾出的 canplay 会在位置 0 消费 autoPlay，拨头后无人补播——实测尾部 seek 冻结在落点），补播挂 seeked 值匹配处（此时 readyState 已 4、canplay 不再触发）。
- QSV 路径缩放必须用普通 `scale`，不要用 `scale_qsv`：后者运行时损坏（"Impossible to convert between the formats"+"Function not implemented"）；普通 scale + 显式 qsv 解码器可用（get_format 协商让解码器输出系统内存帧，硬解仍生效）。结论基于 ffmpeg 6.1.1 实测，升级 7.x 需复验（见 `src/lib/hw-accel.ts` 的 `scaleHwFilter` 注释）。
- 客户端流中断走自动恢复（`handleStreamFailure`：先同会话重连，连续失败达阈值或遇 404 时用保留的 sourceUrl **重建会话**，指数退避约 47s 窗口，参数在 `src/client/recovery.ts` 纯函数），不要改回直接 setError：数小时长片播放中瞬时网络抖动（切后台被系统/浏览器切断、休眠唤醒等）与服务重启（宿主监听 crash 后重启，客户端重试自动接上）都不应终局报废播放。HTTP 错误（404/5xx）也走恢复链而非终态 fail。
- 半开连接清理：网络级静默死亡（断电/拔网线/休眠，无 FIN/RST）时暂停中的流连接在应用层完全静默，探测不到对端死亡，且 scheduleCleanup 见 process 非空无限续期——ffmpeg 会残留到 server.stop()（`test/pause-alive.test.ts` 半开用例固化）。修复 = 服务端 TCP keepalive（`src/lib/tcp-keepalive.ts`，`connectionKeepAliveSec` 选项，默认 30s，0 禁用）：内核代替应用 ACK 探测包，健康长暂停不受影响，死亡后走 req close 清理链。同机无法端到端复现内核级死亡探测（同机内核会代替死亡方 ACK 探测包），keepalive 测试只验证接线。

## 测试

vitest 运行 `test/*.test.ts`（`npm test` 先自动构建再跑）；样本生成与 e2e 均拉**真实的 ffmpeg**（来自 ffmpeg-static）。e2e 测试会启动真实 server（`port: 0`，随机空闲端口）。`hw-accel.detect.test.ts` 和 `hw-pipeline.test.ts` 依赖本机 GPU/驱动——那里的硬件相关失败可能是环境问题，而非代码 bug。

## 约定

- 注释、日志、测试名都用中文。保持同一风格。
