# 纯浏览器环境音频元数据方案(music-metadata)

> 状态:**暂缓实施**的前瞻设计。当前版本(ffprobe 方案)已覆盖歌名/专辑/艺人/封面/歌词;本文档供将来把提取迁到纯浏览器环境时直接照做。写作日期:2026-12-01,数据均当时实测。

## 背景

音频预览页当前的元数据(标题/艺人/专辑/歌词)由服务端 `/api/audio/metadata` 经 ffprobe 提取,封面经 ffmpeg 提取。纯浏览器方案 = 前端直接从文件服务解析元数据,不依赖播放服务的提取端点。适用场景:

- 播放服务不参与文件预览(宿主只想给文件地址,前端独立完成)
- 减少一次服务端往返
- 前端离线/独立部署形态

## 库选型结论(2026-12 实测)

**music-metadata**(Borewit,MIT):

| 维度 | 数据 |
|---|---|
| 下载量 | **1152 万次/月**(npm API 近 30 天),音频元解析领域事实标准 |
| 版本 | latest 13.0.3,v8 起纯 ESM(vite 原生支持);老的 `music-metadata-browser` 已废弃,浏览器能力合并进主包 |
| 浏览器 API | `parseWebStream(webStream, fileInfo, options)` / `parseBlob(blob)` 均标注 "Node.js and browsers";`parseFile` 仅 Node |
| 歌词 | **官方支持 LRC / SYLT(同步歌词)/ USLT(非同步歌词)**,`common.lyrics` 汇总;映射覆盖 USLT+SYLT(mp3)、`©LYR`(m4a)、`LYRICS`+`UNSYNCEDLYRICS`(flac/ogg)、`WM/Lyrics`(wma)——**SYLT 与 APE 标签是 ffprobe 路径不具备的能力** |
| 封面 | `common.picture`(二进制 + mime),全容器 |
| 注意 | 顺序流(`parseWebStream(fetch body)`)会顺序读穿文件——mp3 需要尾部 ID3v1、m4a 的 moov 可能在尾部,**顺序流 = 整文件下载**。官方已知 issue(#2455):不传 size 时部分 mp3 解析不出 ID3v1 |

**远程 URL 不整文件下载的正确姿势**:`@tokenizer/http`(同作者,strtok3 tokenizer 的 HTTP Range 实现,2018 年起维护):

> "The range request mechanism will ensure only the data is downloaded, which is actually being read, and data ignored will not be downloaded."

```ts
import * as mm from 'music-metadata';
import { makeHttpTokenizer } from '@tokenizer/http';

const tokenizer = await makeHttpTokenizer(new URL(audioUrl));
const metadata = await mm.parseFromTokenizer(tokenizer);
```

对比过的新方案 `streaming-http-token-reader`(chunked HTTP reads)月下载仅 77 次,不选。

## 前置条件(硬性)

浏览器直连文件服务时,**文件服务必须返回以下 CORS 头**(@tokenizer/http 官方要求):

```
Access-Control-Allow-Origin: <宿主页源或 *>
Access-Control-Allow-Methods: GET,HEAD,OPTIONS
Access-Control-Allow-Headers: Content-Type, Range
Access-Control-Expose-Headers: Content-Length, Content-Range
```

且必须支持 **HEAD 请求与 Range 请求(206)**。不支持 Range 的源无法做按需读取——**纯浏览器方案在这些源上直接不可用**(没有服务端 ffprobe 兜底)。这是它与当前 ffprobe 方案的本质差距,决定迁移前必须先确认宿主文件服务的 CORS/Range 能力。

## 接入设计(到时照此实施)

1. **依赖**:`music-metadata` + `@tokenizer/http` 进前端依赖,vite 打进 audio 页 bundle(预估 gzip 后 ~50-80KB,仅音频页加载)
2. **解析层**(新文件 `src/client/audio-metadata.ts`):
   - `parseRemoteMetadata(url: string)`:`makeHttpTokenizer` → `parseFromTokenizer`
   - `parseLocalMetadata(file: File)`:`parseBlob`(宿主走文件选择器时零网络)
   - 映射到现有 `AudioMeta` 形状(title/artist/album/durationSec/hasCover + lyrics)
   - 封面:`common.picture[0]` → `URL.createObjectURL(new Blob([data], {type: format}))` 直接喂 UI(不再请求服务端 cover 端点)
   - 歌词:`common.lyrics.join('\n')` → 复用现有 `parseLrc`/歌词组件(LRC 形态与 ffprobe 方案一致,**UI 不用改**)
3. **降级链**:解析失败(无 CORS/不支持 Range/未知格式)→ 回退服务端 `/api/audio/metadata`(保留现状),UI 无感
4. **歌词来源增强**(相对 ffprobe 方案的增量):
   - SYLT 同步歌词(毫秒时间轴)→ 转标准 LRC 文本喂给现有解析器
   - USLT 多语言多帧、ID3v2.2、APE 标签等 ffprobe 覆盖弱的形态
5. **验证清单**(到时执行):
   - moov 在尾部的 m4a:确认 range tokenizer 只按需拉,不整文件下载(Network 面板字节数对照)
   - mp3:确认 ID3v1 尾部帧与 duration(可传 `Content-Length` 作为 size)
   - 跨域:不开 CORS 的源必须优雅降级到服务端路径

## 当前版本的 ffprobe 方案(已实现,作为对照与兜底)

- `GET /api/audio/metadata` 返回 `lyrics`(原始 LRC 文本,ffprobe `format.tags` 前缀匹配 `lyrics/lyrics-*`/`LYRICS`,大小写不敏感;实测覆盖 flac `LYRICS`、m4a `lyrics`、mp3 USLT→`lyrics-eng`)
- 服务端发 Range 读头部,无 CORS 依赖、无整文件下载
- 边界:ffprobe 不解析 SYLT;USLT 多语言键由前缀匹配兜住;纯文本与 LRC 的区分由前端 `parseLrc` 兜住(无时间轴行被跳过,文本歌词不渲染时间轴但可整段展示)
