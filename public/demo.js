// public/demo.js — demo 页逻辑：URL 输入 → iframe 加载 /player.html + 生成嵌入代码
(function () {
  'use strict';

  var urlInput = document.getElementById('urlInput');
  var loadBtn = document.getElementById('loadBtn');
  var errorBox = document.getElementById('error');
  var embedArea = document.getElementById('embedArea');
  var playerFrame = document.getElementById('playerFrame');
  var embedCode = document.getElementById('embedCode');
  var embedCodeText = document.getElementById('embedCodeText');
  var copyBtn = document.getElementById('copyBtn');

  // 媒体类型切换：占位文案跟随
  var typeRadios = document.querySelectorAll('input[name="mediaType"]');
  for (var i = 0; i < typeRadios.length; i++) {
    typeRadios[i].addEventListener('change', function () {
      urlInput.placeholder = mediaType() === 'audio'
        ? '输入音频文件 URL（如 .mp3, .flac, .ape 等）'
        : '输入视频文件 URL（如 .mp4, .mkv 等）';
    });
  }

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  }
  function clearError() {
    errorBox.textContent = '';
    errorBox.classList.add('hidden');
  }

  function mediaType() {
    const checked = document.querySelector('input[name="mediaType"]:checked');
    return checked ? checked.value : 'video';
  }

  function buildEmbedUrl(mediaUrl, title) {
    // ui/quality/mode 等参数由嵌入方按需追加，demo 用默认值
    if (mediaType() === 'audio') {
      // 音频页：src 传源地址；元数据/封面由服务端提取
      return location.origin + '/audio.html' +
        '?src=' + encodeURIComponent(mediaUrl) +
        '&autoplay=1';
    }
    return location.origin + '/player.html' +
      '?url=' + encodeURIComponent(mediaUrl) +
      '&title=' + encodeURIComponent(title) +
      '&autoplay=1';
  }

  function load() {
    clearError();
    var v = urlInput.value.trim();
    if (!v) {
      showError(mediaType() === 'audio' ? '请输入音频 URL' : '请输入视频 URL');
      return;
    }
    // 标题取路径最后一段（去扩展名），仅展示用
    var title = decodeURIComponent(v.split('/').pop() || '').replace(/\.[^.]+$/, '');
    var embed = buildEmbedUrl(v, title);
    playerFrame.src = embed;
    embedArea.classList.remove('hidden');
    embedCode.classList.remove('hidden');
    embedCodeText.textContent =
      '<iframe src="' + embed + '" allow="autoplay; fullscreen" allowfullscreen></iframe>';
  }

  loadBtn.addEventListener('click', load);
  urlInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') load();
  });

  copyBtn.addEventListener('click', function () {
    var text = embedCodeText.textContent;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text);
      copyBtn.textContent = '已复制';
      setTimeout(function () { copyBtn.textContent = '复制'; }, 1500);
    }
  });
})();
