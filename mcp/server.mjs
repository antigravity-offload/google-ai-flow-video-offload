import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getOrCreateBridgeToken } from './token-store.mjs';
import { acceptWebSocketUpgrade } from './ws-server.mjs';

const SERVER_NAME = process.env.FLOW_VIDEO_MCP_SERVER_NAME || 'google-ai-flow-video-offload-bridge';
const SERVER_VERSION = '1.0.0';
const BRIDGE_PORT = Number(process.env.FLOW_VIDEO_BRIDGE_PORT || 19227);
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_TOKEN = getOrCreateBridgeToken();
const MAX_HTTP_BODY_BYTES = 256 * 1024 * 1024;
const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

const EXT_TO_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const TOOLS = [
  {
    name: 'get_flow_video_status',
    description:
      'Check Chrome/Edge MV3 extension connectivity to Google AI Flow (labs.google/fx/*/tools/flow or flow.google.com), current settings pill, and active project page. Pass probeDom: true to inspect live controls.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      properties: {
        probeDom: {
          type: 'boolean',
          default: false,
          description: 'Include a DOM probe of composer, settings pill, agent toggle, popover controls, and existing video cards',
        },
      },
    },
  },
  {
    name: 'generate_video_flow',
    description:
      'Generate a video via your logged-in Google AI Flow tab (default: Video / Frames[帧] Start-Frame locked / 16:9 / Omni 1.2 Flash / 720p / 4s / x1) and save the lossless MP4 directly to disk.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      additionalProperties: false,
      required: ['prompt', 'outputPath'],
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Video generation prompt',
        },
        outputPath: {
          type: 'string',
          minLength: 1,
          description: 'Absolute file path to save the generated MP4 video (e.g. /abs/path/out.mp4)',
        },
        subMode: {
          type: 'string',
          enum: ['frames', 'ingredients'],
          default: 'frames',
          description: 'Video sub-mode: "frames" (帧 / Start-Frame locked, default for 100% character fidelity) or "ingredients" (素材)',
        },
        aspectRatio: {
          type: 'string',
          enum: ['16:9', '9:16'],
          default: '16:9',
          description: 'Aspect ratio (default: 16:9)',
        },
        model: {
          type: 'string',
          default: 'Omni 1.2 Flash',
          description: 'Model name in Flow settings dropdown (default: Omni 1.2 Flash)',
        },
        resolution: {
          type: 'string',
          enum: ['360p', '720p', '1080p'],
          default: '720p',
          description: 'Output resolution (default: 720p)',
        },
        duration: {
          type: 'integer',
          minimum: 3,
          maximum: 15,
          default: 4,
          description: 'Video duration in seconds (default: 4)',
        },
        count: {
          type: 'integer',
          minimum: 1,
          maximum: 4,
          default: 1,
          description: 'Number of outputs x1..x4 (default: 1 to protect credits)',
        },
        maxCredits: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          default: 30,
          description: 'Credit safety ceiling parsed from popover footer before submit (default: 30)',
        },
        ensureAgentOff: {
          type: 'boolean',
          default: true,
          description: 'Ensure the Flow Agent toggle (slashed double-star next to submit) stays OFF for direct generation',
        },
        clearExistingAttachments: {
          type: 'boolean',
          default: true,
          description: 'Clear existing attachment chips in the composer before uploading new reference images',
        },
        firstFrameImagePath: {
          type: 'string',
          description: 'Absolute path to start/first frame image (used in frames mode, or as first asset in ingredients mode)',
        },
        lastFrameImagePath: {
          type: 'string',
          description: 'Optional absolute path to end/last frame image (frames mode)',
        },
        referenceImagePaths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional absolute paths of reference/ingredient images to upload',
        },
        projectUrl: {
          type: 'string',
          description: 'Optional Google AI Flow project URL to navigate to before generating',
        },
        dryRun: {
          type: 'boolean',
          default: false,
          description: 'Apply settings, verify credits, upload images, and fill prompt WITHOUT clicking submit',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 30000,
          maximum: 600000,
          default: 360000,
          description: 'Maximum milliseconds to wait for video generation (default: 360000 / 6 min)',
        },
      },
    },
  },
];

// ============================================================================
// Leader / Follower Bridge Hub (127.0.0.1:19227)
// ============================================================================
let isLeader = false;
let extSocket = null;
let extMeta = { version: null, paused: false, tabUrl: null, currentModel: null };
let reqSeq = 0;
const pendingExtCalls = new Map();

function callExtension(action, payload = {}, timeoutMs = 390000) {
  if (!extSocket || extSocket.closed) {
    return Promise.reject(
      new Error(
        `Chrome/Edge MV3 extension is not connected to ws://${BRIDGE_HOST}:${BRIDGE_PORT}/ext. Load google-ai-flow-video-offload/extension/ in edge://extensions (or chrome://extensions) and open https://labs.google/fx/tools/flow (or https://flow.google.com).`,
      ),
    );
  }
  const id = `ext_${Date.now()}_${++reqSeq}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingExtCalls.delete(id);
      reject(new Error(`Browser extension timed out handling "${action}".`));
    }, timeoutMs);

    pendingExtCalls.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });

    extSocket.sendText(JSON.stringify({ type: 'request', id, action, payload }));
  });
}

function loadSingleImage(rawPath, role) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const absPath = path.resolve(rawPath.trim());
  if (!fs.existsSync(absPath)) {
    throw new Error(`Reference image not found (${role}): ${absPath}`);
  }
  const ext = path.extname(absPath).toLowerCase();
  const mimeType = EXT_TO_MIME[ext] || 'image/png';
  const data = fs.readFileSync(absPath);
  // Prepend a short unique tag so Flow's Asset Picker (which ellipsizes long names)
  // can unambiguously match this exact upload instead of an older file with a shared prefix.
  const uniqTag = `u${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 4)}`;
  const rawBase = path.basename(absPath, ext).replace(/[^a-zA-Z0-9_-]/g, '').slice(-14) || 'img';
  return {
    name: `${uniqTag}_${rawBase}${ext || '.png'}`,
    mimeType,
    role,
    base64: data.toString('base64'),
  };
}

function loadReferenceImages(args) {
  const results = [];
  const seen = new Set();
  const pushIfNew = (rawPath, role) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const absPath = path.resolve(rawPath.trim());
    const key = `${role}:${absPath.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    const img = loadSingleImage(absPath, role);
    if (img) results.push(img);
  };
  if (args.firstFrameImagePath) pushIfNew(args.firstFrameImagePath, 'first_frame');
  if (args.lastFrameImagePath) pushIfNew(args.lastFrameImagePath, 'last_frame');
  if (Array.isArray(args.referenceImagePaths)) {
    for (const p of args.referenceImagePaths) pushIfNew(p, 'reference');
  }
  return results;
}

function resolveVideoSavePath(baseOutputPath, index = 0, total = 1) {
  const abs = path.resolve(baseOutputPath.trim());
  const parsed = path.parse(abs);
  const ext = parsed.ext || '.mp4';
  if (total <= 1) {
    return path.join(parsed.dir, `${parsed.name}${ext}`);
  }
  const suffix = String(index + 1).padStart(2, '0');
  return path.join(parsed.dir, `${parsed.name}_${suffix}${ext}`);
}

async function saveSingleVideo(item, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });

  if (typeof item.videoBase64 === 'string' && item.videoBase64.length > 0) {
    const cleanB64 = item.videoBase64.replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(cleanB64, 'base64');
    if (buf.length === 0) throw new Error('Extension returned empty videoBase64 payload.');
    const tmpPath = `${targetPath}.part-${Date.now()}`;
    fs.writeFileSync(tmpPath, buf);
    fs.renameSync(tmpPath, targetPath);
    return {
      path: targetPath,
      mimeType: item.mimeType || 'video/mp4',
      bytes: buf.length,
      width: item.width || null,
      height: item.height || null,
      durationSec: item.durationSec || null,
      source: item.source || 'base64',
    };
  }

  const candidateUrl = item.downloadUrl || item.videoUrl || '';
  if (/^https?:\/\//i.test(candidateUrl)) {
    const resp = await fetch(candidateUrl, {
      method: 'GET',
      redirect: 'follow',
      headers: {
        Referer: 'https://labs.google/',
        'User-Agent': item.userAgent || DEFAULT_USER_AGENT,
      },
      signal: AbortSignal.timeout(120000),
    });
    if (!resp.ok) {
      throw new Error(`Failed to download video (HTTP ${resp.status} ${resp.statusText}).`);
    }
    const contentType = String(resp.headers.get('content-type') || '').toLowerCase();
    if (contentType.includes('text/html') || contentType.includes('application/json')) {
      throw new Error(`Unexpected content-type "${contentType}" instead of video stream.`);
    }
    if (!resp.body) throw new Error('Video download response had an empty body.');
    const tmpPath = `${targetPath}.part-${Date.now()}`;
    try {
      await pipeline(Readable.fromWeb(resp.body), fs.createWriteStream(tmpPath));
      const stat = fs.statSync(tmpPath);
      if (stat.size === 0) throw new Error('Downloaded video file is empty.');
      fs.renameSync(tmpPath, targetPath);
      return {
        path: targetPath,
        mimeType: contentType.startsWith('video/') ? contentType.split(';')[0] : 'video/mp4',
        bytes: stat.size,
        width: item.width || null,
        height: item.height || null,
        durationSec: item.durationSec || null,
        source: 'video_url',
      };
    } catch (err) {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      throw err;
    }
  }

  const extra = item.downloadError ? ` Download error: ${item.downloadError}` : '';
  throw new Error(`Flow finished without returning downloadable videoBase64 or videoUrl.${extra}`);
}

async function saveVideoResults(res, outputPath) {
  const list = Array.isArray(res.videos) && res.videos.length > 0 ? res.videos : [res];
  const savedList = [];
  for (let i = 0; i < list.length; i += 1) {
    const targetPath = resolveVideoSavePath(outputPath, i, list.length);
    savedList.push(await saveSingleVideo(list[i], targetPath));
  }
  return savedList.length === 1 ? { saved: savedList[0] } : { saved: savedList[0], savedAll: savedList };
}

async function executeLocally(toolName, args = {}) {
  const hasExt = Boolean(extSocket && !extSocket.closed);

  if (toolName === 'get_flow_video_status') {
    if (!hasExt) {
      return JSON.stringify(
        {
          extensionConnected: false,
          bridgePort: BRIDGE_PORT,
          hint: `Browser MV3 extension is not connected to ws://${BRIDGE_HOST}:${BRIDGE_PORT}/ext. Load google-ai-flow-video-offload/extension/ in edge://extensions and open https://labs.google/fx/tools/flow (or https://flow.google.com).`,
        },
        null,
        2,
      );
    }
    const data = await callExtension('status', { probeDom: Boolean(args.probeDom) }, 25000);
    return JSON.stringify(
      {
        extensionConnected: true,
        extensionVersion: extMeta.version,
        bridgePort: BRIDGE_PORT,
        ...data,
      },
      null,
      2,
    );
  }

  if (toolName === 'grab_latest_flow_video') {
    const outputPath = typeof args.outputPath === 'string' ? args.outputPath.trim() : '';
    if (!outputPath) throw new Error('Missing required parameter: outputPath');
    const res = await callExtension('grab_latest', {}, 60000);
    const savedInfo = await saveVideoResults(res, outputPath);
    return JSON.stringify({ ok: true, ...savedInfo }, null, 2);
  }

  if (toolName === 'generate_video_flow') {
    const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
    const outputPath = typeof args.outputPath === 'string' ? args.outputPath.trim() : '';
    if (!prompt) throw new Error('Missing required parameter: prompt');
    if (!outputPath) throw new Error('Missing required parameter: outputPath');

    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs || 360000), 30000), 600000);
    const referenceImages = loadReferenceImages(args);
    const payload = {
      prompt,
      mediaType: 'video',
      subMode: args.subMode === 'ingredients' ? 'ingredients' : 'frames',
      aspectRatio: args.aspectRatio === '9:16' ? '9:16' : '16:9',
      model: typeof args.model === 'string' && args.model.trim() ? args.model.trim() : 'Omni 1.2 Flash',
      resolution: args.resolution || '720p',
      duration: args.duration !== undefined ? Number(args.duration) : 4,
      count: args.count !== undefined ? Math.min(Math.max(Number(args.count), 1), 4) : 1,
      maxCredits: args.maxCredits !== undefined ? Number(args.maxCredits) : 30,
      ensureAgentOff: args.ensureAgentOff !== false,
      clearExistingAttachments: args.clearExistingAttachments !== false,
      projectUrl: typeof args.projectUrl === 'string' && args.projectUrl.trim() ? args.projectUrl.trim() : null,
      referenceImages,
      dryRun: Boolean(args.dryRun),
      timeoutMs,
    };

    const res = await callExtension('generate_video', payload, timeoutMs + 30000);
    if (args.dryRun) {
      return JSON.stringify({ ok: true, dryRun: true, ...res }, null, 2);
    }
    const savedInfo = await saveVideoResults(res, outputPath);
    return JSON.stringify(
      {
        ok: true,
        ...savedInfo,
        activeModel: res.activeModel || null,
        quotedCredits: res.quotedCredits ?? null,
        pillSummary: res.pillSummary || null,
        appliedSettings: res.appliedSettings || {},
        warnings: res.warnings || [],
      },
      null,
      2,
    );
  }

  throw new Error(`Unknown tool: ${toolName}`);
}

function forwardToLeader(toolName, toolArgs) {
  const payload = JSON.stringify({ toolName, toolArgs });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: BRIDGE_HOST,
        port: BRIDGE_PORT,
        path: '/rpc',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          'X-Bridge-Token': BRIDGE_TOKEN,
        },
        timeout: 660000,
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let data = {};
          try {
            data = JSON.parse(raw || '{}');
          } catch {
            data = { ok: false, error: raw || `Leader HTTP ${res.statusCode}` };
          }
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300 || !data.ok) {
            reject(new Error(data.error || `Leader HTTP ${res.statusCode}`));
          } else {
            resolve(data.text);
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Leader RPC timed out.')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function startHubServer() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);

      if (req.method === 'GET' && url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            server: SERVER_NAME,
            bridgePort: BRIDGE_PORT,
            extensionConnected: Boolean(extSocket && !extSocket.closed),
          }),
        );
        return;
      }

      if (req.method === 'POST' && url.pathname === '/rpc') {
        if (req.headers['x-bridge-token'] !== BRIDGE_TOKEN) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
          return;
        }
        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size <= MAX_HTTP_BODY_BYTES) chunks.push(chunk);
        });
        req.on('end', async () => {
          try {
            const { toolName, toolArgs } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const text = await executeLocally(toolName, toolArgs || {});
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, text }));
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: err?.message || String(err) }));
          }
        });
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url || '/', `http://${BRIDGE_HOST}:${BRIDGE_PORT}`);
      const origin = String(req.headers.origin || '');
      const hasValidOrigin =
        origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
      const hasValidToken =
        req.headers['x-bridge-token'] === BRIDGE_TOKEN || url.searchParams.get('token') === BRIDGE_TOKEN;

      if (url.pathname !== '/ext' || (!hasValidOrigin && !hasValidToken)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }

      const ws = acceptWebSocketUpgrade(req, socket, head);
      if (!ws) return;

      if (extSocket && !extSocket.closed) extSocket.close(1000);
      extSocket = ws;

      ws.on('message', (raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        if (msg.type === 'pong') return;
        if (msg.type === 'hello') {
          extMeta = {
            version: msg.version || null,
            paused: Boolean(msg.paused),
            tabUrl: msg.tabUrl || null,
            currentModel: msg.currentModel || null,
          };
          return;
        }
        if (msg.type === 'state_update') {
          if (typeof msg.paused === 'boolean') extMeta.paused = msg.paused;
          if (msg.currentModel) extMeta.currentModel = msg.currentModel;
          return;
        }
        if (msg.type === 'response' && msg.id && pendingExtCalls.has(msg.id)) {
          const entry = pendingExtCalls.get(msg.id);
          pendingExtCalls.delete(msg.id);
          if (msg.ok) entry.resolve(msg.result || {});
          else entry.reject(new Error(msg.error || 'Extension command failed'));
        }
      });

      ws.on('close', () => {
        if (extSocket === ws) extSocket = null;
        for (const [id, entry] of pendingExtCalls.entries()) {
          pendingExtCalls.delete(id);
          entry.reject(new Error('Browser extension disconnected mid-request.'));
        }
      });

      ws.on('error', () => {
        // Ignore abrupt ECONNRESET on reload.
      });
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        isLeader = false;
        resolve(false);
      } else {
        process.stderr.write(`[${SERVER_NAME}] Hub error: ${err.message}\n`);
        isLeader = false;
        resolve(false);
      }
    });

    server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
      isLeader = true;
      const keepalive = setInterval(() => {
        if (extSocket && !extSocket.closed) {
          extSocket.sendText(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }
      }, 20000);
      keepalive.unref();
      resolve(true);
    });
  });
}

function sendJsonRpc(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

async function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });
      return;
    }
    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const text = isLeader
          ? await executeLocally(toolName, toolArgs)
          : await forwardToLeader(toolName, toolArgs);
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: String(text) }] },
        });
      } catch (err) {
        sendJsonRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Google AI Flow video offload failed: ${err.message}` }],
          },
        });
      }
      return;
    }
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message || 'Internal error' },
    });
  }
}

await startHubServer();

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    handleRpcMessage(JSON.parse(trimmed));
  } catch (err) {
    process.stderr.write(`[${SERVER_NAME}] Invalid JSON-RPC line: ${err.message}\n`);
  }
});
