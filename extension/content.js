(() => {
  if (window.__AGY_FLOW_VIDEO_CONTENT_LOADED__) return;
  window.__AGY_FLOW_VIDEO_CONTENT_LOADED__ = true;

  const jobs = new Map();
  let activeJobId = null;
  const tapSeenVideoUrls = [];

  window.addEventListener('message', (evt) => {
    if (evt.source !== window) return;
    const d = evt.data;
    if (!d || d.__agyFlowTap !== true || d.kind !== 'video_urls' || !Array.isArray(d.urls)) return;
    for (const u of d.urls) {
      if (typeof u === 'string' && u) {
        tapSeenVideoUrls.push({ url: u, key: normalizeVideoKey(u), ts: d.ts || Date.now() });
        if (tapSeenVideoUrls.length > 200) tapSeenVideoUrls.shift();
      }
    }
  });

  function sleep(ms) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type: 'SW_SLEEP', ms }, () => {
          void chrome.runtime.lastError;
          resolve();
        });
      } catch {
        setTimeout(resolve, ms);
      }
    });
  }

  function normText(s) {
    return String(s || '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Strip Material Symbols / Material Icons ligatures and decorative SVGs so
   * `<span class="material-symbols-outlined">videocam</span>视频` reads cleanly as `视频`,
   * and `360p` + `(i)` info icon reads cleanly as `360p`.
   */
  function getCleanText(el) {
    if (!el) return '';
    try {
      const clone = el.cloneNode(true);
      clone
        .querySelectorAll(
          'svg, img, [aria-hidden="true"], [role="tooltip"], mat-icon, .material-icons, .material-icons-outlined, .material-symbols-outlined, .material-symbols-rounded, [class*="material-symbol"], [class*="material-icon"]',
        )
        .forEach((n) => n.remove());
      return normText(clone.textContent || '');
    } catch {
      return normText(el.innerText || el.textContent || '');
    }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  }

  function queryAll(selector, root = document) {
    const out = [];
    try {
      out.push(...root.querySelectorAll(selector));
    } catch {}
    return out;
  }

  function normalizeVideoKey(url) {
    if (!url) return '';
    if (url.startsWith('blob:') || url.startsWith('data:')) return url;
    try {
      const u = new URL(url, location.href);
      return `${u.origin}${u.pathname}`;
    } catch {
      return url.split('?')[0];
    }
  }

  // ============================================================================
  // Composer & Bottom Bar Locators
  // ============================================================================
  function findPromptInput() {
    const candidates = [
      ...queryAll('.ProseMirror[contenteditable="true"]'),
      ...queryAll('[contenteditable="true"][role="textbox"]'),
      ...queryAll('textarea'),
      ...queryAll('[contenteditable="true"]'),
    ].filter((el) => isVisible(el) && !el.closest('.cdk-overlay-pane, [role="dialog"], [data-radix-popper-content-wrapper]'));

    // Prefer inputs matching Flow's placeholder/aria or positioned in the lower half of the viewport.
    const scored = candidates
      .map((el) => {
        const rect = el.getBoundingClientRect();
        const hint = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-placeholder') || ''} ${getCleanText(el.parentElement)}`;
        let score = 0;
        if (el.classList.contains('ProseMirror')) score += 6;
        if (/您希望创作什么|创作|提示词|what.*create|describe|prompt/i.test(hint)) score += 10;
        if (rect.top > window.innerHeight * 0.45) score += 4;
        if (rect.width >= 180) score += 2;
        return { el, score };
      })
      .sort((a, b) => b.score - a.score);

    return scored[0]?.el || null;
  }

  function findComposerRoot(inputEl) {
    const anchor = inputEl || findPromptInput();
    if (!anchor) return null;
    let cur = anchor.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const buttons = queryAll('button, [role="button"], [role="switch"]', cur).filter(isVisible);
      const rect = cur.getBoundingClientRect();
      if (buttons.length >= 2 && rect.height < window.innerHeight * 0.55) {
        if (
          cur.tagName.toLowerCase().includes('prompt-box') ||
          buttons.some((b) => /(视频|图片|video|image).*(360p|720p|1080p|x[1-4]|秒|\ds)/i.test(getCleanText(b)))
        ) {
          return cur;
        }
      }
      cur = cur.parentElement;
    }
    // Fallback: closest ancestor with >= 3 visible buttons
    cur = anchor.parentElement;
    while (cur && cur !== document.body) {
      const buttons = queryAll('button, [role="button"], [role="switch"]', cur).filter(isVisible);
      if (buttons.length >= 3 && cur.getBoundingClientRect().height < window.innerHeight * 0.5) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return anchor.parentElement || document.body;
  }

  function findSettingsPill(root) {
    const scope = root || findComposerRoot() || document;
    const buttons = queryAll('button, [role="button"]', scope).filter(isVisible);
    const byText = buttons.find((b) =>
      /(视频|图片|video|image).*(360p|720p|1080p|x[1-4]|秒|\d+\s*s\b)/i.test(getCleanText(b)),
    );
    if (byText) return byText;
    return (
      buttons.find((b) => /(360p|720p|1080p).*x[1-4]/i.test(getCleanText(b))) ||
      buttons.find((b) => b.getAttribute('aria-haspopup') === 'dialog' || b.getAttribute('aria-haspopup') === 'menu') ||
      null
    );
  }

  function findSubmitButton(root) {
    const scope = root || findComposerRoot();
    if (!scope) return null;
    const buttons = queryAll('button', scope).filter(isVisible);
    const byAria = buttons.find((b) => {
      const info = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${normText(b.textContent)}`;
      return /(^|\s)(生成|创建|发送|提交|generate|create|submit|arrow_forward)(\s|$)/i.test(info);
    });
    if (byAria) return byAria;
    // Rightmost button inside the composer bar
    return buttons.sort((a, b) => b.getBoundingClientRect().right - a.getBoundingClientRect().right)[0] || null;
  }

  function findAddButton(root) {
    const scope = root || findComposerRoot();
    if (!scope) return null;
    const buttons = queryAll('button', scope).filter(isVisible);
    const byLabel = buttons.find((b) => {
      const clean = getCleanText(b);
      const raw = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${normText(b.textContent)}`;
      return clean === '+' || /(添加|上传|素材|add|upload|attach)/i.test(raw);
    });
    if (byLabel) return byLabel;
    // Leftmost button inside the composer bar
    return buttons.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left)[0] || null;
  }

  /**
   * Locate the Flow Agent mode switch (slashed double-star next to submit arrow).
   * CRITICAL: This is NOT a mute button — turning it ON hides the direct settings pill.
   */
  function findAgentToggle(root) {
    const scope = root || findComposerRoot();
    if (!scope) return null;
    const controls = queryAll('[role="switch"], button', scope).filter(isVisible);
    const byLabel = controls.find((el) => {
      const info = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''} ${el.getAttribute('data-tooltip') || ''}`;
      return /flow\s*agent|agent|智能体|代理/i.test(info);
    });
    if (byLabel) return byLabel;

    const pill = findSettingsPill(scope);
    const submit = findSubmitButton(scope);
    if (pill && submit) {
      const pr = pill.getBoundingClientRect();
      const sr = submit.getBoundingClientRect();
      const between = controls.find((el) => {
        if (el === pill || el === submit) return false;
        const r = el.getBoundingClientRect();
        return r.left >= pr.right - 8 && r.right <= sr.left + 8;
      });
      if (between) return between;
    }
    return null;
  }

  function isToggleOn(el) {
    if (!el) return false;
    const checked = el.getAttribute('aria-checked');
    if (checked === 'true') return true;
    if (checked === 'false') return false;
    const pressed = el.getAttribute('aria-pressed');
    if (pressed === 'true') return true;
    if (pressed === 'false') return false;
    const state = el.getAttribute('data-state');
    if (state === 'checked' || state === 'on') return true;
    if (state === 'unchecked' || state === 'off') return false;
    const label = `${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`;
    if (/turn\s*off|关闭/i.test(label)) return true;
    if (/turn\s*on|开启/i.test(label)) return false;
    return false;
  }

  async function ensureAgentOff(root) {
    const toggle = findAgentToggle(root);
    if (!toggle) return { found: false, ok: true, state: 'not_present' };
    if (!isToggleOn(toggle)) return { found: true, ok: true, alreadyOff: true };
    toggle.click();
    await sleep(300);
    return { found: true, ok: !isToggleOn(toggle), toggledOff: true };
  }

  // ============================================================================
  // Settings Popover & Controls (Angular CDK Overlay + Radix Portal compatible)
  // ============================================================================
  function findSettingsPopover() {
    const panes = [
      ...queryAll('.cdk-overlay-pane'),
      ...queryAll('[data-radix-popper-content-wrapper]'),
      ...queryAll('[role="dialog"]'),
      ...queryAll('[role="menu"]'),
    ].filter(isVisible);

    for (let i = panes.length - 1; i >= 0; i -= 1) {
      const pane = panes[i];
      const txt = getCleanText(pane);
      if (/(16:9|9:16)/.test(txt) && /(x1|720p|360p|时长|duration)/i.test(txt)) {
        return pane;
      }
    }
    return null;
  }

  async function openSettingsPopover(root) {
    const existing = findSettingsPopover();
    if (existing) return existing;
    const pill = findSettingsPill(root);
    if (!pill) throw new Error('Settings pill button (e.g. "视频 · 720p · 4 秒 x1") not found.');
    pill.click();
    const deadline = Date.now() + 3500;
    while (Date.now() < deadline) {
      await sleep(120);
      const pop = findSettingsPopover();
      if (pop && pop.getBoundingClientRect().height > 100) return pop;
    }
    throw new Error('Settings popover did not open after clicking the settings pill.');
  }

  async function closeSettingsPopover(root) {
    if (!findSettingsPopover()) return;
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(200);
    if (findSettingsPopover()) {
      const pill = findSettingsPill(root);
      pill?.click();
      await sleep(200);
    }
  }

  function isOptionSelected(el) {
    if (!el) return false;
    if (el.getAttribute('aria-selected') === 'true') return true;
    if (el.getAttribute('aria-pressed') === 'true') return true;
    if (el.getAttribute('aria-checked') === 'true') return true;
    const ds = el.getAttribute('data-state');
    if (ds === 'active' || ds === 'on' || ds === 'checked') return true;
    const cls = String(el.className || '');
    if (/\b(active|selected|is-active|mat-button-toggle-checked)\b/i.test(cls)) return true;
    return false;
  }

  async function clickPopoverOption(popover, matcher, labelForReport) {
    const candidates = queryAll('button, [role="tab"], [role="radio"], [role="button"], mat-button-toggle', popover).filter(
      isVisible,
    );
    const match = candidates.find((el) => matcher.test(getCleanText(el)));
    if (!match) return { ok: false, reason: `Option not found: ${labelForReport}` };
    const clickable = match.tagName === 'MAT-BUTTON-TOGGLE' ? match.querySelector('button') || match : match;
    if (isOptionSelected(match) || isOptionSelected(clickable)) {
      return { ok: true, alreadySet: true, value: getCleanText(match) };
    }
    clickable.click();
    await sleep(180);
    return { ok: true, value: getCleanText(match) };
  }

  async function selectModelInPopover(popover, targetModel) {
    const want = normText(targetModel);
    if (!want) return { ok: true, skipped: true };

    const triggers = queryAll('button, [role="combobox"], mat-select', popover).filter(isVisible);
    const trigger = triggers.find((el) => /(Omni|Veo|Imagen|Flash|Fast|Quality|Lite)/i.test(getCleanText(el)));
    if (!trigger) return { ok: false, reason: 'Model dropdown trigger not found in settings popover' };

    const curText = getCleanText(trigger);
    if (curText.toLowerCase().includes(want.toLowerCase())) {
      return { ok: true, alreadySet: true, value: curText };
    }

    trigger.click();
    await sleep(250);

    // Search for newly mounted listbox/menu overlay (excluding the settings popover itself)
    const optionDeadline = Date.now() + 2500;
    let chosen = null;
    while (Date.now() < optionDeadline && !chosen) {
      const options = queryAll('[role="option"], [role="menuitem"], mat-option, [data-radix-collection-item]').filter(
        (el) => isVisible(el) && !popover.contains(el),
      );
      chosen =
        options.find((el) => getCleanText(el).toLowerCase() === want.toLowerCase()) ||
        options.find((el) => getCleanText(el).toLowerCase().includes(want.toLowerCase()));
      if (!chosen) await sleep(120);
    }

    if (!chosen) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(150);
      return { ok: false, reason: `Model option "${want}" not found (current="${curText}")` };
    }

    const pickedLabel = getCleanText(chosen);
    chosen.click();
    await sleep(250);
    return { ok: true, value: pickedLabel };
  }

  async function setDurationSlider(popover, targetSec) {
    const want = Number(targetSec);
    if (!Number.isFinite(want)) return { ok: true, skipped: true };

    const slider = popover.querySelector('input[type="range"], [role="slider"]');
    if (!slider) return { ok: false, reason: 'Duration slider not found in settings popover' };

    // Always prefer the human-visible duration label ("4 秒" / "4s") as ground truth,
    // because Flow's underlying <input type="range"> can be 0-based (min=0..12 for 3..15s).
    const readDisplayedSec = () => {
      const m = getCleanText(popover).match(/(?:时长|duration)[^\d]{0,20}(\d+)\s*(?:秒|s\b|sec)/i);
      if (m) return Number(m[1]);
      const avText = slider.getAttribute('aria-valuetext') || '';
      const mt = avText.match(/(\d+)/);
      if (mt) return Number(mt[1]);
      const av = Number(slider.getAttribute('aria-valuenow'));
      if (Number.isFinite(av) && av >= 3 && av <= 15) return av;
      return NaN;
    };

    const initial = readDisplayedSec();
    if (initial === want) return { ok: true, alreadySet: true, value: want };

    const setRawInputValue = (el, val) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(el, String(val));
      else el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    };

    // Branch A: Native <input type="range"> using relative delta from current displayed seconds
    if (slider.tagName === 'INPUT' && Number.isFinite(initial)) {
      const curRaw = Number(slider.value);
      const step = Number(slider.step) || 1;
      const minRaw = slider.min !== '' ? Number(slider.min) : -Infinity;
      const maxRaw = slider.max !== '' ? Number(slider.max) : Infinity;
      if (Number.isFinite(curRaw)) {
        const nextRaw = Math.min(maxRaw, Math.max(minRaw, curRaw + (want - initial) * step));
        setRawInputValue(slider, nextRaw);
        await sleep(160);
        const after = readDisplayedSec();
        if (after === want) {
          return { ok: true, value: after, rawValue: nextRaw };
        }
      }
    }

    // Branch B: Keyboard ArrowLeft/ArrowRight closed-loop against displayed seconds
    slider.focus?.();
    for (let i = 0; i < 20; i += 1) {
      const cur = readDisplayedSec();
      if (cur === want) return { ok: true, value: cur };
      if (!Number.isFinite(cur)) break;
      const key = cur < want ? 'ArrowRight' : 'ArrowLeft';
      slider.dispatchEvent(new KeyboardEvent('keydown', { key, code: key, bubbles: true, cancelable: true }));
      slider.dispatchEvent(new KeyboardEvent('keyup', { key, code: key, bubbles: true }));
      await sleep(60);
      const next = readDisplayedSec();
      if (next === cur) break;
      if ((cur < want && next > want) || (cur > want && next < want)) {
        return { ok: false, reason: `Duration ${want}s not supported by slider step (got ${next}s)` };
      }
    }

    // Branch C: Pointer fallback along slider track (mapped to 3..15s)
    const minSec = 3;
    const maxSec = 15;
    const track = slider.closest('[data-orientation="horizontal"], mat-slider') || slider.parentElement;
    if (track) {
      const rect = track.getBoundingClientRect();
      const ratio = Math.min(1, Math.max(0, (want - minSec) / (maxSec - minSec)));
      const clientX = rect.left + rect.width * ratio;
      const clientY = rect.top + rect.height / 2;
      for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
        track.dispatchEvent(
          new PointerEvent(type, {
            clientX,
            clientY,
            pointerId: 1,
            buttons: type === 'pointerup' ? 0 : 1,
            bubbles: true,
          }),
        );
        await sleep(30);
      }
    }
    const finalVal = readDisplayedSec();
    return {
      ok: finalVal === want,
      value: finalVal,
      ...(finalVal !== want ? { reason: `Wanted ${want}s, slider ended at ${finalVal}s` } : {}),
    };
  }

  function parseQuotedCredits(popover) {
    if (!popover) return null;
    const txt = getCleanText(popover);
    const m = txt.match(/(\d+)\s*(?:个?点数|credits?)/i);
    return m ? Number(m[1]) : null;
  }

  // ============================================================================
  // Attachment Clearing & Reference Image Upload (MAIN-world Hijack + Fallbacks)
  // ============================================================================
  function countAttachmentThumbnails(root) {
    const scope = root || findComposerRoot();
    if (!scope) return 0;
    const composerRect = scope.getBoundingClientRect();
    // Search composer + its immediate parent (some Flow versions render attachment chips right above the input bar).
    const searchRoot = scope.parentElement && scope.parentElement !== document.body ? scope.parentElement : scope;
    return queryAll('img', searchRoot).filter((img) => {
      if (!isVisible(img)) return false;
      const r = img.getBoundingClientRect();
      const nearComposer = r.bottom >= composerRect.top - 140 && r.top <= composerRect.bottom + 20;
      return nearComposer && r.width >= 18 && r.height >= 18 && img.complete && img.naturalWidth > 0;
    }).length;
  }

  async function clearExistingAttachments(root) {
    const scope = root || findComposerRoot();
    if (!scope) return 0;
    const searchRoot = scope.parentElement && scope.parentElement !== document.body ? scope.parentElement : scope;
    const composerRect = scope.getBoundingClientRect();
    let removed = 0;
    for (let pass = 0; pass < 8; pass += 1) {
      const closeBtns = queryAll('button', searchRoot).filter((b) => {
        if (!isVisible(b)) return false;
        const r = b.getBoundingClientRect();
        if (r.bottom < composerRect.top - 140 || r.top > composerRect.bottom + 20) return false;
        const raw = `${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${normText(b.textContent)}`;
        if (!/(remove|delete|close|移除|删除|取消|×|✕)/i.test(raw)) return false;
        // Must sit on/next to an attachment thumbnail image, never the main "+" toggle button
        const parent = b.closest('[class*="chip"], [class*="attach"], [class*="thumb"], [class*="asset"], [class*="frame"]') || b.parentElement;
        return Boolean(parent && parent.querySelector('img'));
      });
      if (closeBtns.length === 0) break;
      closeBtns[0].click();
      removed += 1;
      await sleep(220);
    }
    return removed;
  }

  function base64ToFile(img) {
    const bin = atob(img.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], img.name || 'reference.png', {
      type: img.mimeType || 'image/png',
      lastModified: Date.now(),
    });
  }

  async function armFileHijack(filesMeta) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'ARM_FILE_HIJACK', files: filesMeta }, (res) => {
        void chrome.runtime.lastError;
        resolve(Boolean(res?.ok));
      });
    });
  }

  async function waitForFileInjectedOrUploadButton(timeoutMs = 2500) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          window.removeEventListener('__ag_flow_file_injected__', onInjected);
          resolve(v);
        }
      };
      const onInjected = (e) => finish({ injected: true, detail: e.detail });
      window.addEventListener('__ag_flow_file_injected__', onInjected);
      const timer = setTimeout(() => finish({ injected: false }), timeoutMs);
    });
  }

  function findAssetPickerOverlay() {
    const overlays = [
      ...queryAll('.cdk-overlay-pane'),
      ...queryAll('[data-radix-popper-content-wrapper]'),
      ...queryAll('[role="dialog"]'),
      ...queryAll('[role="menu"]'),
    ].filter(isVisible);
    for (let i = overlays.length - 1; i >= 0; i -= 1) {
      const txt = getCleanText(overlays[i]);
      if (/(上传媒体|添加到提示|搜索资源|upload\s*media|add\s*to\s*prompt|search\s*assets)/i.test(txt)) {
        return overlays[i];
      }
    }
    return null;
  }

  function findUploadButtonInOverlay() {
    const picker = findAssetPickerOverlay();
    const overlays = picker
      ? [picker]
      : [
          ...queryAll('.cdk-overlay-pane'),
          ...queryAll('[data-radix-popper-content-wrapper]'),
          ...queryAll('[role="dialog"]'),
          ...queryAll('[role="menu"]'),
        ].filter(isVisible);
    for (let i = overlays.length - 1; i >= 0; i -= 1) {
      const btns = queryAll('button, [role="menuitem"]', overlays[i]).filter(isVisible);
      const uploadBtn = btns.find((b) =>
        /(上传媒体|上传|从设备|本地|upload\s*media|upload|from\s*device|add\s*media)/i.test(
          `${getCleanText(b)} ${b.getAttribute('aria-label') || ''}`,
        ),
      );
      if (uploadBtn) return uploadBtn;
    }
    return null;
  }

  /**
   * After uploading a file inside Flow's Asset Picker dialog, wait for the newly uploaded
   * asset row to finish processing (thumbnail ready), select the newest matching row,
   * verify the right-hand preview updated, and click "添加到提示" (Add to prompt).
   */
  async function selectUploadedAssetAndConfirm(fileName, timeoutMs = 25000) {
    const cleanStem = String(fileName || '')
      .replace(/\.[^.]+$/, '')
      .toLowerCase();
    // Prefer exact unique upload tag prefix (e.g. "u9k2ab_") when present so we NEVER match an older asset.
    const uniqMatch = cleanStem.match(/^(u[a-z0-9]{5,7}_)/);
    const stemMatch = uniqMatch ? uniqMatch[1] : cleanStem.slice(0, 18);
    const deadline = Date.now() + timeoutMs;

    const getPreviewImgSrc = (picker) => {
      if (!picker) return '';
      const imgs = queryAll('img', picker).filter((img) => {
        if (!isVisible(img)) return false;
        const r = img.getBoundingClientRect();
        return r.width >= 150 && r.height >= 100;
      });
      return imgs[0] ? imgs[0].currentSrc || imgs[0].src || '' : '';
    };

    const initialPicker = findAssetPickerOverlay();
    const initialPreviewSrc = getPreviewImgSrc(initialPicker);

    let selected = false;
    let firstSeenAt = 0;
    while (Date.now() < deadline) {
      const picker = findAssetPickerOverlay();
      if (!picker) {
        return { autoClosed: true, confirmed: true };
      }

      // Locate clickable rows/items inside the left asset list matching our uploaded IMAGE filename
      const pickerRect = picker.getBoundingClientRect();
      const candidates = queryAll('button, [role="option"], [role="listitem"], [tabindex="0"], li, div', picker).filter(
        (el) => {
          if (!isVisible(el)) return false;
          const r = el.getBoundingClientRect();
          if (r.height < 32 || r.height > 110 || r.width < 110 || r.width > 420) return false;
          // Must be in the asset list column (left half of picker), not the right preview pane
          if (r.left > pickerRect.left + pickerRect.width * 0.55) return false;
          const txt = getCleanText(el).toLowerCase();
          if (/(视频|\bvideo\b)/i.test(txt) && !/(图片|\bimage\b)/i.test(txt)) return false;
          return stemMatch ? txt.includes(stemMatch) : /(图片|image)/i.test(txt);
        },
      );

      // Sort by top position first (Flow "最近/Recent" puts the brand-new upload at the very top!),
      // then prefer the row container that directly contains an <img> thumbnail.
      const rowsWithImg = candidates.filter((el) => Boolean(el.querySelector('img')));
      const pool = rowsWithImg.length > 0 ? rowsWithImg : candidates;
      const targetRow = pool.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        if (Math.abs(ra.top - rb.top) > 12) return ra.top - rb.top;
        return ra.width * ra.height - rb.width * rb.height;
      })[0];

      if (targetRow) {
        if (!firstSeenAt) firstSeenAt = Date.now();
        const rowImg = targetRow.querySelector('img');
        const thumbLoaded = Boolean(rowImg && rowImg.complete && rowImg.naturalWidth > 0);
        // Brand-new Flow uploads often show a placeholder SVG icon (no <img>) while still selectable.
        // Click once thumbnail loads OR after 1.5s of row visibility.
        if (thumbLoaded || Date.now() - firstSeenAt >= 1500) {
          const clickable =
            targetRow.closest('button, [role="option"], [role="listitem"], li') || targetRow;
          clickable.click();
          await sleep(600);
          const curPicker = findAssetPickerOverlay();
          if (!curPicker) return { autoClosed: true, confirmed: true };
          const nowPreviewSrc = getPreviewImgSrc(curPicker);
          const confirmBtnReady = queryAll('button', curPicker)
            .filter(isVisible)
            .some(
              (b) =>
                /^(添加到提示|添加至提示|使用|add\s*to\s*prompt|add\s*to\s*scene|use\s*as|confirm|apply)/i.test(
                  getCleanText(b),
                ) &&
                !b.disabled &&
                b.getAttribute('aria-disabled') !== 'true',
            );
          if (
            !initialPreviewSrc ||
            (nowPreviewSrc && nowPreviewSrc !== initialPreviewSrc) ||
            (rowImg && rowImg.src === nowPreviewSrc) ||
            (confirmBtnReady && Date.now() - firstSeenAt >= 3000)
          ) {
            selected = true;
            break;
          }
          // Retry clicking the inner row directly if outer container didn't handle click
          targetRow.click();
          await sleep(500);
          const retryPreviewSrc = getPreviewImgSrc(findAssetPickerOverlay());
          if (retryPreviewSrc && retryPreviewSrc !== initialPreviewSrc) {
            selected = true;
            break;
          }
        }
      }
      await sleep(400);
    }

    const picker = findAssetPickerOverlay();
    if (!picker) return { autoClosed: true, confirmed: true };
    if (!selected) {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(200);
      return { selected: false, confirmed: false, reason: `Uploaded image "${fileName}" thumbnail did not become selectable in Asset Picker.` };
    }

    // Click the primary confirm button ("添加到提示" / "Add to prompt")
    const confirmDeadline = Date.now() + 5000;
    while (Date.now() < confirmDeadline) {
      const curPicker = findAssetPickerOverlay();
      if (!curPicker) return { selected, confirmed: true };
      const confirmBtn = queryAll('button', curPicker)
        .filter(isVisible)
        .find((b) =>
          /^(添加到提示|添加至提示|使用|add\s*to\s*prompt|add\s*to\s*scene|use\s*as|confirm|apply)/i.test(
            getCleanText(b),
          ),
        );
      if (confirmBtn && !confirmBtn.disabled && confirmBtn.getAttribute('aria-disabled') !== 'true') {
        confirmBtn.click();
        await sleep(500);
        if (!findAssetPickerOverlay()) {
          return { selected, confirmed: true };
        }
        // Close picker if it stayed open to allow multi-select
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
        await sleep(250);
        return { selected, confirmed: true };
      }
      await sleep(250);
    }

    // Ensure picker is closed so prompt input is never occluded
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(200);
    return { selected, confirmed: false };
  }

  async function uploadSingleImage(root, inputEl, img, subMode, slotIndex) {
    const beforeThumbs = countAttachmentThumbnails(root);

    // Strategy 1: If a direct file input is already mounted inside composer, inject directly.
    const existingFileInput = queryAll('input[type="file"]', root).find((el) => !el.disabled);
    if (existingFileInput && subMode === 'ingredients') {
      const dt = new DataTransfer();
      dt.items.add(base64ToFile(img));
      existingFileInput.files = dt.files;
      existingFileInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      existingFileInput.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      await waitForAttachmentReady(root, beforeThumbs, 12000);
      if (countAttachmentThumbnails(root) > beforeThumbs) {
        return { ok: true, method: 'direct_file_input' };
      }
    }

    // Strategy 2: Arm MAIN-world file picker hijack, then click slot button (frames) or + button (ingredients).
    const armed = await armFileHijack([{ name: img.name, mimeType: img.mimeType, base64: img.base64 }]);
    let injectedPromise = waitForFileInjectedOrUploadButton(1800);

    let triggerBtn = null;
    if (subMode === 'frames') {
      const frameBtns = queryAll('button', root).filter(isVisible);
      const pattern =
        img.role === 'last_frame' || slotIndex === 1
          ? /^(尾帧|结束帧|结束|end|last(\s*frame)?)$/i
          : /^(首帧|起始帧|开始|start|first(\s*frame)?)$/i;
      triggerBtn = frameBtns.find((b) => pattern.test(getCleanText(b)) || pattern.test(b.getAttribute('aria-label') || ''));
    }
    if (!triggerBtn) {
      triggerBtn = findAddButton(root);
    }

    if (armed && triggerBtn) {
      triggerBtn.click();
      let res = await injectedPromise;

      // If clicking "+" or frame slot opened an asset drawer/menu instead of file picker, click its "Upload" button!
      if (!res.injected) {
        await sleep(250);
        const uploadBtn = findUploadButtonInOverlay();
        if (uploadBtn) {
          await armFileHijack([{ name: img.name, mimeType: img.mimeType, base64: img.base64 }]);
          injectedPromise = waitForFileInjectedOrUploadButton(2200);
          uploadBtn.click();
          res = await injectedPromise;
        }
      }

      if (res.injected) {
        const confirmRes = await selectUploadedAssetAndConfirm(img.name, 35000);
        const ready = await waitForAttachmentReady(root, beforeThumbs, 12000);
        return {
          ok: Boolean(confirmRes.confirmed && ready),
          method: 'main_world_hijack',
          ...confirmRes,
          thumbnailReady: ready,
        };
      }
      // Close any leftover overlay
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
      await sleep(150);
    }

    // In "frames" mode, never fire global drag-and-drop (it opens Flow's stuck "拖放媒体文件" overlay
    // and cannot target the Start/End frame slot).
    if (subMode === 'frames') {
      return { ok: false, method: 'frames_hijack_failed' };
    }

    // Strategy 3: Paste / Drop fallback onto prompt input & composer root (ingredients mode only)
    const file = base64ToFile(img);
    const dt = new DataTransfer();
    dt.items.add(file);
    if (inputEl) {
      inputEl.focus?.();
      try {
        const pasteEvt = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        inputEl.dispatchEvent(pasteEvt);
      } catch {}
    }
    await sleep(500);
    if (countAttachmentThumbnails(root) > beforeThumbs) {
      await waitForAttachmentReady(root, beforeThumbs, 12000);
      return { ok: true, method: 'paste_fallback' };
    }

    const dropTarget = inputEl || root;
    for (const type of ['dragenter', 'dragover', 'drop', 'dragleave', 'dragend']) {
      try {
        dropTarget.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
      } catch {}
      await sleep(60);
    }
    const ready = await waitForAttachmentReady(root, beforeThumbs, 12000);
    return { ok: ready, method: ready ? 'drop_fallback' : 'failed' };
  }

  async function waitForAttachmentReady(root, beforeThumbs, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(300);
      const nowThumbs = countAttachmentThumbnails(root);
      const hasSpinner = queryAll('[role="progressbar"], mat-spinner, mat-progress-spinner', root).some(isVisible);
      if (nowThumbs > beforeThumbs && !hasSpinner) {
        await sleep(300);
        return true;
      }
    }
    return countAttachmentThumbnails(root) > beforeThumbs;
  }

  // ============================================================================
  // Prompt Writer (ProseMirror + Textarea)
  // ============================================================================
  async function writePromptText(inputEl, prompt) {
    inputEl.focus?.();
    await sleep(80);

    if (inputEl.tagName === 'TEXTAREA' || inputEl.tagName === 'INPUT') {
      const proto = inputEl.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(inputEl, prompt);
      else inputEl.value = prompt;
      inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }

    // ProseMirror / contenteditable
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('delete', false);
      await sleep(40);
      const ok = document.execCommand('insertText', false, prompt);
      if (!ok || !normText(inputEl.innerText).includes(prompt.slice(0, 12))) {
        const dt = new DataTransfer();
        dt.setData('text/plain', prompt);
        inputEl.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
      }
    } catch {
      inputEl.textContent = prompt;
      inputEl.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: prompt }));
    }
  }

  // ============================================================================
  // Video Discovery, Error Detection & Completion State Machine
  // ============================================================================
  function findAllVideos() {
    return queryAll('video').filter((v) => {
      const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
      return Boolean(src);
    });
  }

  /**
   * Flow's project grid lazy-mounts <video> only on hover/click, rendering static <img> cards at rest.
   * Return visible gallery media cards above the composer sorted top-to-bottom, left-to-right (newest first).
   */
  function findGalleryCards() {
    const composer = findComposerRoot();
    const composerTop = composer ? composer.getBoundingClientRect().top : window.innerHeight - 100;
    const imgs = queryAll('img').filter((img) => {
      if (!isVisible(img)) return false;
      if (composer && composer.contains(img)) return false;
      if (img.closest('.cdk-overlay-pane, [role="dialog"], [data-radix-popper-content-wrapper]')) return false;
      const r = img.getBoundingClientRect();
      return r.width >= 140 && r.height >= 80 && r.top < composerTop - 20 && r.left >= 40;
    });

    const cards = [];
    const seen = new Set();
    for (const img of imgs) {
      let card = img.parentElement;
      for (let d = 0; d < 4 && card && card !== document.body; d += 1) {
        const cr = card.getBoundingClientRect();
        if (cr.width >= 150 && cr.width <= window.innerWidth * 0.7 && cr.height >= 90 && cr.height <= window.innerHeight * 0.7) {
          if (card.querySelector('video') || card.matches('a, button, [role="button"], article, [class*="card"], [class*="tile"], [class*="item"]')) {
            break;
          }
        }
        card = card.parentElement;
      }
      const el = card || img;
      if (seen.has(el)) continue;
      seen.add(el);
      const rect = img.getBoundingClientRect();
      cards.push({
        el,
        img,
        imgSrc: img.currentSrc || img.src || '',
        top: Math.round(rect.top),
        left: Math.round(rect.left),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      });
    }

    return cards.sort((a, b) => (Math.abs(a.top - b.top) > 30 ? a.top - b.top : a.left - b.left));
  }

  async function revealVideoFromCard(card, baselineKeys) {
    if (!card?.el) return null;
    const target = card.el;
    const rect = target.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    const pickFreshVideo = () => {
      const vids = findAllVideos();
      for (const v of vids) {
        const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
        const key = normalizeVideoKey(src);
        if (key && (!baselineKeys || !baselineKeys.has(key))) return v;
      }
      return vids[0] || null;
    };

    // 1) Try hover events to trigger Flow's lazy <video> preview mount
    for (const node of [card.img, target]) {
      if (!node) continue;
      for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove']) {
        try {
          node.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        } catch {}
      }
    }
    const hoverDeadline = Date.now() + 2500;
    while (Date.now() < hoverDeadline) {
      await sleep(250);
      const v = pickFreshVideo();
      if (v) return extractBlobVideoPayload(v);
    }

    // 2) Click card to open detail/player view (always mounts <video>), extract, then press Escape to return
    try {
      (card.img || target).click();
    } catch {}
    const clickDeadline = Date.now() + 5000;
    let payload = null;
    while (Date.now() < clickDeadline) {
      await sleep(300);
      const v = pickFreshVideo();
      if (v) {
        payload = await extractBlobVideoPayload(v);
        break;
      }
    }
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true }));
    await sleep(300);
    return payload;
  }

  function findVisibleErrorText() {
    const nodes = queryAll(
      '[role="alert"], .mat-mdc-snack-bar-label, .cdk-overlay-pane [class*="toast"], [class*="error"], [class*="snackbar"]',
    ).filter(isVisible);
    for (const n of nodes) {
      const t = getCleanText(n);
      if (
        /点数不足|余额不足|insufficient\s*credits?|out\s*of\s*credits?|权限遭拒|PERMISSION_DENIED|violates|policy|safety|unable\s*to\s*generate|无法生成|failed\s*to\s*generate|quota|rate\s*limit/i.test(
          t,
        )
      ) {
        return t;
      }
    }
    return '';
  }

  function hasActiveGenerationIndicators() {
    const progressNodes = queryAll('[role="progressbar"], mat-progress-spinner, mat-progress-bar').filter(isVisible);
    if (progressNodes.length > 0) return true;
    const textMatches = queryAll('div, span, p').filter((el) => {
      if (!isVisible(el) || el.children.length > 2) return false;
      const t = getCleanText(el);
      return /^(\d{1,2})%$/.test(t) || /^(正在生成|排队中|生成中|创建中|generating|queued|creating|processing)\b/i.test(t);
    });
    return textMatches.length > 0;
  }

  function isVideoCardStillGenerating(videoEl) {
    let cur = videoEl.parentElement;
    for (let depth = 0; depth < 6 && cur && cur !== document.body; depth += 1) {
      if (queryAll('[role="progressbar"], mat-progress-spinner, mat-progress-bar', cur).some(isVisible)) {
        return true;
      }
      const txt = getCleanText(cur);
      if (/\b\d{1,2}%\b/.test(txt) || /(正在生成|排队中|生成中|generating|queued)/i.test(txt)) {
        return true;
      }
      cur = cur.parentElement;
    }
    return false;
  }

  async function extractBlobVideoPayload(videoEl) {
    const src = videoEl.currentSrc || videoEl.src || videoEl.querySelector('source')?.src || '';
    if (!src) return null;
    const meta = {
      videoUrl: src,
      width: videoEl.videoWidth || null,
      height: videoEl.videoHeight || null,
      durationSec: Number.isFinite(videoEl.duration) ? Number(videoEl.duration.toFixed(3)) : null,
      userAgent: navigator.userAgent,
    };
    if (src.startsWith('blob:')) {
      const resp = await fetch(src);
      if (!resp.ok) throw new Error(`Failed to fetch blob video (${resp.status})`);
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
      }
      return {
        ...meta,
        videoBase64: btoa(binary),
        mimeType: resp.headers.get('content-type') || 'video/mp4',
        source: 'content_blob_fetch',
      };
    }
    // For https:// URLs, hand off to background.js Service Worker (bypasses CORS via host_permissions).
    return meta;
  }

  // ============================================================================
  // DOM Probe
  // ============================================================================
  function probeDom() {
    const inputEl = findPromptInput();
    const root = findComposerRoot(inputEl);
    const pill = findSettingsPill(root);
    const submitBtn = findSubmitButton(root);
    const addBtn = findAddButton(root);
    const agentToggle = findAgentToggle(root);
    const popover = findSettingsPopover();
    const videos = findAllVideos();

    return {
      url: location.href,
      title: document.title,
      hasPromptInput: Boolean(inputEl),
      promptInputTag: inputEl ? `${inputEl.tagName.toLowerCase()}${inputEl.classList.contains('ProseMirror') ? '.ProseMirror' : ''}` : null,
      hasComposerRoot: Boolean(root),
      settingsPillText: pill ? getCleanText(pill) : null,
      hasAddButton: Boolean(addBtn),
      agentToggleFound: Boolean(agentToggle),
      agentToggleOn: agentToggle ? isToggleOn(agentToggle) : null,
      agentToggleAria: agentToggle ? agentToggle.getAttribute('aria-label') : null,
      submitButtonFound: Boolean(submitBtn),
      submitButtonDisabled: submitBtn ? Boolean(submitBtn.disabled || submitBtn.getAttribute('aria-disabled') === 'true') : null,
      popoverOpen: Boolean(popover),
      quotedCredits: popover ? parseQuotedCredits(popover) : null,
      attachmentThumbs: countAttachmentThumbnails(root),
      existingVideosCount: videos.length,
      galleryCardsCount: findGalleryCards().length,
      tapVideoUrlsCount: tapSeenVideoUrls.length,
      existingVideoHosts: [
        ...new Set(
          videos.map((v) => {
            const s = v.currentSrc || v.src || v.querySelector('source')?.src || '';
            try {
              return new URL(s).hostname;
            } catch {
              return s.slice(0, 32);
            }
          }),
        ),
      ],
      activeGenerationIndicators: hasActiveGenerationIndicators(),
    };
  }

  // ============================================================================
  // Main Generation Job Execution (Single-Submit Credit-Safe State Machine)
  // ============================================================================
  async function runGenerationJob(job, payload) {
    const appliedSettings = {};
    const warnings = [];
    let submitLocked = false;

    try {
      const inputEl = findPromptInput();
      if (!inputEl) {
        throw new Error('Google AI Flow prompt input not found. Please open a Flow project page first.');
      }
      const root = findComposerRoot(inputEl);

      // Step 1: Ensure Flow Agent mode is OFF so direct Video/720p/4s settings pill is active.
      if (payload.ensureAgentOff !== false) {
        job.debug = { stage: 'ensure_agent_off' };
        appliedSettings.agentOff = await ensureAgentOff(root);
      }

      // Step 2: Open settings popover and configure in strict cascade-safe order.
      job.debug = { stage: 'apply_settings' };
      const popover = await openSettingsPopover(root);

      appliedSettings.mediaType = await clickPopoverOption(popover, /^(视频|Videos?)$/i, 'Video');
      if (!appliedSettings.mediaType.ok) warnings.push(appliedSettings.mediaType.reason);

      const subMode = payload.subMode === 'ingredients' ? 'ingredients' : 'frames';
      const subModeRe =
        subMode === 'ingredients'
          ? /^(素材|Ingredients?|Elements?|Assets?)$/i
          : /^(帧|Frames?)$/i;
      appliedSettings.subMode = await clickPopoverOption(popover, subModeRe, subMode);
      if (!appliedSettings.subMode.ok) warnings.push(appliedSettings.subMode.reason);

      if (payload.model) {
        appliedSettings.model = await selectModelInPopover(popover, payload.model);
        if (!appliedSettings.model.ok) warnings.push(appliedSettings.model.reason);
      }

      if (payload.aspectRatio) {
        const arRe = payload.aspectRatio === '9:16' ? /^9:16$/ : /^16:9$/;
        appliedSettings.aspectRatio = await clickPopoverOption(popover, arRe, payload.aspectRatio);
        if (!appliedSettings.aspectRatio.ok) warnings.push(appliedSettings.aspectRatio.reason);
      }

      if (payload.resolution) {
        const resRe = new RegExp(`^${payload.resolution}\\b`, 'i');
        appliedSettings.resolution = await clickPopoverOption(popover, resRe, payload.resolution);
        if (!appliedSettings.resolution.ok) warnings.push(appliedSettings.resolution.reason);
      }

      if (payload.duration !== undefined) {
        appliedSettings.duration = await setDurationSlider(popover, payload.duration);
        if (!appliedSettings.duration.ok) warnings.push(appliedSettings.duration.reason);
      }

      const targetCount = Math.min(Math.max(Number(payload.count || 1), 1), 4);
      appliedSettings.count = await clickPopoverOption(popover, new RegExp(`^x${targetCount}$`, 'i'), `x${targetCount}`);
      if (!appliedSettings.count.ok) warnings.push(appliedSettings.count.reason);

      await sleep(180);
      const quotedCredits = parseQuotedCredits(popover);
      const maxCredits = Number(payload.maxCredits || 30);
      if (quotedCredits !== null && quotedCredits > maxCredits) {
        await closeSettingsPopover(root);
        throw new Error(`CREDITS_OVER_BUDGET: quoted ${quotedCredits} credits exceeds maxCredits=${maxCredits}.`);
      }

      await closeSettingsPopover(root);
      const pillSummary = getCleanText(findSettingsPill(root));
      if (payload.duration !== undefined && pillSummary) {
        const wantDurRe = new RegExp(`\\b${Number(payload.duration)}\\s*(?:秒|s\\b)`, 'i');
        if (!wantDurRe.test(pillSummary)) {
          warnings.push(`Settings pill duration mismatch: expected ${payload.duration}s, pill shows "${pillSummary}"`);
        }
      }

      // Step 3: Upload reference images (if provided)
      const refImages = Array.isArray(payload.referenceImages) ? payload.referenceImages : [];
      if (refImages.length > 0) {
        job.debug = { stage: 'upload_images', count: refImages.length };
        if (payload.clearExistingAttachments !== false) {
          appliedSettings.clearedAttachments = await clearExistingAttachments(root);
        }
        appliedSettings.uploads = [];
        for (let i = 0; i < refImages.length; i += 1) {
          const upRes = await uploadSingleImage(root, inputEl, refImages[i], subMode, i);
          appliedSettings.uploads.push({ name: refImages[i].name, role: refImages[i].role, ...upRes });
          if (!upRes.ok || !upRes.thumbnailReady) {
            if (!payload.dryRun) {
              throw new Error(
                `UPLOAD_NOT_ATTACHED: Reference image "${refImages[i].name}" did not attach to composer (${JSON.stringify(upRes)}). Aborted before submit to protect credits.`,
              );
            }
            warnings.push(`Upload did not confirm attachment for ${refImages[i].name} (${JSON.stringify(upRes)})`);
          }
        }
      }

      // Step 4: Write prompt into ProseMirror / textarea
      job.debug = { stage: 'fill_prompt' };
      const freshInput = findPromptInput() || inputEl;
      await writePromptText(freshInput, payload.prompt);
      await sleep(250);

      if (payload.dryRun) {
        job.status = 'done';
        job.result = {
          activeModel: appliedSettings.model?.value || payload.model || 'Omni 1.2 Flash',
          quotedCredits,
          pillSummary,
          appliedSettings,
          warnings,
        };
        return;
      }

      // Step 5: Baseline snapshot before single-shot submit (Point of No Return)
      const baselineKeys = new Set(
        findAllVideos().map((v) => normalizeVideoKey(v.currentSrc || v.src || v.querySelector('source')?.src || '')),
      );
      for (const t of tapSeenVideoUrls) baselineKeys.add(t.key);
      const baselineCardImgSrcs = new Set(findGalleryCards().map((c) => c.imgSrc).filter(Boolean));
      const baselineCardCount = findGalleryCards().length;
      const baselineVideoCount = findAllVideos().length;

      job.debug = { stage: 'click_submit' };
      let submitBtn = null;
      const readyDeadline = Date.now() + 12000;
      while (Date.now() < readyDeadline) {
        submitBtn = findSubmitButton(root);
        if (submitBtn && !submitBtn.disabled && submitBtn.getAttribute('aria-disabled') !== 'true') {
          break;
        }
        await sleep(250);
      }
      if (!submitBtn || submitBtn.disabled || submitBtn.getAttribute('aria-disabled') === 'true') {
        throw new Error('Flow submit button (→) remained disabled after filling prompt/attachments.');
      }

      // Lock BEFORE clicking — never auto-retry submit to prevent double credit burn!
      submitLocked = true;
      submitBtn.click();
      const submitTs = Date.now();

      // Step 6: Wait for confirmation & completion (background-tab & lazy-card safe)
      const timeoutMs = Number(payload.timeoutMs || 360000);
      const deadline = Date.now() + timeoutMs;
      let sawGenerating = false;
      let stableIdleSince = 0;
      const extractedList = [];

      job.debug = { stage: 'waiting_for_video', baselineVideoCount, baselineCardCount };
      while (Date.now() < deadline) {
        await sleep(1000);

        const errText = findVisibleErrorText();
        if (errText) {
          throw new Error(`Google AI Flow error: ${errText.slice(0, 240)}`);
        }

        const generating = hasActiveGenerationIndicators();
        const promptNow = normText(freshInput.value ?? freshInput.innerText ?? '');
        const currentVideos = findAllVideos();
        const newVideos = currentVideos.filter((v) => {
          const src = v.currentSrc || v.src || v.querySelector('source')?.src || '';
          const key = normalizeVideoKey(src);
          return key && !baselineKeys.has(key);
        });
        const newTapUrls = tapSeenVideoUrls.filter((t) => t.ts >= submitTs && !baselineKeys.has(t.key));
        const currentCards = findGalleryCards();
        const newCards = currentCards.filter((c) => c.imgSrc && !baselineCardImgSrcs.has(c.imgSrc));

        if (generating || newVideos.length > 0 || newTapUrls.length > 0 || newCards.length > 0 || promptNow.length === 0) {
          sawGenerating = true;
        }

        const elapsed = Date.now() - submitTs;
        job.debug = {
          stage: 'waiting_for_video',
          submitLocked,
          sawGenerating,
          generating,
          newVideoCount: newVideos.length,
          newTapUrlCount: newTapUrls.length,
          newCardCount: newCards.length,
          galleryCardsCount: currentCards.length,
          elapsedMs: elapsed,
        };

        if (!sawGenerating && elapsed >= 20000) {
          throw new Error('SUBMIT_NO_EFFECT: Flow did not enter generating state within 20s after clicking submit.');
        }

        // Channel A: Direct mounted <video> elements
        const completedNew = newVideos.filter((v) => !isVideoCardStillGenerating(v));
        if (completedNew.length >= targetCount) {
          await sleep(1000);
          for (const v of completedNew.slice(-targetCount)) {
            const ex = await extractBlobVideoPayload(v);
            if (ex) extractedList.push(ex);
          }
          break;
        }

        // Channel B: MAIN-world network fetch Tap captured direct MP4 URLs (works even when <video> is lazy-unmounted!)
        if (!generating && newTapUrls.length >= targetCount && elapsed >= 15000) {
          const uniq = [];
          const seen = new Set();
          for (let i = newTapUrls.length - 1; i >= 0 && uniq.length < targetCount; i -= 1) {
            if (!seen.has(newTapUrls[i].key)) {
              seen.add(newTapUrls[i].key);
              uniq.push({ videoUrl: newTapUrls[i].url, userAgent: navigator.userAgent, source: 'main_tap_url' });
            }
          }
          if (uniq.length >= targetCount) {
            extractedList.push(...uniq);
            break;
          }
        }

        // Channel C: Flow finished generating & rendered new lazy <img> gallery card(s) -> hover/click ONLY brand-new cards!
        // Never fall back to pre-existing baseline cards (prevents downloading a previous video when baselineKeys was empty).
        if (sawGenerating && !generating && newCards.length >= targetCount && elapsed >= 15000) {
          if (!stableIdleSince) stableIdleSince = Date.now();
          if (Date.now() - stableIdleSince >= 2500) {
            job.debug = { ...job.debug, stage: 'revealing_lazy_video_card' };
            const seenCardEls = new Set();
            const candidates = newCards.filter((c) => {
              if (!c?.el || seenCardEls.has(c.el)) return false;
              seenCardEls.add(c.el);
              return true;
            });
            for (const c of candidates) {
              if (extractedList.length >= targetCount) break;
              const ex = await revealVideoFromCard(c, baselineKeys);
              if (ex && ex.videoUrl && !baselineKeys.has(normalizeVideoKey(ex.videoUrl))) {
                baselineKeys.add(normalizeVideoKey(ex.videoUrl));
                extractedList.push(ex);
              }
            }
            if (extractedList.length >= targetCount) break;
            stableIdleSince = 0;
          }
        } else {
          stableIdleSince = 0;
        }
      }

      if (extractedList.length === 0) {
        throw new Error(`Timed out waiting for ${targetCount} new Flow video(s) (debug=${JSON.stringify(job.debug)}).`);
      }

      job.status = 'done';
      job.result = {
        ...extractedList[0],
        videos: extractedList,
        activeModel: appliedSettings.model?.value || payload.model || 'Omni 1.2 Flash',
        quotedCredits,
        pillSummary,
        appliedSettings,
        warnings,
      };
    } catch (err) {
      job.status = 'error';
      job.error = err?.message || String(err);
    } finally {
      if (activeJobId === job.id) activeJobId = null;
    }
  }

  // ============================================================================
  // In-Page Control Island
  // ============================================================================
  function shouldShowIsland() {
    return /^https:\/\/(?:labs\.google\/fx(?:\/[a-z]{2,3}(?:-[a-z0-9]{2,4})?)?\/tools\/flow|flow\.google\.com)/i.test(
      location.href,
    );
  }

  function mountIsland() {
    const existing = document.getElementById('agy-flow-video-island');
    if (!shouldShowIsland()) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;

    const root = document.createElement('div');
    root.id = 'agy-flow-video-island';
    root.innerHTML = `
      <span class="agy-dot" data-state="offline"></span>
      <span class="agy-label">Flow 视频外脑</span>
      <span class="agy-badge">Omni 1.2</span>
      <span class="agy-status">连接中...</span>
      <button type="button" class="agy-btn" data-action="pin">锁定此页</button>
      <button type="button" class="agy-btn" data-action="pause">暂停</button>
    `;

    root.querySelector('[data-action="pause"]').addEventListener('click', () => {
      chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE' }, (state) => {
        void chrome.runtime.lastError;
        if (state) updateIsland(state);
      });
    });

    root.querySelector('[data-action="pin"]').addEventListener('click', (e) => {
      const btn = e.currentTarget;
      chrome.runtime.sendMessage({ type: 'PIN_THIS_TAB' }, (res) => {
        void chrome.runtime.lastError;
        if (res?.ok) {
          btn.textContent = '已锁定';
          setTimeout(() => {
            btn.textContent = '锁定此页';
          }, 2000);
        }
      });
    });

    document.documentElement.appendChild(root);
    chrome.runtime.sendMessage({ type: 'GET_ISLAND_STATE' }, (state) => {
      void chrome.runtime.lastError;
      if (state) updateIsland(state);
    });
  }

  function updateIsland(state) {
    const root = document.getElementById('agy-flow-video-island');
    if (!root) return;
    const dot = root.querySelector('.agy-dot');
    const badge = root.querySelector('.agy-badge');
    const status = root.querySelector('.agy-status');
    const pauseBtn = root.querySelector('[data-action="pause"]');

    if (state.modelLabel && badge) badge.textContent = state.modelLabel;
    if (state.paused) {
      dot.dataset.state = 'paused';
      status.textContent = '已暂停';
      pauseBtn.textContent = '继续';
    } else if (!state.connected) {
      dot.dataset.state = 'offline';
      status.textContent = '未连接 (19227)';
      pauseBtn.textContent = '暂停';
    } else if (state.busy) {
      dot.dataset.state = 'busy';
      status.textContent = '生成视频中...';
      pauseBtn.textContent = '暂停';
    } else {
      dot.dataset.state = 'online';
      status.textContent = '就绪';
      pauseBtn.textContent = '暂停';
    }
  }

  // ============================================================================
  // Message Handler
  // ============================================================================
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'GRAB_LATEST_VIDEO') {
      (async () => {
        try {
          const cards = findGalleryCards();
          if (cards.length === 0) {
            const vids = findAllVideos();
            if (vids.length > 0) {
              const ex = await extractBlobVideoPayload(vids[0]);
              sendResponse({ ok: Boolean(ex), result: ex });
              return;
            }
            sendResponse({ ok: false, error: 'No gallery cards or videos found on Flow page.' });
            return;
          }
          for (const card of cards.slice(0, 6)) {
            const ex = await revealVideoFromCard(card, null);
            if (ex && (ex.videoUrl || ex.videoBase64)) {
              sendResponse({ ok: true, result: ex });
              return;
            }
          }
          sendResponse({ ok: false, error: 'No <video> found in top gallery cards (only static image cards?).' });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || String(err) });
        }
      })();
      return true;
    }

    if (msg.type === 'FETCH_VIDEO_IN_PAGE' && msg.url) {
      (async () => {
        try {
          const resp = await fetch(msg.url, { credentials: 'include' });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const buf = await resp.arrayBuffer();
          const bytes = new Uint8Array(buf);
          let binary = '';
          const chunkSize = 0x8000;
          for (let i = 0; i < bytes.length; i += chunkSize) {
            binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
          }
          sendResponse({
            ok: true,
            videoBase64: btoa(binary),
            mimeType: resp.headers.get('content-type') || 'video/mp4',
          });
        } catch (err) {
          sendResponse({ ok: false, error: err?.message || String(err) });
        }
      })();
      return true;
    }

    if (msg.type === 'PING') {
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'ISLAND_STATE') {
      mountIsland();
      updateIsland(msg);
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'STATUS') {
      const pill = findSettingsPill();
      const resp = {
        url: location.href,
        title: document.title,
        inputReady: Boolean(findPromptInput()),
        settingsPillText: pill ? getCleanText(pill) : null,
        currentModel: 'Omni 1.2 Flash',
      };
      if (msg.probeDom) resp.domProbe = probeDom();
      sendResponse(resp);
      return false;
    }

    if (msg.type === 'GEN_START') {
      if (activeJobId && jobs.get(activeJobId)?.status === 'running') {
        sendResponse({ accepted: false, error: `ERR_DUPLICATE_JOB: job ${activeJobId} is already running.` });
        return false;
      }
      const job = { id: msg.jobId, status: 'running', debug: { stage: 'starting' } };
      jobs.set(msg.jobId, job);
      activeJobId = msg.jobId;
      void runGenerationJob(job, msg.payload || {});
      sendResponse({ accepted: true });
      return false;
    }

    if (msg.type === 'GEN_POLL') {
      const job = jobs.get(msg.jobId);
      if (!job) {
        sendResponse({ status: 'error', error: `Unknown jobId: ${msg.jobId}` });
        return false;
      }
      sendResponse({
        status: job.status,
        debug: job.debug,
        result: job.result,
        error: job.error,
      });
      if (job.status === 'done' || job.status === 'error') {
        jobs.delete(msg.jobId);
      }
      return false;
    }

    return false;
  });

  mountIsland();
  setInterval(mountIsland, 3000);
})();
