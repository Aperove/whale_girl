'use strict';

// 只增强复制体验；安装、授权和代码执行仍由用户交给编码 AI 决定。
function initPromptCopy(document, navigator) {
  for (const button of document.querySelectorAll('[data-copy-prompt]')) {
    const prompt = document.getElementById(button.dataset.copyPrompt);
    const status = button.closest('.author-skill-start').querySelector('[data-copy-status]');
    if (!prompt || !status) continue;
    button.hidden = false;
    button.addEventListener('click', async () => {
      button.disabled = true;
      status.textContent = '正在复制…';
      try {
        if (!navigator.clipboard?.writeText) throw new Error('Clipboard unavailable');
        await navigator.clipboard.writeText(prompt.textContent);
        status.textContent = '已复制。粘贴给编码 AI，并填写你的需求。';
      } catch (_) {
        // HTTP、权限拒绝和浏览器限制都不能冒充复制成功，原文始终保留。
        try {
          const range = document.createRange();
          range.selectNodeContents(prompt);
          const selection = document.defaultView.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        } catch (_) { /* 选择不可用时仍可长按原文。 */ }
        status.textContent = '未能自动复制，请选中上方提示词手动复制。';
      } finally {
        button.disabled = false;
      }
    });
  }
}

if (typeof module === 'object' && module.exports) module.exports = { initPromptCopy };
else initPromptCopy(document, navigator);
