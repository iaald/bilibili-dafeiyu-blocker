// ==UserScript==
// @name         B站评论收集器
// @namespace    dafeiyu
// @version      1.1.0
// @description  将当前已加载的B站评论及屏蔽记录导出为JSON
// @match        https://www.bilibili.com/*
// @match        https://t.bilibili.com/*
// @match        https://space.bilibili.com/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const MODERN_COMMENT = 'bili-comment-renderer, bili-comment-reply-renderer';
  const LEGACY_COMMENT = '.list-item.reply-wrap, .reply-item, .sub-reply-item';
  const VIEW_BUTTON = '.dfy-b button[aria-label="查看已屏蔽评论"]';
  const SPACE_LINK = /^(?:https?:)?\/\/space\.bilibili\.com\/(\d+)(?:[/?#].*)?$/i;
  const FIELD_TEXT = /\S(?:[\s\S]*\S)?/;
  const controls = new WeakMap();

  function extractText(element) {
    if (!element) return '';

    // 保留 B 站表情的 alt 和 HTML 换行，去掉正文容器里的非正文节点。
    const copy = element.cloneNode(true);
    for (const node of copy.querySelectorAll('br, img, style, script, [hidden]')) {
      if (node.matches('br:not([hidden])')) node.replaceWith('\n');
      else if (node.matches('img:not([hidden])')) node.replaceWith(node.getAttribute('alt') || '');
      else node.remove();
    }
    return copy.textContent.match(FIELD_TEXT)?.[0] ?? '';
  }

  function extractRecord(author, body, avatar) {
    const username = extractText(author);
    if (!username || !body) return null;

    const authorLink = author.closest('a[href]');
    const mid = SPACE_LINK.exec(authorLink?.getAttribute('href') ?? '')?.[1]
      ?? SPACE_LINK.exec(avatar?.getAttribute('href') ?? '')?.[1]
      ?? author.closest('[data-user-profile-id]')?.getAttribute('data-user-profile-id');
    return makeRecord(mid, username, extractText(body));
  }

  function makeRecord(mid, username, content) {
    if (!/^[1-9]\d*$/.test(mid ?? '') || typeof username !== 'string' || !username.trim()) return null;
    return { spaceUrl: `https://space.bilibili.com/${mid}`, username, content };
  }

  function readModernComment(comment) {
    const root = comment.shadowRoot ?? comment;
    const info = root.querySelector('bili-comment-user-info');
    const userRoot = info?.shadowRoot ?? info ?? root;
    const author = userRoot.querySelector('#user-name a') ?? userRoot.querySelector('#user-name');
    const avatar = root.querySelector('a#user-avatar');
    const richText = root.querySelector('bili-rich-text');
    const body = (richText?.shadowRoot ?? richText)?.querySelector('#contents')
      ?? richText ?? root.querySelector('#content');
    return extractRecord(author, body, avatar);
  }

  function readLegacyComment(comment) {
    // 旧版楼中楼与主楼共用 DOM，只在当前评论里找字段。
    function own(selector) {
      return Array.from(comment.querySelectorAll(selector))
        .find(node => node.closest(LEGACY_COMMENT) === comment);
    }

    const author = own('a.user-name, .user-name a, a.name') ?? own('.user-name, .user .name');
    const body = own('.reply-content, .reply-text, p.text, span.text-con');
    const avatar = own('a.user-face, .user-face a, a.reply-face, a.avatar');
    return extractRecord(author, body, avatar);
  }

  function collectComments(section) {
    const records = [];
    const seen = new Set();

    function visit(element) {
      let record;
      const legacy = element.matches(LEGACY_COMMENT);
      if (element.matches(MODERN_COMMENT)) record = readModernComment(element);
      else if (legacy) record = readLegacyComment(element);
      if (record) {
        const id = element.getAttribute('data-rpid') ?? element.getAttribute('rpid')
          ?? (legacy ? element.getAttribute('data-id') : null);
        const rpid = /^[1-9]\d*$/.test(id ?? '') ? id : null;
        if (!rpid || !seen.has(rpid)) records.push(record);
        if (rpid) seen.add(rpid);
      }

      if (element.shadowRoot) {
        for (const child of element.shadowRoot.children) visit(child);
      }
      for (const child of element.children) visit(child);
    }

    visit(section);
    for (const item of requestHiddenComments(section)) {
      if (!item || typeof item.text !== 'string' || seen.has(item.rpid)) continue;
      const record = makeRecord(item.mid, item.name, item.text);
      if (!record) continue;
      records.push(record);
      seen.add(item.rpid);
    }
    return records;
  }

  function requestHiddenComments(section) {
    let response = [];
    function receive(event) {
      if (typeof event.detail !== 'string') return;
      try {
        const data = JSON.parse(event.detail);
        if (Array.isArray(data)) response = data;
      } catch (error) {
        console.error('[B站评论收集器] 无法读取屏蔽记录', error);
      }
    }

    section.addEventListener('dfy:hidden-comments', receive);
    try {
      section.dispatchEvent(new Event('dfy:request-hidden-comments', { bubbles: true }));
    } finally {
      section.removeEventListener('dfy:hidden-comments', receive);
    }
    return response;
  }

  function downloadJson(records) {
    const file = new Blob([JSON.stringify(records, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    link.download = `bilibili-comments-${timestamp}.json`;
    document.body.append(link);
    try {
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30_000);
    }
  }

  function buildControl(section) {
    const control = document.createElement('span');
    control.style.cssText = 'display:inline-flex;align-items:center;gap:8px;margin:4px 0;color:var(--text2,#61666d)';

    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '导出评论';
    button.title = '将当前已加载的评论、回复和屏蔽记录下载为 JSON';
    button.style.cssText = 'background:#16803c;color:#fff;border:0;border-radius:6px;padding:8px 12px;'
      + 'font-size:13px;font-weight:600;line-height:1;white-space:nowrap;cursor:pointer';

    const status = document.createElement('span');
    status.setAttribute('role', 'status');
    status.style.fontSize = '12px';
    button.addEventListener('click', () => {
      try {
        const records = collectComments(section);
        if (!records.length) {
          status.textContent = '暂无可导出的评论';
          return;
        }
        downloadJson(records);
        status.textContent = `已导出 ${records.length} 条`;
      } catch (error) {
        status.textContent = '导出失败，请重试';
        console.error('[B站评论收集器]', error);
      }
    });

    control.append(button, status);
    return control;
  }

  function mountControl(section) {
    const modern = section.localName === 'bili-comments';
    const root = section.shadowRoot ?? section;
    const list = root.querySelector(modern ? '#feed' : '.reply-list, .comment-list');
    if (modern && root === section && !list) return;

    const parent = list?.parentNode ?? root;
    let view;
    for (const child of parent.children) {
      if (child.hidden || child.style.display === 'none') continue;
      view = child.shadowRoot?.querySelector(VIEW_BUTTON);
      if (view) break;
    }

    let control = controls.get(section);
    if (!control) {
      control = buildControl(section);
      controls.set(section, control);
    }
    if (view) {
      if (view.nextElementSibling !== control) view.after(control);
    } else if (control.parentNode !== parent || (list && control.nextElementSibling !== list)) {
      parent.insertBefore(control, list ?? parent.firstChild);
    }
  }

  function mountControls() {
    for (const section of document.querySelectorAll('bili-comments, .reply-warp')) {
      mountControl(section);
    }
  }

  mountControls();
  // B 站切换稿件、排序时会重建 feed，屏蔽脚本的横幅也可能稍后才挂上。
  setInterval(mountControls, 1000);
})();
