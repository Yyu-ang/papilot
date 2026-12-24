const SENSITIVE_AUTOCOMPLETE = ['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc'];

const ELEMENT_EXTRACTOR_HELPERS = `
  const sensitiveTokens = ${JSON.stringify(SENSITIVE_AUTOCOMPLETE)};
  const hasSensitiveAttr = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const ac = (el.getAttribute('autocomplete') || '').trim().toLowerCase().split(/\\s+/);
    if (ac.some(t => sensitiveTokens.includes(t))) return true;
    return el.tagName === 'INPUT' && (el.getAttribute('type') || 'text').trim().toLowerCase() === 'password';
  };
  const isSensitive = (el) => {
    for (let cur = el; cur; cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null) {
      if (hasSensitiveAttr(cur)) return true;
    }
    return false;
  };
  const isElementVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const rectsOverlapArea = (a, b) => {
    const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return x * y;
  };
  const containsVisibleSensitive = (root) => {
    if (!root || root.nodeType !== 1) return false;
    if (isSensitive(root)) return true;
    const candidates = root.querySelectorAll('input[type="password"], [autocomplete]');
    for (const node of candidates) {
      if (hasSensitiveAttr(node) && isElementVisible(node)) return true;
    }
    return false;
  };
  const rectIntersectsSensitive = (r) => {
    const candidates = document.querySelectorAll('input[type="password"], [autocomplete]');
    for (const node of candidates) {
      if (!hasSensitiveAttr(node) || !isElementVisible(node)) continue;
      if (rectsOverlapArea(r, node.getBoundingClientRect()) > 0) return true;
    }
    return false;
  };
  const cleanSpace = (value, max = 4000) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, max);
  const extractMathAwareText = (root, maxChars = 6000) => {
    if (!root || isSensitive(root)) return '';
    const pieces = [];
    let len = 0;
    const push = (str) => {
      if (!str || len >= maxChars) return;
      const slice = str.slice(0, maxChars - len);
      pieces.push(slice);
      len += slice.length;
    };
    const walk = (node) => {
      if (!node || len >= maxChars) return;
      if (node.nodeType === 3) {
        push(node.nodeValue || '');
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (/^(script|style|noscript|template|iframe|input|textarea|select)$/.test(tag)) return;
      if (hasSensitiveAttr(el)) return;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity) === 0) return;
      if (tag === 'math' || el.classList.contains('katex') || tag === 'mjx-container') {
        const tex = el.querySelector('annotation[encoding="application/x-tex"]')?.textContent
          || el.getAttribute('alttext')
          || el.getAttribute('aria-label');
        if (tex && tex.trim()) {
          push(' ' + tex.trim() + ' ');
          return;
        }
      }
      if (tag === 'img') {
        const alt = el.getAttribute('alt');
        if (alt && alt.trim()) push(' ' + alt.trim() + ' ');
        return;
      }
      const isBlock = /^(p|div|li|tr|h[1-6]|figcaption|caption|section|article|blockquote|pre)$/.test(tag);
      if (isBlock && pieces.length > 0) push('\\n');
      for (const child of el.childNodes) walk(child);
      if (isBlock) push('\\n');
    };
    walk(root);
    return pieces.join('').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, maxChars);
  };
  const buildSelector = (el) => {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++, cur = cur.parentElement) {
      const tag = cur.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      let seg = tag;
      if (cur.id && /^[A-Za-z_][\\w-]{0,40}$/.test(cur.id)) {
        seg += '#' + cur.id;
        parts.unshift(seg);
        break;
      }
      const cls = Array.from(cur.classList || []).filter(c => /^[A-Za-z_][\\w-]{1,28}$/.test(c)).slice(0, 2);
      if (cls.length) seg += '.' + cls.join('.');
      parts.unshift(seg);
    }
    return parts.join(' > ').slice(0, 200);
  };
  const isMediaTag = (tag) => /^(figure|img|picture|svg|canvas|video)$/.test(tag);
  const resolveSmartTarget = (raw, preferMedia) => {
    if (!raw || raw.nodeType !== 1) return null;
    if (raw === document.documentElement || raw === document.body) return null;
    if (raw.id === '__papilot_picker_host__') return null;
    let el = raw;
    const svg = el.closest && el.closest('svg');
    if (svg) el = svg;
    const math = el.closest && el.closest('.katex-display, .katex, mjx-container, .MathJax, math');
    if (math) el = math;
    if (preferMedia) {
      const media = el.closest && el.closest('img, picture, svg, canvas, video');
      if (media) return media;
    }
    const tag = el.tagName.toLowerCase();
    if (/^(img|picture|svg|canvas)$/.test(tag)) {
      const fig = el.closest && el.closest('figure');
      if (fig && fig.querySelector('figcaption')) {
        const er = el.getBoundingClientRect();
        const fr = fig.getBoundingClientRect();
        if (er.width > 0 && er.height > 0 && fr.width <= er.width * 1.5 && fr.height <= er.height * 1.75 && fr.height <= innerHeight * 0.92) {
          return fig;
        }
      }
    }
    return el;
  };
  const classifyKindAndLabel = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (isMediaTag(tag) || role === 'img') {
      return { kind: 'figure', label: tag === 'svg' ? 'Diagram' : 'Figure' };
    }
    if (tag === 'table' || role === 'table' || role === 'grid') {
      return { kind: 'element', label: 'Table' };
    }
    if (tag === 'math' || tag === 'mjx-container' || el.classList.contains('katex') || el.classList.contains('katex-display') || el.classList.contains('MathJax')) {
      return { kind: 'element', label: 'Equation' };
    }
    if (tag === 'pre' || tag === 'code') {
      return { kind: 'element', label: 'Code' };
    }
    if (tag === 'blockquote') {
      return { kind: 'element', label: 'Quote' };
    }
    const rect = el.getBoundingClientRect();
    const area = Math.max(1, rect.width * rect.height);
    const primaryMedia = el.querySelector && el.querySelector('img, svg, canvas');
    if (primaryMedia) {
      const mr = primaryMedia.getBoundingClientRect();
      if ((mr.width * mr.height) / area >= 0.35 || el.querySelector('figcaption')) {
        return { kind: 'figure', label: 'Figure' };
      }
    }
    if (/^(article|section)$/.test(tag) || role === 'article' || /card|review|note/i.test(String(el.className || ''))) {
      return { kind: 'element', label: 'Card' };
    }
    return { kind: 'element', label: 'Element' };
  };
  // Align coordinates with capturePage(), which captures the full layout viewport
  // including classic scrollbars (innerWidth x innerHeight) and adjusts for pinch-zoom.
  const clampRect = (r) => {
    const vv = window.visualViewport;
    const pinchScale = vv && Number.isFinite(vv.scale) && vv.scale > 0 ? vv.scale : 1;
    const offsetX = vv && pinchScale !== 1 ? (vv.offsetLeft || 0) : 0;
    const offsetY = vv && pinchScale !== 1 ? (vv.offsetTop || 0) : 0;
    const vw = innerWidth || (vv?.width || 1);
    const vh = innerHeight || (vv?.height || 1);
    const left = (r.left - offsetX) * pinchScale;
    const top = (r.top - offsetY) * pinchScale;
    const right = (r.right - offsetX) * pinchScale;
    const bottom = (r.bottom - offsetY) * pinchScale;
    const x1 = Math.max(0, Math.min(vw, left));
    const y1 = Math.max(0, Math.min(vh, top));
    const x2 = Math.max(x1, Math.min(vw, right));
    const y2 = Math.max(y1, Math.min(vh, bottom));
    return {
      rect: { x: x1, y: y1, width: x2 - x1, height: y2 - y1 },
      viewport: { width: vw, height: vh },
    };
  };
  const extractElementInfo = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || undefined;
    const { kind, label } = classifyKindAndLabel(el);
    let caption = '';
    const ownCaption = el.querySelector && el.querySelector('figcaption, caption');
    if (ownCaption) caption = cleanSpace(extractMathAwareText(ownCaption, 800), 800);
    if (!caption) {
      const parentFig = el.closest && el.closest('figure');
      const figCap = parentFig && parentFig.querySelector('figcaption');
      if (figCap) caption = cleanSpace(extractMathAwareText(figCap, 800), 800);
    }
    const primaryImg = tag === 'img' ? el : (el.querySelector && el.querySelector('img'));
    const alt = cleanSpace((primaryImg && primaryImg.getAttribute('alt')) || el.getAttribute('aria-label') || el.getAttribute('title') || '', 400);
    const imgSrc = primaryImg && primaryImg.currentSrc ? String(primaryImg.currentSrc) : (primaryImg && primaryImg.src ? String(primaryImg.src) : '');
    const headingEl = /^h[1-6]$/.test(tag) ? el : (el.querySelector && el.querySelector('h1, h2, h3, h4, h5, h6'));
    const heading = headingEl ? cleanSpace(extractMathAwareText(headingEl, 240), 240) : '';
    const text = extractMathAwareText(el, 6000);
    return {
      kind,
      info: {
        tagName: tag,
        role,
        label,
        caption: caption || undefined,
        alt: alt || undefined,
        imgSrc: imgSrc || undefined,
        heading: heading || undefined,
        selector: buildSelector(el) || undefined,
        text: text || undefined,
      },
    };
  };
  const extractRegionInfo = (r) => {
    const area = Math.max(1, (r.right - r.left) * (r.bottom - r.top));
    let bestImg = null;
    let bestImgOverlap = 0;
    for (const img of document.querySelectorAll('img')) {
      const ir = img.getBoundingClientRect();
      const ov = rectsOverlapArea(r, ir);
      if (ov > bestImgOverlap && ov >= Math.min(ir.width * ir.height, area) * 0.25) {
        bestImgOverlap = ov;
        bestImg = img;
      }
    }
    let caption = '';
    for (const cap of document.querySelectorAll('figcaption, caption')) {
      const cr = cap.getBoundingClientRect();
      if (rectsOverlapArea(r, cr) > 0) {
        caption = cleanSpace(extractMathAwareText(cap, 800), 800);
        if (caption) break;
      }
    }
    const textSnippets = [];
    const seen = new Set();
    let totalLen = 0;
    const candidates = document.querySelectorAll('h1,h2,h3,h4,p,figcaption,caption,li,td,th,pre,blockquote,.katex,mjx-container');
    for (const node of candidates) {
      if (totalLen >= 4000) break;
      if (isSensitive(node)) continue;
      const nr = node.getBoundingClientRect();
      if (nr.width <= 0 || nr.height <= 0) continue;
      const ov = rectsOverlapArea(r, nr);
      if (ov <= 0 || ov < Math.min(nr.width * nr.height, area) * 0.2) continue;
      const snippet = cleanSpace(extractMathAwareText(node, 1000), 1000);
      if (!snippet || seen.has(snippet)) continue;
      seen.add(snippet);
      textSnippets.push(snippet);
      totalLen += snippet.length + 1;
    }
    const alt = bestImg ? cleanSpace(bestImg.getAttribute('alt') || '', 400) : '';
    const imgSrc = bestImg ? String(bestImg.currentSrc || bestImg.src || '') : '';
    return {
      label: 'Region',
      caption: caption || undefined,
      alt: alt || undefined,
      imgSrc: imgSrc || undefined,
      text: textSnippets.join('\\n') || undefined,
    };
  };
`;

/**
 * Builds the isolated-world script that renders a closed-Shadow-DOM interactive
 * element & freeform-region picker directly on top of a live webpage.
 */
export function buildInteractivePickerScript(): string {
  return `new Promise((resolve) => {
    if (typeof globalThis.__papilotPickerCancel === 'function') {
      try { globalThis.__papilotPickerCancel(); } catch {}
    }
    ${ELEMENT_EXTRACTOR_HELPERS}
    const host = document.createElement('div');
    host.id = '__papilot_picker_host__';
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = \`
      :host {
        all: initial;
        --picker-accent: #1b4ed8;
        --picker-fill: color-mix(in srgb, var(--picker-accent) 13%, transparent);
        --picker-drag-fill: color-mix(in srgb, var(--picker-accent) 16%, transparent);
      }
      @media (prefers-color-scheme: dark) {
        :host {
          --picker-accent: #346bf1;
        }
      }
      .box {
        position: fixed;
        box-sizing: border-box;
        border: 2px solid var(--picker-accent);
        background: var(--picker-fill);
        border-radius: 6px;
        box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.72), 0 8px 24px rgba(0, 0, 0, 0.18);
        pointer-events: none;
        display: none;
        transition: none;
      }
      .box.dragging {
        border-style: dashed;
        background: var(--picker-drag-fill);
      }
      .tag {
        position: fixed;
        display: none;
        align-items: center;
        gap: 6px;
        max-width: min(440px, calc(100vw - 16px));
        padding: 4px 9px;
        border-radius: 999px;
        border: 1px solid rgba(255, 255, 255, 0.12);
        background: rgba(17, 17, 17, 0.92);
        color: #f5f5f5;
        font: 500 12px/1.35 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", system-ui, sans-serif;
        letter-spacing: 0.01em;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.32);
        pointer-events: none;
      }
      .tag-kind {
        color: color-mix(in srgb, var(--picker-accent) 55%, #ffffff);
        font-weight: 600;
      }
      .tag-dim {
        color: #d4d4d8;
        font-variant-numeric: tabular-nums;
      }
      .tag-hint {
        color: #a3a3a3;
      }
    \`;
    const box = document.createElement('div');
    box.className = 'box';
    const tag = document.createElement('div');
    tag.className = 'tag';
    shadow.append(style, box, tag);
    (document.documentElement || document.body).appendChild(host);

    const cursorStyle = document.createElement('style');
    cursorStyle.id = '__papilot_picker_cursor__';
    cursorStyle.textContent = 'html, body, body * { cursor: crosshair !important; user-select: none !important; -webkit-user-select: none !important; }';
    (document.head || document.documentElement).appendChild(cursorStyle);

    let done = false;
    let currentEl = null;
    let childStack = [];
    let pointerDown = false;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let dragRect = null;

    const suppressEvent = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
    };

    const removeOverlayAndInteractiveListeners = () => {
      window.removeEventListener('pointermove', onPointerMove, true);
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('pointerup', onPointerUp, true);
      window.removeEventListener('pointercancel', onPointerCancel, true);
      window.removeEventListener('blur', onPointerCancel, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('pagehide', cancel, true);
      window.removeEventListener('beforeunload', cancel, true);
      host.remove();
      cursorStyle.remove();
      if (globalThis.__papilotPickerCancel === cancel) {
        delete globalThis.__papilotPickerCancel;
      }
    };

    // Keep trailing click/auxclick/contextmenu/mouse suppressors alive briefly so the
    // concluding pointer gesture never leaks into page links or Electron's context menu.
    const releaseTrailingSuppressors = (delayMs) => {
      const detach = () => {
        window.removeEventListener('mousedown', suppressEvent, true);
        window.removeEventListener('mouseup', suppressEvent, true);
        window.removeEventListener('dragstart', suppressEvent, true);
        window.removeEventListener('click', suppressEvent, true);
        window.removeEventListener('auxclick', suppressEvent, true);
        window.removeEventListener('dblclick', suppressEvent, true);
        window.removeEventListener('contextmenu', onContextMenu, true);
      };
      if (delayMs > 0) {
        setTimeout(detach, delayMs);
      } else {
        detach();
      }
    };

    const finish = (payload, swallowMs = 80) => {
      if (done) return;
      done = true;
      removeOverlayAndInteractiveListeners();
      releaseTrailingSuppressors(swallowMs);
      requestAnimationFrame(() => requestAnimationFrame(() => resolve(payload)));
    };

    const cancel = (swallowMs = 0) => {
      if (done) return;
      done = true;
      removeOverlayAndInteractiveListeners();
      releaseTrailingSuppressors(swallowMs);
      resolve({ status: 'cancelled' });
    };
    globalThis.__papilotPickerCancel = () => cancel(0);

    const renderRect = (r, kindText, hintText, isDrag) => {
      if (!r || r.width < 2 || r.height < 2) {
        box.style.display = 'none';
        tag.style.display = 'none';
        return;
      }
      box.className = isDrag ? 'box dragging' : 'box';
      box.style.display = 'block';
      box.style.left = r.left + 'px';
      box.style.top = r.top + 'px';
      box.style.width = r.width + 'px';
      box.style.height = r.height + 'px';

      tag.textContent = '';
      const k = document.createElement('span');
      k.className = 'tag-kind';
      k.textContent = kindText;
      const d = document.createElement('span');
      d.className = 'tag-dim';
      d.textContent = Math.round(r.width) + '×' + Math.round(r.height);
      const h = document.createElement('span');
      h.className = 'tag-hint';
      h.textContent = hintText;
      tag.append(k, d, h);
      tag.style.display = 'inline-flex';
      const vw = innerWidth || 800;
      const vh = innerHeight || 600;
      const tagHeight = 28;
      const top = r.top >= tagHeight + 8 ? r.top - tagHeight - 6 : Math.min(vh - tagHeight - 6, r.bottom + 6);
      const left = Math.max(8, Math.min(vw - 260, r.left));
      tag.style.left = left + 'px';
      tag.style.top = Math.max(6, top) + 'px';
    };

    const renderCurrentElement = () => {
      if (!currentEl || !currentEl.isConnected) {
        renderRect(null, '', '', false);
        return;
      }
      const r = currentEl.getBoundingClientRect();
      const { label } = classifyKindAndLabel(currentEl);
      renderRect(r, label, '· Click · ↑ parent · Drag area · Esc', false);
    };

    const onContextMenu = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel(80);
    };

    const onPointerCancel = () => {
      pointerDown = false;
      dragging = false;
      dragRect = null;
      renderCurrentElement();
    };

    const onScroll = () => {
      if (!dragging) renderCurrentElement();
    };

    const onPointerMove = (e) => {
      if (pointerDown) {
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        if (!dragging && Math.hypot(dx, dy) >= 14) {
          dragging = true;
        }
        if (dragging) {
          const left = Math.min(startX, e.clientX);
          const top = Math.min(startY, e.clientY);
          const right = Math.max(startX, e.clientX);
          const bottom = Math.max(startY, e.clientY);
          dragRect = { left, top, right, bottom, width: right - left, height: bottom - top };
          renderRect(dragRect, 'Region', '· Release to capture · Esc', true);
          return;
        }
      }
      const raw = document.elementFromPoint(e.clientX, e.clientY);
      const next = resolveSmartTarget(raw, false);
      if (next && next !== currentEl) {
        currentEl = next;
        childStack = [];
        renderCurrentElement();
      }
    };

    const onPointerDown = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.button !== 0) {
        // Keep suppressors long enough to swallow mouseup/auxclick/contextmenu for right/middle click.
        cancel(400);
        return;
      }
      pointerDown = true;
      dragging = false;
      startX = e.clientX;
      startY = e.clientY;
      dragRect = null;
      const raw = document.elementFromPoint(e.clientX, e.clientY);
      const next = resolveSmartTarget(raw, false);
      if (next) {
        currentEl = next;
        childStack = [];
        renderCurrentElement();
      }
    };

    const confirmElement = (el, swallowMs = 120) => {
      if (!el || !el.isConnected) { cancel(swallowMs); return; }
      if (containsVisibleSensitive(el)) { cancel(swallowMs); return; }
      const { rect, viewport } = clampRect(el.getBoundingClientRect());
      if (rect.width < 8 || rect.height < 8) { cancel(swallowMs); return; }
      const extracted = extractElementInfo(el);
      finish({
        status: 'picked',
        kind: extracted.kind,
        rect,
        viewport,
        pageTitle: document.title || '',
        pageUrl: location.href,
        element: extracted.info,
      }, swallowMs);
    };

    const onPointerUp = (e) => {
      if (!pointerDown) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      pointerDown = false;
      if (dragging) {
        const boxRect = dragRect;
        dragging = false;
        dragRect = null;
        if (!boxRect || boxRect.width < 16 || boxRect.height < 16) {
          cancel(120);
          return;
        }
        if (rectIntersectsSensitive(boxRect)) {
          cancel(120);
          return;
        }
        const { rect, viewport } = clampRect(boxRect);
        if (rect.width < 12 || rect.height < 12) { cancel(120); return; }
        const info = extractRegionInfo({
          left: boxRect.left,
          top: boxRect.top,
          right: boxRect.right,
          bottom: boxRect.bottom,
        });
        finish({
          status: 'picked',
          kind: 'region',
          rect,
          viewport,
          pageTitle: document.title || '',
          pageUrl: location.href,
          element: info,
        }, 120);
        return;
      }
      confirmElement(currentEl, 120);
    };

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel(0);
      } else if (e.key === 'ArrowUp' && currentEl && !dragging) {
        const parent = currentEl.parentElement;
        if (parent && parent !== document.documentElement && parent !== document.body) {
          e.preventDefault();
          e.stopImmediatePropagation();
          childStack.push(currentEl);
          currentEl = parent;
          renderCurrentElement();
        }
      } else if (e.key === 'ArrowDown' && childStack.length > 0 && !dragging) {
        e.preventDefault();
        e.stopImmediatePropagation();
        currentEl = childStack.pop();
        renderCurrentElement();
      } else if (e.key === 'Enter' && currentEl && !dragging) {
        e.preventDefault();
        e.stopImmediatePropagation();
        confirmElement(currentEl, 0);
      }
    };

    window.addEventListener('pointermove', onPointerMove, true);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('pointerup', onPointerUp, true);
    window.addEventListener('pointercancel', onPointerCancel, true);
    window.addEventListener('blur', onPointerCancel, true);
    window.addEventListener('mousedown', suppressEvent, true);
    window.addEventListener('mouseup', suppressEvent, true);
    window.addEventListener('dragstart', suppressEvent, true);
    window.addEventListener('click', suppressEvent, true);
    window.addEventListener('auxclick', suppressEvent, true);
    window.addEventListener('dblclick', suppressEvent, true);
    window.addEventListener('contextmenu', onContextMenu, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('pagehide', cancel, true);
    window.addEventListener('beforeunload', cancel, true);
  })`;
}

/**
 * Builds an isolated-world script that immediately inspects the element under
 * a viewport point (used by right-click "Send Image / Element to Paper").
 */
export function buildPointCaptureScript(cssX: number, cssY: number, preferMedia: boolean): string {
  return `(() => {
    ${ELEMENT_EXTRACTOR_HELPERS}
    const raw = document.elementFromPoint(${JSON.stringify(cssX)}, ${JSON.stringify(cssY)});
    const el = resolveSmartTarget(raw, ${JSON.stringify(preferMedia)});
    if (!el || !el.isConnected || containsVisibleSensitive(el)) return { status: 'cancelled' };
    const { rect, viewport } = clampRect(el.getBoundingClientRect());
    if (rect.width < 8 || rect.height < 8) return { status: 'cancelled' };
    const extracted = extractElementInfo(el);
    return {
      status: 'picked',
      kind: ${JSON.stringify(preferMedia)} ? 'figure' : extracted.kind,
      rect,
      viewport,
      pageTitle: document.title || '',
      pageUrl: location.href,
      element: extracted.info,
    };
  })()`;
}
