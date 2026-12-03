/*
 * BPFlow — 译文在页面上的落地（DOM 标记层）
 * 职责：把一段译文按展示模式插进页面 / 打样式 / 出错占位。
 * 与主流程解耦：不读全局状态，settings 由调用方传入，方便单独阅读与替换。
 * 依赖：document / requestAnimationFrame（内容脚本环境）。
 */
(function (g) {
  'use strict';

  const marks = new Map();
  const INTERACTIVE = 'a[href],button,input,select,textarea,summary,iframe,audio[controls],video[controls],'
    + '[tabindex],[contenteditable]:not([contenteditable="false"]),[role="button"],[role="link"]';
  const containsControls = (block) => block.matches(INTERACTIVE) || !!block.querySelector(INTERACTIVE);

  /** 按设置给译文元素上色 / 字号 / 徽标 */
  function applyStyleTo(el, settings) {
    const s = (settings && settings.style) || {};
    if (s.color) el.style.color = s.color; else el.style.removeProperty('color');
    el.style.fontSize = ((s.fontSize || 95) / 100) + 'em';
    if (s.showBadge) el.setAttribute('data-badge', '1');
    else el.removeAttribute('data-badge');
  }

  function makeTranslationEl(text, isError, settings) {
    const el = document.createElement('lf-translation');
    el.setAttribute('data-lf-skip', '1');
    el.className = 'lf-translation' + (isError ? ' lf-error' : '');
    applyStyleTo(el, settings);
    el.textContent = text;
    return el;
  }

  /** 设置里的样式变了：给页面上已有的译文重新上样式 */
  function reapplyStyles(doc, settings) {
    doc.querySelectorAll('lf-translation').forEach((el) => applyStyleTo(el, settings));
  }

  function removeTranslation(block) {
    const mark = marks.get(block);
    if (!mark) return;
    marks.delete(block);
    mark.output?.remove();
    const original = mark.original;
    if (original?.parentNode === block) {
      while (original.firstChild) block.insertBefore(original.firstChild, original);
      original.remove();
    }
    block.classList.remove('lf-replaced', 'lf-hoverable');
    delete block.dataset.lfMarked;
    delete block.dataset.lfDone;
    delete block.dataset.lfHoverText;
  }

  function isCurrent(block, source) {
    const mark = marks.get(block);
    if (!mark?.success || mark.source !== source) return false;
    if (mark.mode === 'replace') {
      return mark.original.parentNode === block && mark.output.parentNode === block && !containsControls(block);
    }
    if (mark.mode === 'bilingual') return mark.output === block.nextElementSibling;
    return block.classList.contains('lf-hoverable');
  }

  function applyTranslation(block, translated, settings, source) {
    const requestedMode = settings?.displayMode || 'bilingual';
    const mode = requestedMode === 'replace' && containsControls(block) ? 'bilingual' : requestedMode;
    const existing = marks.get(block);
    if (existing?.mode === mode && isCurrent(block, source)) return;
    removeTranslation(block);
    const success = typeof translated === 'string' && !!translated.trim();
    const mark = { mode, source, success };
    marks.set(block, mark);
    block.dataset.lfMarked = '1';
    if (success) block.dataset.lfDone = '1';

    if (!success) {
      if (mode === 'bilingual') {
        const err = makeTranslationEl('⚠ 此段翻译失败', true, settings);
        mark.output = err;
        block.after(err);
        requestAnimationFrame(() => err.classList.add('lf-in'));
      }
      return;
    }

    if (mode === 'bilingual') {
      const el = makeTranslationEl(translated, false, settings);
      mark.output = el;
      block.after(el);
      requestAnimationFrame(() => el.classList.add('lf-in'));
    } else if (mode === 'replace') {
      const holder = mark.original = document.createElement('lf-original');
      holder.setAttribute('data-lf-skip', '1');
      while (block.firstChild) holder.appendChild(block.firstChild);
      block.appendChild(holder);
      const t = mark.output = document.createElement('lf-text');
      t.setAttribute('data-lf-skip', '1');
      t.textContent = translated;
      block.appendChild(t);
      block.classList.add('lf-replaced');
    } else { // hover
      block.dataset.lfHoverText = translated;
      block.classList.add('lf-hoverable');
    }
  }

  function originalOf(block) {
    const original = marks.get(block)?.original;
    return original?.parentNode === block ? original : undefined;
  }

  function markedAncestor(element) {
    const block = element?.closest?.('[data-lf-marked]');
    return marks.has(block) ? block : null;
  }

  function pruneRemoved(node) {
    if (node.nodeType !== 1 || node.isConnected) return;
    removeTranslation(node);
    node.querySelectorAll('[data-lf-marked]').forEach(removeTranslation);
  }

  function restoreAll(doc) {
    for (const block of marks.keys()) removeTranslation(block);
    // An extension reload can leave the previous content script's markup in the page.
    doc.querySelectorAll('lf-translation[data-lf-skip]').forEach((el) => el.remove());
    doc.querySelectorAll('[data-lf-done],[data-lf-marked]').forEach((block) => {
      block.querySelectorAll(':scope > lf-original[data-lf-skip]').forEach((original) => {
        while (original.firstChild) block.insertBefore(original.firstChild, original);
        original.remove();
      });
      block.querySelectorAll(':scope > lf-text[data-lf-skip]').forEach((output) => output.remove());
      block.classList.remove('lf-replaced', 'lf-hoverable');
      delete block.dataset.lfMarked;
      delete block.dataset.lfDone;
      delete block.dataset.lfHoverText;
    });
  }

  g.LF_MARKS = { applyStyleTo, makeTranslationEl, reapplyStyles, applyTranslation, originalOf, markedAncestor,
    isCurrent, removeTranslation, pruneRemoved, restoreAll };
})(globalThis);
