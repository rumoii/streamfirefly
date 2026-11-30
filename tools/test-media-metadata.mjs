import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { fixtureFfmpeg } from './fixture-ffmpeg.mjs';

// Real extension + real decoding; no accounts, public sites, or installed profiles.
const root = fileURLToPath(new URL('../', import.meta.url));
const archive = process.env.STREAMFIREFLY_METADATA_ARCHIVE || fs.mkdtempSync(path.join(os.tmpdir(), 'streamfirefly-metadata-'));
fs.mkdirSync(archive, { recursive: true });
const media = path.join(archive, 'media');
fs.mkdirSync(media, { recursive: true });
execFileSync(fixtureFfmpeg, ['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10:duration=4', '-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '10', '-movflags', '+faststart', path.join(media, 'clip.mp4')], { stdio: 'pipe' });
execFileSync(fixtureFfmpeg, ['-y', '-i', path.join(media, 'clip.mp4'), '-c', 'copy', '-hls_time', '1', '-hls_list_size', '0', '-hls_segment_filename', path.join(media, 'seg%d.ts'), path.join(media, 'index.m3u8')], { stdio: 'pipe' });
const requests = [], crossRequests = [];
const mime = { '.mp4': 'video/mp4', '.ts': 'video/mp2t', '.m3u8': 'application/vnd.apple.mpegurl' };
function serveFile(request, response, name) {
  if (!/^(?:clip\.mp4|seg\d+\.ts|index\.m3u8)$/.test(name)) { response.writeHead(404); response.end(); return; }
  const body = fs.readFileSync(path.join(media, name));
  const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range || '');
  const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
  response.writeHead(range ? 206 : 200, { 'content-type': mime[path.extname(name)], 'content-length': end - start + 1, 'access-control-allow-origin': '*', 'accept-ranges': 'bytes', ...(range ? { 'content-range': `bytes ${start}-${end}/${body.length}` } : {}) });
  response.end(body.subarray(start, end + 1));
}
const cross = http.createServer((request, response) => {
  crossRequests.push({ url: request.url, authorization: Boolean(request.headers.authorization), cookie: Boolean(request.headers.cookie) });
  serveFile(request, response, request.url.slice(1));
});
await new Promise(resolve => cross.listen(0, '127.0.0.1', resolve));
const crossOrigin = `http://127.0.0.1:${cross.address().port}`;
const server = http.createServer((request, response) => {
  requests.push({ url: request.url, authorization: request.headers.authorization === 'Bearer metadata-fixture' });
  if (request.url === '/') { response.setHeader('content-type', 'text/html'); response.end('<!doctype html><title>Metadata fixture</title><h1>Local media</h1>'); return; }
  if (request.url === '/protected.m3u8' || request.url === '/index.m3u8') {
    if (request.headers.authorization !== 'Bearer metadata-fixture') { response.writeHead(403); response.end(); return; }
    response.setHeader('content-type', 'application/vnd.apple.mpegurl');
    response.end(request.url === '/protected.m3u8' ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=320x180\nindex.m3u8\n' : fs.readFileSync(path.join(media, 'index.m3u8'), 'utf8').replace(/^(seg\d+\.ts)$/gm, `${crossOrigin}/$1`));
    return;
  }
  serveFile(request, response, request.url.slice(1));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let browser;
const report = { passed: false, checks: [], errors: [] };
async function waitFor(read, label) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) { const value = await read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 100)); }
  throw new Error(`Timeout: ${label}`);
}
try {
  browser = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(archive, 'profile-')), {
    channel: 'chromium', headless: true, viewport: { width: 1280, height: 900 },
    executablePath: process.env.CHROME_BINARY || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    args: [`--disable-extensions-except=${path.join(root, 'extension')}`, `--load-extension=${path.join(root, 'extension')}`]
  });
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  await worker.evaluate(async () => { await chrome.storage.local.set({ sniffMode: 'always' }); });
  const page = await browser.newPage();
  page.on('pageerror', error => report.errors.push(error.message));
  page.on('console', message => { if (['debug', 'warning', 'error'].includes(message.type())) (report.console ||= []).push(message.text()); });
  await page.goto(origin);
  const tabId = await worker.evaluate(async origin => {
    const tab = (await chrome.tabs.query({})).find(tab => tab.url?.startsWith(origin));
    const runtime = StreamFireflyBackground.runtime;
    await runtime.settings.ready;
    await runtime.addCandidate(tab.id, { url: origin + '/clip.mp4', mime: 'video/mp4', title: 'Fixture MP4', source: 'network' });
    await runtime.addCandidate(tab.id, { url: origin + '/protected.m3u8', mime: 'application/vnd.apple.mpegurl', title: 'Fixture HLS', source: 'network', requestHeaders: { authorization: 'Bearer metadata-fixture' } });
    const opened = await runtime.handleToolbarClick(tab);
    if (!opened.ok) throw new Error(opened.error);
    return tab.id;
  }, origin);
  const read = () => worker.evaluate(async ({ tabId, origin }) => {
    const state = await StreamFireflyBackground.runtime.loadTabState(tabId);
    return ['/clip.mp4', '/protected.m3u8'].map(suffix => {
      const item = [...state.candidates.values()].find(item => item.url === origin + suffix);
      return { url: suffix, width: item?.width, height: item?.height, duration: item?.duration, poster: item?.poster?.startsWith('data:image/jpeg;'), posterSource: item?.posterSource };
    });
  }, { tabId, origin });
  await waitFor(async () => { const items = await read(); report.lastCandidates = items; return items[0].poster; }, 'first visible MP4 cover');
  // A missing native host notice may leave only one row in the small floating panel.
  await worker.evaluate(async ({ tabId, url }) => chrome.scripting.executeScript({ target: { tabId }, args: [url], func: url => {
    const root = chrome.dom.openOrClosedShadowRoot(document.getElementById('streamfirefly-workspace-host'));
    [...root.querySelectorAll('[data-candidate-id]')].find(row => row.dataset.candidateId === url)?.scrollIntoView({ block: 'center' });
  } }), { tabId, url: origin + '/protected.m3u8' });
  const completed = await waitFor(async () => {
    const items = await read(); report.lastCandidates = items;
    report.ui = await worker.evaluate(async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: () => {
      const host = document.getElementById('streamfirefly-workspace-host');
      const root = host && chrome.dom.openOrClosedShadowRoot(host);
      return { hidden: document.hidden, rows: root?.querySelectorAll('[data-candidate-id]').length, text: root?.querySelector('#app')?.textContent.slice(-600), videos: [...(root?.querySelectorAll('video') || [])].map(video => ({src:video.currentSrc,ready:video.readyState,error:video.error?.code,paused:video.paused})) };
    } }))[0]?.result, tabId);
    return items.every(item => item.poster && item.width === 320 && item.height === 180 && item.duration >= 3.9) && items;
  }, 'visible resources automatically acquire metadata and first frames');
  report.checks.push({ name: 'automatic MP4 and authenticated HLS frames without expanding details', items: completed });
  assert.ok(requests.some(request => request.url === '/protected.m3u8' && request.authorization));
  assert.ok(crossRequests.length > 0);
  assert.ok(crossRequests.every(request => !request.authorization && !request.cookie));
  report.checks.push({ name: 'HLS headers stay at the candidate origin', crossRequests });
  await waitFor(() => worker.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).length === 0), 'preview header cleanup');
  await worker.evaluate(tabId => StreamFireflyBackground.runtime.unmountWorkspace(tabId), tabId);
  const mediaCount = requests.length + crossRequests.length;
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(requests.length + crossRequests.length, mediaCount, 'closed workspace kept fetching media');
  report.checks.push({ name: 'players and session rules released; close stops media requests' });
  assert.deepEqual(report.errors, []);
  report.passed = true;
  console.log(JSON.stringify({ passed: report.passed, checks: report.checks }, null, 2));
} catch (error) {
  report.errors.push(error.stack || error.message);
  throw error;
} finally {
  await browser?.close();
  server.closeAllConnections(); cross.closeAllConnections();
  await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => cross.close(resolve))]);
  fs.writeFileSync(path.join(archive, 'result.json'), JSON.stringify(report, null, 2));
  if (!report.passed) console.error(JSON.stringify({ ...report, requests, crossRequests }, null, 2));
}
