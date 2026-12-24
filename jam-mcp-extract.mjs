#!/usr/bin/env node
/**
 * jam-mcp-extract.mjs — Jam.dev MCP extractor (text-based API)
 *
 * Usage:  node jam-mcp-extract.mjs <jam-url> --output-dir <dir>
 * Auth:   JAM_PAT env var or ~/.config/jam-dev-analyzer/token
 *
 * Artifacts:
 *   mcp-summary.md        read first: details, timeline, console, failed requests
 *   details.md            getDetails (header, timeline, investigation guide)
 *   metadata.json         getDetails as JSON
 *   console-logs.txt      errors and warnings
 *   network-requests.txt  every request (all pages)
 *   network-failed.txt    4xx/5xx with response bodies
 *   network-writes.txt    POST/PUT/PATCH/DELETE with bodies (long bodies are cut by Jam)
 *   user-events.txt       clicks, typing, navigation with selectors
 *   custom-metadata.txt   jam.metadata() values
 *   video-transcript.vtt  only if recorded with a microphone
 *   frames/overview.jpg   grid of frames across the video
 *   frames/t-MMmSSs.jpg   30 evenly spaced frames
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const MCP_URL = 'https://mcp.jam.dev/mcp';
const TOKEN_FILE = path.join(os.homedir(), '.config', 'jam-dev-analyzer', 'token');
const TIMEOUT_MS = 60_000;

function parseArgs(argv) {
  const r = { jamUrl: '', outputDir: '' };
  for (let i = 0; i < argv.length; i++) {
    if ((argv[i] === '--output-dir' || argv[i] === '-o') && argv[i + 1]) r.outputDir = argv[++i];
    else if (argv[i].startsWith('--output-dir=')) r.outputDir = argv[i].slice('--output-dir='.length);
    else if (!argv[i].startsWith('--')) r.jamUrl = argv[i];
  }
  return r;
}

function loadToken() {
  if (process.env.JAM_PAT) return process.env.JAM_PAT;
  try { return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
}

// Returns the MCP content blocks; throws on any kind of error reply.
async function mcpCall(name, args) {
  const res = await fetch(MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${loadToken()}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${raw.slice(0, 200)}`);
  // A stream can carry notifications before the result: one JSON message per `data:` line.
  const messages = raw.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => JSON.parse(l.slice(5)));
  const reply = messages.length ? messages.find(x => x.result || x.error) : JSON.parse(raw);
  if (!reply) throw new Error('no result in response');
  if (reply.error) throw new Error(reply.error.message || JSON.stringify(reply.error));
  const content = reply.result?.content ?? [];
  const text = textOf(content);
  if (reply.result?.isError || text.startsWith('MCP error')) throw new Error(text.slice(0, 300));
  return content;
}

const textOf = (content) => content.filter(b => b.type === 'text').map(b => b.text).join('\n\n');

// Follows the `More: pass after: "N".` line until the last page.
async function allPages(name, args) {
  const pages = [];
  const seen = new Set();
  let after;
  do {
    const text = textOf(await mcpCall(name, after ? { ...args, after } : args));
    after = text.match(/^More: pass after: "(\d+)"/m)?.[1];
    pages.push(text.replace(/^More: pass after: .*\n/m, ''));
    if (seen.has(after)) throw new Error(`${name}: pagination cursor repeated (${after})`);
    if (after) seen.add(after);
  } while (after);
  return pages.join('\n');
}

async function main() {
  const { jamUrl, outputDir } = parseArgs(process.argv.slice(2));
  if (!jamUrl) { console.error('Usage: node jam-mcp-extract.mjs <jam-url> --output-dir <dir>'); process.exit(2); }
  if (!loadToken()) { console.error(`ERROR: set JAM_PAT or create ${TOKEN_FILE}`); process.exit(1); }
  const jamId = jamUrl.match(/\/c\/([\w-]+)/)?.[1] || jamUrl.match(/^[\w-]{36}$/)?.[0];
  if (!jamId) { console.error('ERROR: expected https://jam.dev/c/<uuid>'); process.exit(1); }

  const outDir = outputDir || `/tmp/jam-${jamId}`;
  fs.mkdirSync(path.join(outDir, 'frames'), { recursive: true });
  const save = (file, data) => fs.writeFileSync(path.join(outDir, file), data);
  const got = {};
  const errors = [];

  async function step(file, fn) {
    try {
      const data = await fn();
      save(file, data);
      got[file] = data;
      console.log(`  ✓ ${file}`);
    } catch (e) {
      errors.push(`${file}: ${e.message}`);
      console.log(`  ✗ ${file}: ${e.message}`);
    }
  }

  console.log(`Jam ID: ${jamId}\nOutput: ${outDir}`);

  // Without this one the Jam is unreadable, so fail the whole run.
  const details = textOf(await mcpCall('getDetails', { jamId }));
  await step('details.md', async () => details);
  await step('metadata.json', async () => (await mcpCall('getDetails', { jamId, format: 'json' })).find(b => b.type === 'text').text);
  await step('console-logs.txt', () => allPages('getConsoleLogs', { jamId, logLevel: ['error', 'warn'] }));
  await step('network-requests.txt', () => allPages('getNetworkRequests', { jamId }));
  await step('network-failed.txt', () => allPages('getNetworkRequests', { jamId, statusCode: ['4xx', '5xx'] }));
  await step('network-writes.txt', () => allPages('getNetworkRequests', { jamId, method: ['POST', 'PUT', 'PATCH', 'DELETE'], bodies: 'all' }));
  await step('user-events.txt', () => allPages('getUserEvents', { jamId }));
  await step('custom-metadata.txt', async () => textOf(await mcpCall('getMetadata', { jamId })));

  try {
    const vtt = textOf(await mcpCall('getVideoTranscript', { jamId }));
    if (vtt.startsWith('TranscriptUnavailable')) console.log('  - no transcript (recorded without microphone)');
    else await step('video-transcript.vtt', async () => vtt);
  } catch (e) {
    if (e.message.startsWith('TranscriptUnavailable')) console.log('  - no transcript (recorded without microphone)');
    else { errors.push(`transcript: ${e.message}`); console.log(`  ✗ transcript: ${e.message}`); }
  }

  await step('frames/overview.jpg', async () => {
    const content = await mcpCall('getFrames', { jamId, mode: 'overview' });
    const image = content.find(b => b.type === 'image');
    if (!image) throw new Error(textOf(content) || 'no image returned');
    return Buffer.from(image.data, 'base64');
  });

  // Individual frames, evenly spaced: the overview grid is too small to read UI text.
  try {
    const duration = JSON.parse(got['metadata.json']).duration;
    const at = Array.from({ length: 30 }, (_, i) => Math.round((duration * (i + 0.5)) / 30));
    const images = (await mcpCall('getFrames', { jamId, mode: 'at', at, size: 'medium' })).filter(b => b.type === 'image');
    if (images.length !== at.length) throw new Error(`asked for ${at.length} frames, got ${images.length}`);
    images.forEach((image, i) => {
      const sec = Math.floor(at[i] / 1000);
      const stamp = `${String(Math.floor(sec / 60)).padStart(2, '0')}m${String(sec % 60).padStart(2, '0')}s`;
      save(`frames/t-${stamp}.jpg`, Buffer.from(image.data, 'base64'));
    });
    console.log(`  ✓ frames/t-*.jpg (${images.length})`);
  } catch (e) {
    errors.push(`frames: ${e.message}`);
    console.log(`  ✗ frames: ${e.message}`);
  }

  const timeline = details.split(/^## Investigation Guide/m)[0].trim();
  const section = (title, file) => `## ${title}\n\n${file in got ? got[file].trim() : '_not extracted, see the run log_'}\n`;
  save('mcp-summary.md', [
    `# Jam ${jamId}`, `https://jam.dev/c/${jamId}`,
    errors.length ? `**Incomplete:** ${errors.join('; ')}` : '',
    timeline,
    section('Console errors and warnings', 'console-logs.txt'),
    section('Failed requests', 'network-failed.txt'),
  ].join('\n\n'));
  console.log('  ✓ mcp-summary.md');

  console.log(`\nArtifacts written to: ${outDir}`);
  if (errors.length) console.log(`⚠ ${errors.length} step(s) failed`);
  console.log(`EXTRACTOR_STATUS=${errors.length ? 'partial' : 'completed'}\nEXTRACTOR_METHOD=mcp`);
}

main().catch(err => { console.error(`FATAL: ${err.message}`); process.exit(1); });
