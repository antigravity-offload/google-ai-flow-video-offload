const DEFAULT_PORT = 19227;
const DEFAULT_FLOW_URL = 'https://labs.google/fx/tools/flow';
const ALARM_NAME = 'google-ai-flow-video-bridge-keepalive';

const FLOW_URL_RE =
  /^https:\/\/(?:labs\.google\/fx(?:\/[a-z]{2,3}(?:-[a-z0-9]{2,4})?)?\/tools\/flow|flow\.google\.com)(?:\/|$|\?|#)/i;
const FLOW_PROJECT_RE =
  /^https:\/\/(?:labs\.google\/fx(?:\/[a-z]{2,3}(?:-[a-z0-9]{2,4})?)?\/tools\/flow\/project\/[^/?#]+|flow\.google\.com\/project\/[^/?#]+)/i;

let ws = null;
let connectingPromise = null;
let connected = false;
let bridgeTabId = null;
let paused = false;
let busy = false;
let currentModelLabel = 'Omni 1.2 Flash';

async function loadState() {
  const data = await chrome.storage.local.get(['paused', 'bridgePort', 'dedicatedTabId']);
  paused = Boolean(data.paused);
  if (bridgeTabId == null && typeof data.dedicatedTabId === 'number') {
    bridgeTabId = data.dedicatedTabId;
  }
  return {
    port: Number(data.bridgePort || DEFAULT_PORT),
    paused,
  };
}

async function setDedicatedTabId(tabId) {
  bridgeTabId = tabId ?? null;
  if (bridgeTabId != null) {
    await chrome.storage.local.set({ dedicatedTabId: bridgeTabId }).catch(() => {});
  } else {
    await chrome.storage.local.remove('dedicatedTabId').catch(() => {});
  }
}

function isFlowUrl(url) {
  return Boolean(url && FLOW_URL_RE.test(url));
}

function isFlowProjectUrl(url) {
  return Boolean(url && FLOW_PROJECT_RE.test(url));
}

function getIslandState() {
  return {
    type: 'ISLAND_STATE',
    connected,
    paused,
    busy,
    modelLabel: currentModelLabel,
  };
}

async function broadcastIslandState() {
  const tabs = await chrome.tabs
    .query({ url: ['https://labs.google/fx/*', 'https://flow.google.com/*'] })
    .catch(() => []);
  const state = getIslandState();
  for (const tab of tabs) {
    if (tab.id != null) {
      chrome.tabs.sendMessage(tab.id, state).catch(() => {});
    }
  }
}

function sendOnSocket(sock, obj) {
  if (sock && sock.readyState === WebSocket.OPEN) {
    sock.send(JSON.stringify(obj));
  }
}

function sendWs(obj) {
  sendOnSocket(ws, obj);
}

function connectHub() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    return Promise.resolve(true);
  }
  if (connectingPromise) {
    return connectingPromise;
  }

  connectingPromise = (async () => {
    const { port } = await loadState();
    if (ws && ws.readyState === WebSocket.OPEN) return true;

    let sock;
    try {
      sock = new WebSocket(`ws://127.0.0.1:${port}/ext`);
    } catch {
      connected = false;
      await broadcastIslandState();
      return false;
    }

    ws = sock;

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };

      const timeout = setTimeout(() => finish(false), 3000);

      sock.addEventListener('open', async () => {
        clearTimeout(timeout);
        if (ws !== sock) {
          sock.close(1000);
          finish(false);
          return;
        }
        connected = true;
        sendOnSocket(sock, {
          type: 'hello',
          version: chrome.runtime.getManifest().version,
          paused,
          currentModel: currentModelLabel,
        });
        await broadcastIslandState();
        finish(true);
      });

      sock.addEventListener('message', async (evt) => {
        if (ws !== sock) return;
        let msg;
        try {
          msg = JSON.parse(String(evt.data));
        } catch {
          return;
        }

        if (msg.type === 'ping') {
          sendOnSocket(sock, { type: 'pong', ts: Date.now() });
          return;
        }

        if (msg.type === 'request' && msg.id) {
          try {
            const result = await handleHubRequest(msg.action, msg.payload || {});
            sendOnSocket(sock, { type: 'response', id: msg.id, ok: true, result });
          } catch (err) {
            sendOnSocket(sock, {
              type: 'response',
              id: msg.id,
              ok: false,
              error: err?.message || String(err),
            });
          }
        }
      });

      sock.addEventListener('close', async () => {
        clearTimeout(timeout);
        if (ws === sock) {
          connected = false;
          busy = false;
          ws = null;
          await broadcastIslandState();
        }
        finish(false);
      });

      sock.addEventListener('error', () => {
        // Close listener handles reset.
      });
    });
  })().finally(() => {
    connectingPromise = null;
  });

  return connectingPromise;
}

function waitForTabReady(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poller);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);

    function onUpdated(id, info) {
      if (id === tabId && info.status === 'complete') {
        finish();
      }
    }

    chrome.tabs.onUpdated.addListener(onUpdated);

    const poller = setInterval(async () => {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (tab?.status === 'complete') {
        const pong = await chrome.tabs.sendMessage(tabId, { type: 'PING' }).catch(() => null);
        if (pong?.ok) finish();
      }
    }, 500);
  });
}

function sendTabMessageOnce(tabId, message, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`sendMessage(${message?.type || 'unknown'}) timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    chrome.tabs
      .sendMessage(tabId, message)
      .then((res) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      })
      .catch((err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
  });
}

async function sendTabMessageWithRetry(tabId, message, retries = 10) {
  let lastErr;
  let injected = false;
  for (let i = 0; i < retries; i += 1) {
    try {
      return await sendTabMessageOnce(tabId, message, 6000);
    } catch (err) {
      lastErr = err;
      const errMsg = err?.message || String(err);
      if (!injected && /Receiving end does not exist/i.test(errMsg) && i >= 1) {
        injected = true;
        try {
          await chrome.scripting.insertCSS({ target: { tabId }, files: ['island.css'] });
          await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
        } catch {
          await chrome.tabs.reload(tabId).catch(() => {});
          await waitForTabReady(tabId, 20000);
        }
        continue;
      }
      await new Promise((r) => setTimeout(r, 450));
    }
  }
  throw lastErr || new Error('Failed to communicate with Google AI Flow tab content script.');
}

async function getOrCreateFlowTab({ createIfMissing = true, projectUrl = null } = {}) {
  await loadState();

  if (bridgeTabId != null) {
    const existing = await chrome.tabs.get(bridgeTabId).catch(() => null);
    if (existing && isFlowUrl(existing.url || '')) {
      return existing;
    }
    await setDedicatedTabId(null);
  }

  const tabs = await chrome.tabs
    .query({ url: ['https://labs.google/fx/*', 'https://flow.google.com/*'] })
    .catch(() => []);

  // Prefer an already-open project tab over the lobby page.
  const projectTab = tabs.find((t) => isFlowProjectUrl(t.url || ''));
  if (projectTab) {
    await setDedicatedTabId(projectTab.id);
    return projectTab;
  }

  const flowTab = tabs.find((t) => isFlowUrl(t.url || ''));
  if (flowTab) {
    await setDedicatedTabId(flowTab.id);
    return flowTab;
  }

  if (!createIfMissing) return null;

  const urlToOpen = projectUrl && isFlowUrl(projectUrl) ? projectUrl : DEFAULT_FLOW_URL;
  const normalWindows = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
  const targetWindow =
    normalWindows.find((w) => w.focused) ||
    normalWindows.find((w) => w.state !== 'minimized') ||
    normalWindows[0];

  let created = null;
  if (targetWindow?.id != null) {
    created = await chrome.tabs.create({
      windowId: targetWindow.id,
      url: urlToOpen,
      active: false,
    });
  } else {
    const win = await chrome.windows.create({
      url: urlToOpen,
      state: 'minimized',
    });
    created = win?.tabs?.[0] || null;
  }

  if (!created?.id) {
    throw new Error('Failed to create background Google AI Flow tab.');
  }
  await setDedicatedTabId(created.id);
  await waitForTabReady(created.id, 20000);
  return created;
}

/**
 * Temporarily intercept HTMLInputElement.prototype.click in the page's MAIN world
 * so clicking Flow's "+ / Upload" triggers our DataTransfer file injection with zero OS picker popup.
 */
async function armMainWorldFileHijack(tabId, filesMeta) {
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [filesMeta],
    func: (files) => {
      if (typeof window.__AG_FLOW_HIJACK_RESTORE__ === 'function') {
        try {
          window.__AG_FLOW_HIJACK_RESTORE__();
        } catch {}
      }
      const makeFiles = () =>
        files.map(({ name, mimeType, base64 }) => {
          const bin = atob(base64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
          return new File([bytes], name || 'reference.png', {
            type: mimeType || 'image/png',
            lastModified: Date.now(),
          });
        });

      const origClick = HTMLInputElement.prototype.click;
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        HTMLInputElement.prototype.click = origClick;
        window.__AG_FLOW_HIJACK_RESTORE__ = null;
      };
      window.__AG_FLOW_HIJACK_RESTORE__ = restore;
      const timer = setTimeout(restore, 8000);

      HTMLInputElement.prototype.click = function (...args) {
        if (this && this.type === 'file') {
          clearTimeout(timer);
          restore();
          const dt = new DataTransfer();
          for (const f of makeFiles()) dt.items.add(f);
          try {
            this.files = dt.files;
          } catch {}
          this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          window.dispatchEvent(
            new CustomEvent('__ag_flow_file_injected__', {
              detail: { count: dt.files.length, names: files.map((f) => f.name) },
            }),
          );
          return;
        }
        return origClick.apply(this, args);
      };
    },
  });
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function hasMp4Magic(bytes) {
  if (!bytes || bytes.length < 12) return false;
  // ISO BMFF box header: offset 4..7 is 'ftyp'
  return (
    bytes[4] === 0x66 && // f
    bytes[5] === 0x74 && // t
    bytes[6] === 0x79 && // y
    bytes[7] === 0x70    // p
  );
}

/**
 * Fetch generated MP4 directly from the Service Worker (bypasses page CORS via host_permissions).
 * Signed GCS URLs prefer credentials: 'omit' first; Labs/GoogleUserContent URLs prefer 'include'.
 */
async function fetchVideoInServiceWorker(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  const isSignedGcs = /X-Goog-Signature|GoogleAccessId|Signature=/i.test(url);
  const credOrder = isSignedGcs ? ['omit', 'include'] : ['include', 'omit'];

  let lastErr = null;
  for (const credentials of credOrder) {
    try {
      const resp = await fetch(url, { credentials, redirect: 'follow' });
      if (!resp.ok) {
        lastErr = new Error(`HTTP ${resp.status}`);
        continue;
      }
      const ct = String(resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html') || ct.includes('application/json')) {
        lastErr = new Error(`Unexpected content-type: ${ct}`);
        continue;
      }
      const buf = await resp.arrayBuffer();
      const bytes = new Uint8Array(buf);
      if (bytes.length < 4096) {
        lastErr = new Error(`Video payload too small (${bytes.length} bytes)`);
        continue;
      }
      if (!hasMp4Magic(bytes) && !ct.startsWith('video/')) {
        lastErr = new Error(`Payload missing MP4 ftyp header (ct=${ct}, bytes=${bytes.length})`);
        continue;
      }
      return {
        videoBase64: arrayBufferToBase64(buf),
        mimeType: ct.startsWith('video/') ? ct.split(';')[0] : 'video/mp4',
        bytes: bytes.length,
        source: `sw_fetch_${credentials}`,
      };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(`Service worker failed to download video from ${url}`);
}

async function handleHubRequest(action, payload) {
  await loadState();

  if (action === 'status') {
    const tab = await getOrCreateFlowTab({ createIfMissing: false });
    if (!tab) {
      return { flowTabOpen: false, paused };
    }
    const res = await sendTabMessageWithRetry(tab.id, {
      type: 'STATUS',
      probeDom: Boolean(payload.probeDom),
    });
    if (res?.currentModel) currentModelLabel = res.currentModel;
    return {
      ...res,
      flowTabOpen: true,
      dedicatedTabId: tab.id,
      isProjectPage: isFlowProjectUrl(tab.url || ''),
      paused,
    };
  }

  if (action === 'grab_latest') {
    const tab = await getOrCreateFlowTab({ createIfMissing: false });
    if (!tab) throw new Error('No Google AI Flow tab is open.');
    const res = await sendTabMessageOnce(tab.id, { type: 'GRAB_LATEST_VIDEO' }, 20000);
    if (!res?.ok || !res.result) {
      throw new Error(res?.error || 'Failed to grab latest video from Flow page.');
    }
    const item = res.result;
    if (!item.videoBase64 && item.videoUrl && /^https?:\/\//i.test(item.videoUrl)) {
      try {
        const dl = await fetchVideoInServiceWorker(item.videoUrl);
        if (dl) Object.assign(item, dl);
      } catch (dlErr) {
        item.downloadError = dlErr?.message || String(dlErr);
        const pageDl = await sendTabMessageOnce(
          tab.id,
          { type: 'FETCH_VIDEO_IN_PAGE', url: item.videoUrl },
          30000,
        ).catch(() => null);
        if (pageDl?.ok && pageDl.videoBase64) {
          Object.assign(item, {
            videoBase64: pageDl.videoBase64,
            mimeType: pageDl.mimeType || 'video/mp4',
            source: 'page_fetch_fallback',
          });
          delete item.downloadError;
        }
      }
    }
    return item;
  }

  if (action === 'generate_video') {
    if (paused) {
      throw new Error('Google AI Flow automation is currently paused via the in-page control island.');
    }

    busy = true;
    await broadcastIslandState();
    try {
      const tab = await getOrCreateFlowTab({
        createIfMissing: true,
        projectUrl: payload.projectUrl || null,
      });

      if (payload.projectUrl && isFlowUrl(payload.projectUrl) && tab.url !== payload.projectUrl) {
        await chrome.tabs.update(tab.id, { url: payload.projectUrl });
        await waitForTabReady(tab.id, 20000);
        await new Promise((r) => setTimeout(r, 1500));
      }

      const jobId = `flow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const startRes = await sendTabMessageWithRetry(tab.id, {
        type: 'GEN_START',
        jobId,
        payload,
      });
      if (!startRes?.accepted) {
        throw new Error(startRes?.error || 'Google AI Flow tab rejected GEN_START.');
      }

      const timeoutMs = Number(payload.timeoutMs || 360000);
      const deadline = Date.now() + timeoutMs + 25000;
      let lastDebug = null;

      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        const poll = await sendTabMessageWithRetry(tab.id, { type: 'GEN_POLL', jobId }, 3).catch((err) => ({
          status: 'error',
          error: err?.message || String(err),
        }));

        if (poll?.debug) lastDebug = poll.debug;
        if (poll?.status === 'done') {
          const result = poll.result || {};
          if (result.activeModel) currentModelLabel = result.activeModel;

          // If content script returned videoUrl(s) without base64 (CORS-protected CDN), download cleanly in SW.
          if (!payload.dryRun) {
            const videos = Array.isArray(result.videos) ? result.videos : [];
            if (videos.length > 0) {
              for (const v of videos) {
                if (!v.videoBase64 && v.videoUrl && /^https?:\/\//i.test(v.videoUrl)) {
                  try {
                    const dl = await fetchVideoInServiceWorker(v.videoUrl);
                    if (dl) Object.assign(v, dl);
                  } catch (dlErr) {
                    v.downloadError = dlErr?.message || String(dlErr);
                    // Fallback: try fetching inside the Flow page context (shares cookies & CORS if same/allowed origin)
                    const pageDl = await sendTabMessageOnce(
                      tab.id,
                      { type: 'FETCH_VIDEO_IN_PAGE', url: v.videoUrl },
                      30000,
                    ).catch(() => null);
                    if (pageDl?.ok && pageDl.videoBase64) {
                      Object.assign(v, {
                        videoBase64: pageDl.videoBase64,
                        mimeType: pageDl.mimeType || 'video/mp4',
                        source: 'page_fetch_fallback',
                      });
                      delete v.downloadError;
                    }
                  }
                }
              }
              if (!result.videoBase64 && videos[0]?.videoBase64) {
                result.videoBase64 = videos[0].videoBase64;
                result.mimeType = videos[0].mimeType || 'video/mp4';
              }
            } else if (!result.videoBase64 && result.videoUrl && /^https?:\/\//i.test(result.videoUrl)) {
              const dl = await fetchVideoInServiceWorker(result.videoUrl);
              if (dl) Object.assign(result, dl);
            }
          }
          return result;
        }
        if (poll?.status === 'error') {
          throw new Error(poll.error || 'Google AI Flow video generation failed.');
        }
      }

      throw new Error(`Timed out waiting for Google AI Flow video generation (${JSON.stringify(lastDebug || {})}).`);
    } finally {
      busy = false;
      await broadcastIslandState();
    }
  }

  throw new Error(`Unknown extension action: ${action}`);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'SW_SLEEP') {
    const ms = Math.min(Math.max(Number(msg.ms) || 100, 10), 10000);
    setTimeout(() => sendResponse({ ok: true }), ms);
    return true;
  }

  (async () => {
    if (msg.type === 'ARM_FILE_HIJACK') {
      const tabId = sender?.tab?.id ?? bridgeTabId;
      if (tabId == null) {
        sendResponse({ ok: false, error: 'No tabId for file hijack.' });
        return;
      }
      try {
        await armMainWorldFileHijack(tabId, msg.files || []);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err?.message || String(err) });
      }
      return;
    }

    if (msg.type === 'GET_ISLAND_STATE') {
      await loadState();
      if (!connected) {
        await connectHub();
      }
      sendResponse(getIslandState());
      return;
    }

    if (msg.type === 'TOGGLE_PAUSE') {
      paused = !paused;
      await chrome.storage.local.set({ paused });
      sendWs({ type: 'state_update', paused });
      await broadcastIslandState();
      sendResponse(getIslandState());
      return;
    }

    if (msg.type === 'PIN_THIS_TAB') {
      const tabId = sender?.tab?.id;
      if (tabId != null) {
        await setDedicatedTabId(tabId);
      }
      sendResponse({ ok: true, dedicatedTabId: bridgeTabId });
      return;
    }
  })();
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === bridgeTabId) {
    setDedicatedTabId(null);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectHub();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  connectHub();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    connectHub();
  }
});

chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
connectHub();
