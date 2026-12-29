import http from 'node:http';
import path from 'node:path';
import { getOrCreateBridgeToken } from '../mcp/token-store.mjs';

const BRIDGE_PORT = Number(process.env.FLOW_VIDEO_BRIDGE_PORT || 19227);
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_TOKEN = getOrCreateBridgeToken();

function parseArgs(argv) {
  const out = { images: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (key === 'image' || key === 'ref') {
      if (next && !next.startsWith('--')) {
        out.images.push(next);
        i += 1;
      }
      continue;
    }
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
let toolName = 'generate_video_flow';
let toolArgs = {};

if (args.status) {
  toolName = 'get_flow_video_status';
  toolArgs = { probeDom: Boolean(args.probeDom) };
} else if (args.grabLatest) {
  if (!args.outputPath) {
    console.error('Usage: node scripts/gen.mjs --grabLatest --outputPath "/abs/out.mp4"');
    process.exit(1);
  }
  toolName = 'grab_latest_flow_video';
  toolArgs = { outputPath: path.resolve(String(args.outputPath)) };
} else {
  if (!args.prompt || !args.outputPath) {
    console.error(
      'Usage: node scripts/gen.mjs --status [--probeDom] | --prompt "..." --outputPath "/abs/out.mp4" [--subMode ingredients|frames] [--aspectRatio 16:9] [--model "Omni 1.2 Flash"] [--resolution 720p] [--duration 4] [--count 1] [--maxCredits 30] [--firstFrame "/abs/img.png"] [--lastFrame "/abs/end.png"] [--image "/abs/ref.png"] [--dryRun]',
    );
    process.exit(1);
  }
  toolArgs = {
    prompt: String(args.prompt),
    outputPath: path.resolve(String(args.outputPath)),
    subMode: args.subMode ? String(args.subMode) : 'ingredients',
    aspectRatio: args.aspectRatio ? String(args.aspectRatio) : '16:9',
    model: args.model ? String(args.model) : 'Omni 1.2 Flash',
    resolution: args.resolution ? String(args.resolution) : '720p',
    duration: args.duration !== undefined ? Number(args.duration) : 4,
    count: args.count !== undefined ? Number(args.count) : 1,
    maxCredits: args.maxCredits !== undefined ? Number(args.maxCredits) : 30,
    firstFrameImagePath: args.firstFrame ? path.resolve(String(args.firstFrame)) : undefined,
    lastFrameImagePath: args.lastFrame ? path.resolve(String(args.lastFrame)) : undefined,
    referenceImagePaths: args.images.length > 0 ? args.images.map((p) => path.resolve(String(p))) : undefined,
    projectUrl: args.projectUrl ? String(args.projectUrl) : undefined,
    dryRun: Boolean(args.dryRun),
  };
  if (args.keepAttachments) toolArgs.clearExistingAttachments = false;
  if (args.timeoutMs !== undefined) toolArgs.timeoutMs = Number(args.timeoutMs);
}

const requestTimeoutMs = Math.max(Number(args.timeoutMs || 900000), 30000);
const payload = JSON.stringify({ toolName, toolArgs });

const { statusCode, body } = await new Promise((resolve, reject) => {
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
      timeout: requestTimeoutMs,
    },
    (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: raw }));
    },
  );
  req.on('timeout', () => req.destroy(new Error(`Flow bridge RPC timed out after ${requestTimeoutMs}ms.`)));
  req.on('error', reject);
  req.write(payload);
  req.end();
});

let data = {};
try {
  data = JSON.parse(body || '{}');
} catch {
  data = { ok: false, error: body || `HTTP ${statusCode}` };
}
if (statusCode < 200 || statusCode >= 300 || !data.ok) {
  console.error(data.error || `HTTP ${statusCode}`);
  process.exit(1);
}
console.log(data.text);
