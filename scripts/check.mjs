import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function assert(cond, msg) {
  if (!cond) throw new Error(`Self-check failed: ${msg}`);
}

const requiredFiles = [
  'plugin.json',
  'package.json',
  'mcp_config.json',
  'mcp/server.mjs',
  'mcp/ws-server.mjs',
  'mcp/token-store.mjs',
  'scripts/gen.mjs',
  'extension/manifest.json',
  'extension/background.js',
  'extension/content.js',
  'extension/island.css',
  'rules/AGENTS.md',
  'skills/google-ai-flow-video-offload/SKILL.md',
];

for (const rel of requiredFiles) {
  assert(fs.existsSync(path.join(rootDir, rel)), `Missing file: ${rel}`);
}

const extManifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'extension/manifest.json'), 'utf8'));
assert(extManifest.manifest_version === 3, 'extension manifest must be MV3');

// Verify MCP server responds to initialize + tools/list on an ephemeral test port.
const testPort = String(29227 + Math.floor(Math.random() * 1000));
const child = spawn(process.execPath, [path.join(rootDir, 'mcp/server.mjs')], {
  env: { ...process.env, FLOW_VIDEO_BRIDGE_PORT: testPort },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buf = '';
const responses = new Map();
child.stdout.on('data', (d) => {
  buf += d.toString('utf8');
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id != null) responses.set(msg.id, msg);
  }
});

async function waitId(id, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (responses.has(id)) return responses.get(id);
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for MCP id=${id}`);
}

try {
  child.stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'check', version: '1.0' } },
    })}\n`,
  );
  const initRes = await waitId(1);
  assert(initRes?.result?.serverInfo?.name, 'initialize missing serverInfo');

  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  const listRes = await waitId(2);
  const toolNames = (listRes?.result?.tools || []).map((t) => t.name);
  assert(toolNames.includes('generate_video_flow'), 'missing generate_video_flow tool');
  assert(toolNames.includes('get_flow_video_status'), 'missing get_flow_video_status tool');

  console.log('[check] OK — files valid, MV3 manifest valid, MCP tools:', toolNames.join(', '));
} finally {
  child.kill();
}
