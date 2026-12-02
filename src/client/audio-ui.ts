// src/client/audio-ui.ts — 音频播放页 UI:复刻 etsme-h5 MusicDetail(preview 模式)。
// 类名/数值/交互逐项对齐原组件:MusicDetail.vue(布局/取色背景)、RotateCd.vue(旋转唱片+播放杆)、
// Player.vue(底部播放条,preview 隐藏上下曲/播放模式/列表)、SliderBar.vue(进度/音量条)。
// 歌词(MusicLyric)与播放列表不在范围;lyric-box 保留占位高度维持布局。
// 交互差异(有意):拖拽进度松手才 seek(服务端 seek 成本高,原组件点轨道即跳)。
import { injectIcon } from './icons';
import type { PlayerCore, PlayerCoreCallbacks } from './player-core';
import { extractPrimaryColor } from './color-extract';
import { loadVolumeCache, saveVolumeCache } from './volume-persist';
import { parseLrc, findCurrentLyricIndex } from './lyric';
import { clientLog } from './logger';
import playBarUrl from './assets/play-bar.png';

// ===== 设计稿常量(RotateCd.vue) =====
const DESIGN_CONTAINER_SIZE = 400;
const DESIGN_CD_SIZE = 390;
const DESIGN_BLACK_CENTER_SIZE = 360;
const DESIGN_PLAY_BAR_WIDTH = 100;
const DESIGN_PLAY_BAR_HEIGHT = 139;
const DESIGN_PLAY_BAR_RIGHT = 120;
const DESIGN_PLAY_BAR_TOP = 20;
const DESIGN_PLAY_BAR_ROTATE_ORIGIN = 11;
const CIRCLE_GAP = 14;
const MAX_CIRCLE_LINE = 8;
const IMG_BASE_SIZE = Math.floor(DESIGN_BLACK_CENTER_SIZE - MAX_CIRCLE_LINE * CIRCLE_GAP); // 248
const PLAY_BAR_TOP_OFFSET = (CIRCLE_GAP * MAX_CIRCLE_LINE) / 5; // 22.4

const RESIZE_THROTTLE_MS = 300;

export interface AudioUIOptions {
  root: HTMLElement;
  core: PlayerCore;
  callbacks: PlayerCoreCallbacks;
  info: { title: string; artist: string | null; album: string | null; hasCover: boolean };
  coverUrl: string | null;   // hasCover 时为 /api/audio/cover?src=…
  /** 歌词原始文本(LRC 形态,与 etsme-h5 song.lyric 一致);null = 无歌词 */
  lyrics: string | null;
}

function formatTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const pad = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return (h > 0 ? pad(h) + ':' : '') + pad(m) + ':' + pad(sec);
}

/** hex/rgb 颜色混色:与原组件 color(baseColor).mix(color(primary), t) 同语义,t 为主色占比 */
function mixColor(base: string, primary: string, t: number): string {
  const parse = (c: string): [number, number, number] => {
    if (c.startsWith('#')) {
      const p = parseInt(c.slice(1), 16);
      return [(p >> 16) & 0xff, (p >> 8) & 0xff, p & 0xff];
    }
    const m = c.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [255, 255, 255];
  };
  const a = parse(base);
  const b = parse(primary);
  const ch = (i: number): number => Math.round(a[i] + (b[i] - a[i]) * t);
  return `rgb(${ch(0)}, ${ch(1)}, ${ch(2)})`;
}

const TEMPLATE = `
  <video class="audio-video"></video>
  <div class="music-detail-wrapper">
    <canvas class="background"></canvas>
    <div class="music-detail">
      <div class="detail-header"></div>
      <div class="detail-content">
        <div class="detail-content-inner">
          <div class="cd-box">
            <div class="rc-wrap">
              <div class="rc-player-bar-box">
                <img class="rc-play-bar" alt="" />
                <div class="rc-bar-support"></div>
              </div>
              <div class="rc-cd">
                <div class="rc-black-center">
                  <div class="rc-img-bg">
                    <div class="rc-cover"></div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="detail-info">
            <div class="detail-info-header">
              <span class="info-title"></span>
              <div class="info-meta">
                <p class="info-meta-item info-album"></p>
                <p class="info-meta-item info-artist"></p>
              </div>
            </div>
            <div class="lyric-box"></div>
          </div>
        </div>
      </div>
      <div class="player">
        <div class="progress-box"></div>
        <div class="player-main">
          <div class="current-info">
            <div class="arrow"><div class="cover-thumb"></div></div>
            <div class="text">
              <div class="title"></div>
              <div class="sub-title"></div>
            </div>
            <div class="time">
              <span class="time-current">00:00</span>
              <span>/</span>
              <span class="time-total">00:00</span>
            </div>
          </div>
          <div class="controls">
            <button class="play-button" type="button" aria-label="播放/暂停"><span class="icon" data-icon="play"></span></button>
          </div>
          <div class="actions">
            <div class="volume">
              <span class="action-icon vol-icon"></span>
              <div class="vol-box"></div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
  <span class="audio-loader hidden"></span>
  <div class="click-to-play hidden"><span class="ctp-btn">点击起播</span></div>
`;

/** 音符占位(IconMusic 复刻),注入容器 */
function injectMusicNote(el: HTMLElement | null): void {
  if (!el) return;
  el.innerHTML =
    '<svg viewBox="0 0 50 56" fill="none" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:100%">' +
    '<path d="M44.7691 0.20709L20.9794 7.63485C18.0857 8.48536 15.7763 11.5472 15.7763 14.4673V40.0108C15.7763 40.0108 14.0512 38.8201 10.2115 39.3871C4.56316 40.2093 0 44.6036 0 49.2246C0 53.8457 4.56316 56.6808 10.2115 55.8586C15.8598 55.0364 19.9777 50.7839 19.9777 46.1628V21.4981C19.9777 19.4569 22.3984 18.578 22.3984 18.578L43.4335 11.859C43.4335 11.859 45.7707 11.0652 45.7707 13.2482V33.6037C45.7707 33.6037 43.6283 32.3563 39.7885 32.8099C34.1402 33.5186 29.5771 37.8279 29.5771 42.4489C29.5771 47.07 34.1402 49.9901 39.7885 49.3097C45.4368 48.6009 50 44.2917 50 39.6706V3.97767C49.9722 1.08595 47.6349 -0.615067 44.7691 0.20709Z" fill="url(#icon-music-gradient)"/>' +
    '<defs><linearGradient id="icon-music-gradient" x1="25" y1="0" x2="25" y2="56" gradientUnits="userSpaceOnUse"><stop stop-color="#9EB0FF"/><stop offset="1" stop-color="#4C6AED"/></linearGradient></defs>' +
    '</svg>';
}

export function mountAudioUI(opts: AudioUIOptions): void {
  const { root, core, callbacks, info, coverUrl, lyrics } = opts;
  root.innerHTML = TEMPLATE;

  // 核心媒体元素必须挂入 DOM:detached 的 <video> 上 MSE 不会推进 readyState
  const placeholder = root.querySelector('.audio-video') as HTMLElement;
  core.video.className = 'audio-video';
  placeholder.replaceWith(core.video);

  // ===== 元素引用 =====
  const canvas = root.querySelector('.background') as HTMLCanvasElement;
  const wrap = root.querySelector('.rc-wrap') as HTMLElement;
  const cdBox = root.querySelector('.cd-box') as HTMLElement;
  const barBox = root.querySelector('.rc-player-bar-box') as HTMLElement;
  const playBarImg = root.querySelector('.rc-play-bar') as HTMLImageElement;
  const barSupport = root.querySelector('.rc-bar-support') as HTMLElement;
  const cd = root.querySelector('.rc-cd') as HTMLElement;
  const blackCenter = root.querySelector('.rc-black-center') as HTMLElement;
  const cdCover = root.querySelector('.rc-cover') as HTMLElement;
  const infoTitle = root.querySelector('.info-title') as HTMLElement;
  const infoAlbum = root.querySelector('.info-album') as HTMLElement;
  const infoArtist = root.querySelector('.info-artist') as HTMLElement;
  const lyricBox = root.querySelector('.lyric-box') as HTMLElement;
  const thumb = root.querySelector('.cover-thumb') as HTMLElement;
  const titleEl = root.querySelector('.text .title') as HTMLElement;
  const subTitleEl = root.querySelector('.text .sub-title') as HTMLElement;
  const timeCurrent = root.querySelector('.time-current') as HTMLElement;
  const timeTotal = root.querySelector('.time-total') as HTMLElement;
  const playBtn = root.querySelector('.play-button') as HTMLButtonElement;
  const playIcon = playBtn.querySelector('.icon') as HTMLElement;
  const volIcon = root.querySelector('.vol-icon') as HTMLElement;
  const volBox = root.querySelector('.vol-box') as HTMLElement;
  const loader = root.querySelector('.audio-loader') as HTMLElement;
  const clickToPlay = root.querySelector('.click-to-play') as HTMLElement;

  playBarImg.src = playBarUrl;

  // ===== 歌曲信息(空值隐藏行;全空时 CD 居中,与原组件 hasSongInfo 语义一致) =====
  const hasSongInfo = !!(info.title || info.album || info.artist);
  infoTitle.textContent = info.title || '';
  infoTitle.style.display = info.title ? '' : 'none';
  infoAlbum.textContent = info.album ? '专辑：' + info.album : '';
  infoAlbum.style.display = info.album ? '' : 'none';
  infoArtist.textContent = info.artist ? '艺人：' + info.artist : '';
  infoArtist.style.display = info.artist ? '' : 'none';
  cdBox.classList.toggle('has-info', hasSongInfo);
  titleEl.textContent = info.title || '';
  titleEl.style.display = info.title ? '' : 'none';
  subTitleEl.textContent = info.artist || '';
  subTitleEl.style.display = info.artist ? '' : 'none';

  // ===== 封面(CD 中心圆形 + 缩略图;加载失败落音符占位) =====
  let coverImg: HTMLImageElement | null = null;

  function mountCover(container: HTMLElement, rounded: boolean, onImageLoad?: (img: HTMLImageElement) => void): void {
    container.classList.toggle('is-placeholder', !coverUrl);
    if (coverUrl) {
      const img = document.createElement('img');
      img.alt = info.title || '封面';
      img.src = coverUrl;
      img.addEventListener('error', () => {
        clientLog.warn('audio', `封面加载失败: ${coverUrl}`);
        container.innerHTML = '';
        container.classList.add('is-placeholder');
        const icon = document.createElement('span');
        icon.className = 'placeholder-icon';
        container.appendChild(icon);
        injectMusicNote(icon);
        if (rounded) {
          // CD 阴影回落主题色,背景回落固定渐变(对齐原组件无封面路径)
          bgColor = null;
          applyCdShadow();
          fillBackground();
        }
      });
      img.addEventListener('load', () => {
        coverImg = img;
        onImageLoad?.(img);
      });
      container.innerHTML = '';
      container.appendChild(img);
    } else {
      container.innerHTML = '';
      const icon = document.createElement('span');
      icon.className = 'placeholder-icon';
      container.appendChild(icon);
      injectMusicNote(icon);
    }
  }

  mountCover(thumb, false);

  // ===== 取色背景(MusicDetail fillBackground 复刻) =====
  let bgColor: string | null = null; // 原组件 musicStore.currentBgColor

  function fillBackground(): void {
    const w = window.innerWidth;
    const h = window.innerHeight;
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    const grad = ctx.createLinearGradient(w / 2, 0, w / 2, h);
    if (bgColor) {
      grad.addColorStop(0, bgColor);
      grad.addColorStop(1, '#ffffff');
    } else {
      grad.addColorStop(0, '#EFF2FF');
      grad.addColorStop(0.87, '#ffffff');
    }
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
  }

  function extractAndFill(img: HTMLImageElement): void {
    try {
      const off = document.createElement('canvas');
      off.width = 64;
      off.height = 64;
      const ctx = off.getContext('2d', { willReadFrequently: true });
      if (!ctx) return fillBackground();
      ctx.drawImage(img, 0, 0, 64, 64);
      const { data } = ctx.getImageData(0, 0, 64, 64);
      const primary = extractPrimaryColor({ data, width: 64, height: 64 });
      // 原: bgColor = color(base).mix(color(primary), 0.6);无取色结果置空
      bgColor = primary ? mixColor('#ffffff', `rgb(${primary.r}, ${primary.g}, ${primary.b})`, 0.6) : null;
      applyCdShadow();
    } catch (e) {
      clientLog.warn('audio', `封面取色失败: ${(e as Error).message}`);
    }
    fillBackground();
  }

  mountCover(cdCover, true, (img) => extractAndFill(img));
  fillBackground();

  let resizeTimer: number | undefined;
  window.addEventListener('resize', () => {
    if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      fillBackground();
      calculateScale();
    }, RESIZE_THROTTLE_MS);
  });

  // ===== RotateCd 复刻 =====
  let scale = 1;
  let disposed = false;

  function calculateScale(): void {
    // 原组件:按父元素最小边 2/3 设定目标尺寸,相对 400 设计稿求缩放
    const parent = wrap.parentElement;
    if (!parent) return;
    const rect = parent.getBoundingClientRect();
    const minSize = Math.min(rect.width, rect.height);
    const targetSize = (minSize * 2) / 3;
    scale = targetSize / DESIGN_CONTAINER_SIZE;
    wrap.style.width = `${targetSize}px`;
    wrap.style.height = `${targetSize}px`;
    layoutCd();
  }

  function applyCdShadow(): void {
    const blur = Math.round(20 * scale);
    const spread = Math.round(2 * scale);
    const base = bgColor || 'var(--primary)';
    cd.style.boxShadow = `0 0 ${blur}px ${spread}px color-mix(in srgb, ${base} 20%, transparent)`;
  }

  function layoutCd(): void {
    const s = scale;
    wrap.style.setProperty('--scale', String(s));
    // 播放杆容器(原组件逐项换算)
    barBox.style.width = `${DESIGN_PLAY_BAR_WIDTH * s}px`;
    barBox.style.height = `${DESIGN_PLAY_BAR_HEIGHT * s}px`;
    barBox.style.top = `${(DESIGN_PLAY_BAR_TOP - DESIGN_PLAY_BAR_HEIGHT / 2 - PLAY_BAR_TOP_OFFSET + DESIGN_PLAY_BAR_ROTATE_ORIGIN) * s}px`;
    barBox.style.right = `${(DESIGN_PLAY_BAR_RIGHT - DESIGN_PLAY_BAR_ROTATE_ORIGIN) * s}px`;
    playBarImg.style.width = `${DESIGN_PLAY_BAR_WIDTH * s}px`;
    playBarImg.style.height = `${DESIGN_PLAY_BAR_HEIGHT * s}px`;
    playBarImg.style.transformOrigin = `${DESIGN_PLAY_BAR_ROTATE_ORIGIN * s}px ${DESIGN_PLAY_BAR_ROTATE_ORIGIN * s}px`;
    playBarImg.style.transform = `translate(-${DESIGN_PLAY_BAR_ROTATE_ORIGIN * s}px, -${DESIGN_PLAY_BAR_ROTATE_ORIGIN * s}px) rotate(${isPlaying ? 0 : -40}deg)`;
    barSupport.style.width = `${Math.floor((DESIGN_PLAY_BAR_ROTATE_ORIGIN + 4) * 2 * s)}px`;
    barSupport.style.height = `${Math.floor((DESIGN_PLAY_BAR_ROTATE_ORIGIN + 4) * 2 * s)}px`;
    barSupport.style.transform = 'translate(-50%, -50%)';
    // CD 主体
    cd.style.zIndex = '666';
    cd.style.width = `${DESIGN_CD_SIZE * s}px`;
    cd.style.height = `${DESIGN_CD_SIZE * s}px`;
    applyCdShadow();
    blackCenter.style.width = `${DESIGN_BLACK_CENTER_SIZE * s}px`;
    blackCenter.style.height = `${DESIGN_BLACK_CENTER_SIZE * s}px`;
    blackCenter.style.transform = `rotate(${rotate}deg)`;
    // 圆环×8(原 computedCircleStyle)
    blackCenter.querySelectorAll('.rc-circle').forEach((n) => n.remove());
    for (let i = 1; i <= MAX_CIRCLE_LINE; i++) {
      const item = document.createElement('div');
      item.className = 'rc-circle';
      const size = (DESIGN_BLACK_CENTER_SIZE - CIRCLE_GAP * i) * s;
      item.style.width = `${size}px`;
      item.style.height = `${size}px`;
      blackCenter.appendChild(item);
    }
    const imgBg = blackCenter.querySelector('.rc-img-bg') as HTMLElement;
    const size = IMG_BASE_SIZE * s;
    imgBg.style.width = `${size}px`;
    imgBg.style.height = `${size}px`;
    const coverInner = imgBg.querySelector('.rc-cover') as HTMLElement;
    coverInner.style.width = `${size}px`;
    coverInner.style.height = `${size}px`;
  }

  // 旋转:rAF 每 1000ms +12°,CSS transition 1s linear(与原组件一致)
  let rotate = 0;
  let rafId = 0;
  let rafStart: number | undefined;

  const loopSetRotate = (timestamp: number): void => {
    if (disposed || !root.isConnected) return;
    if (rafStart === undefined) rafStart = timestamp;
    const elapsed = timestamp - rafStart;
    if (elapsed > 1000) {
      rotate += 12;
      rafStart = timestamp;
      blackCenter.style.transform = `rotate(${rotate}deg)`;
    }
    rafId = window.requestAnimationFrame(loopSetRotate);
  };

  let isPlaying = false;
  const setPlayingUI = (playing: boolean): void => {
    isPlaying = playing;
    injectIcon(playIcon, playing ? 'pause' : 'play');
    playBarImg.style.transform = `translate(-${DESIGN_PLAY_BAR_ROTATE_ORIGIN * scale}px, -${DESIGN_PLAY_BAR_ROTATE_ORIGIN * scale}px) rotate(${playing ? 0 : -40}deg)`;
    if (playing) {
      clickToPlay.classList.add('hidden');
      cancelAnimationFrame(rafId);
      rafStart = undefined;
      rafId = window.requestAnimationFrame(loopSetRotate);
    } else {
      cancelAnimationFrame(rafId);
    }
  };
  core.video.addEventListener('play', () => setPlayingUI(true));
  core.video.addEventListener('pause', () => setPlayingUI(false));
  core.video.addEventListener('ended', () => setPlayingUI(false));
  calculateScale();
  setPlayingUI(false);
  playBtn.addEventListener('click', () => {
    if (core.video.paused) core.retryPlay();
    else core.video.pause();
  });

  // ===== 时间 =====
  const duration = (): number =>
    isFinite(core.video.duration) && core.video.duration > 0 ? core.video.duration : (core.meta.duration || 0);
  timeTotal.textContent = formatTime(duration());

  // ===== 歌词(MusicLyric 核心交互复刻:逐行渲染 + 当前行高亮 + 自动滚动居中) =====
  const lyricLines = lyrics ? parseLrc(lyrics) : [];
  const lyricScroll = document.createElement('div');
  lyricScroll.className = 'lyric-scroll';
  lyricBox.innerHTML = '';
  lyricBox.appendChild(lyricScroll);

  let currentLyricIndex = -2; // 初始哨兵(区别于 -1 前奏期)
  if (lyricLines.length > 0) {
    const gapTop = document.createElement('div');
    gapTop.className = 'lyric-gap';
    lyricScroll.appendChild(gapTop);
    lyricLines.forEach((line) => {
      const item = document.createElement('div');
      item.className = 'lyric-item';
      const p = document.createElement('p');
      p.textContent = line.text;
      item.appendChild(p);
      lyricScroll.appendChild(item);
    });
    const gapBottom = document.createElement('div');
    gapBottom.className = 'lyric-gap';
    lyricScroll.appendChild(gapBottom);
  } else {
    const empty = document.createElement('div');
    empty.className = 'lyric-empty';
    empty.textContent = '暂无内容...';
    lyricScroll.appendChild(empty);
  }

  const lyricItems = Array.from(lyricScroll.querySelectorAll('.lyric-item')) as HTMLElement[];

  const renderLyric = (): void => {
    if (lyricItems.length === 0) return;
    const idx = findCurrentLyricIndex(lyricLines, core.video.currentTime);
    if (idx === currentLyricIndex) return;
    currentLyricIndex = idx;
    lyricItems.forEach((el, i) => el.classList.toggle('is-current', i === idx));
    if (idx >= 0) {
      // 当前行滚动到容器垂直居中(原版以 gapHeight 使当前行居中的等效实现)
      const el = lyricItems[idx];
      const target = el.offsetTop - (lyricScroll.clientHeight - el.offsetHeight) / 2;
      lyricScroll.scrollTo({ top: Math.max(0, target), behavior: 'smooth' });
    }
  };
  core.video.addEventListener('timeupdate', renderLyric);
  core.video.addEventListener('seeked', renderLyric);

  // ===== SlideBar 复刻(原组件:value 0-100;轨道点击即跳,圆点拖拽 change + 松手 onDone) =====
  interface Slider {
    el: HTMLElement;
    set(value: number): void;
    setLoad(value: number): void;
    onChange(cb: (value: number) => void): void;
    onDone(cb: (value: number) => void): void;
  }

  function createSlider(container: HTMLElement, widthStyle: string, heightPx: number): Slider {
    const wrap = document.createElement('div');
    wrap.innerHTML =
      `<div class="sb-box"><div class="sb-slider" style="width:${widthStyle};height:${heightPx}px">` +
      '<div class="sb-loading-value" style="width:0%"></div>' +
      '<div class="sb-playing-value" style="width:0%"></div>' +
      '<div class="sb-dot" style="left:0%"></div>' +
      '</div></div>';
    // 只把 .sb-box 挂入 DOM;包装节点不入 DOM(否则其上的事件监听永远收不到交互)
    const el = wrap.firstElementChild as HTMLElement;
    container.appendChild(el);
    const slider = el.querySelector('.sb-slider') as HTMLElement;
    const loadingEl = el.querySelector('.sb-loading-value') as HTMLElement;
    const playingEl = el.querySelector('.sb-playing-value') as HTMLElement;
    const dot = el.querySelector('.sb-dot') as HTMLElement;

    let value = 0;
    let loadValue = 0;
    let trackWidth = slider.clientWidth || 1;
    let dragStartWidth = 0;
    let dragging = false;
    let lastMouseX = 0;
    let changeCb: ((v: number) => void) | null = null;
    let doneCb: ((v: number) => void) | null = null;

    const pctOf = (offsetX: number): number => Math.round((offsetX / trackWidth) * 100);

    const render = (): void => {
      playingEl.style.width = value + '%';
      dot.style.left = value + '%';
      loadingEl.style.width = loadValue + '%';
    };

    el.addEventListener('mousedown', (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains('sb-dot') && dragging) return;
      if (dragging) return;
      const rect = slider.getBoundingClientRect();
      trackWidth = rect.width || slider.clientWidth || 1;
      value = Math.min(100, Math.max(0, Math.round(((e.clientX - rect.left) / trackWidth) * 100)));
      render();
      changeCb?.(value);
      doneCb?.(value);
    });
    dot.addEventListener('mousedown', (e) => {
      dragging = true;
      slider.classList.add('is-drag');
      dragStartWidth = trackWidth * (value / 100);
      lastMouseX = e.clientX;
      e.stopPropagation();
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      let v = Math.round(((dragStartWidth + (e.clientX - lastMouseX)) / trackWidth) * 100);
      v = Math.min(100, Math.max(0, v));
      if (v !== value) {
        value = v;
        render();
        changeCb?.(value);
      }
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      slider.classList.remove('is-drag');
      doneCb?.(value);
    });
    window.addEventListener('resize', () => {
      trackWidth = slider.clientWidth || 1;
    });

    return {
      el,
      set(v: number) { value = v; render(); },
      setLoad(v: number) { loadValue = v; loadingEl.style.width = v + '%'; },
      onChange(cb) { changeCb = cb; },
      onDone(cb) { doneCb = cb; }
    };
  }

  const progressSlider = createSlider(root.querySelector('.progress-box') as HTMLElement, '100%', 2);

  let draggingProgress = false;
  progressSlider.onChange(() => { draggingProgress = true; });
  progressSlider.onDone((v) => {
    draggingProgress = false;
    const t = (v / 100) * duration();
    core.seek(t);
  });

  const renderProgress = (): void => {
    if (draggingProgress) return;
    const d = duration();
    const cur = core.video.currentTime;
    timeCurrent.textContent = formatTime(cur);
    if (d > 0) progressSlider.set(Math.min(100, Math.round((cur / d) * 100)));
  };
  core.video.addEventListener('timeupdate', renderProgress);

  const renderBuffer = (): void => {
    const d = duration();
    if (d <= 0) return;
    const b = core.video.buffered;
    for (let i = 0; i < b.length; i++) {
      if (core.video.currentTime >= b.start(i) && core.video.currentTime <= b.end(i)) {
        progressSlider.setLoad(Math.min(100, Math.round((b.end(i) / d) * 100)));
        return;
      }
    }
  };
  core.video.addEventListener('progress', renderBuffer);

  // ===== 音量(原 Player.vue 语义:0-100;图标点按静音/恢复) =====
  const volumeSlider = createSlider(volBox, '132px', 4);
  let lastNonZeroVolume = loadVolumeCache().volume ?? 1;

  const renderVolume = (): void => {
    const v = core.video.muted ? 0 : core.video.volume;
    volumeSlider.set(Math.round(v * 100));
    injectIcon(volIcon, v === 0 ? 'volume-mute' : 'volume-unmute');
  };
  const applyVolume = (pct: number): void => {
    const v = Math.min(100, Math.max(0, pct)) / 100;
    core.video.volume = v;
    core.video.muted = v === 0;
    saveVolumeCache(core.video.volume, core.video.muted);
    renderVolume();
  };
  volumeSlider.onChange(applyVolume);
  volumeSlider.onDone(applyVolume);
  volIcon.addEventListener('click', () => {
    if (core.video.muted || core.video.volume === 0) {
      applyVolume((lastNonZeroVolume > 0 ? lastNonZeroVolume : 1) * 100);
    } else {
      lastNonZeroVolume = core.video.volume;
      applyVolume(0);
    }
  });
  core.video.addEventListener('volumechange', renderVolume);
  renderVolume();

  // ===== 回调装配 =====
  callbacks.onLoading = (loading: boolean): void => {
    loader.classList.toggle('hidden', !loading);
  };
  callbacks.onStatus = (): void => { /* 音频页无状态文案位 */ };
  callbacks.onError = (msg: string): void => {
    const err = document.createElement('div');
    err.className = 'audio-error';
    err.textContent = '播放失败: ' + msg;
    root.appendChild(err);
  };
  callbacks.onPlayBlocked = (): void => {
    clickToPlay.classList.remove('hidden');
  };
  clickToPlay.addEventListener('click', () => {
    core.retryPlay();
  });
}
