import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_PUBLIC_APNS_RELAY_URL,
  getApnsDeliveryStatus,
  resolveApnsTransport,
  sendLiveActivityPush,
} from '../lib/apns-sender.mjs';
import { createStandaloneBridgeServer } from '../lib/standalone-server.mjs';
import {
  ensureCloudflaredBinary,
  getManagedCloudflaredPath,
  probeDotTunnelHealth,
  resolveCloudflaredDownloadSpec,
} from '../lib/tunnel.mjs';
import {
  createIphoneMcpServer,
  MCP_TOOLS,
  resolveBridgeConnectionFromEnv,
} from '../mcp/dot-iphone-mcp-server.mjs';

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('dot-iphone-mcp: pairing, device-tool round-trip, Sentinel guards, LiveActivity + alert suppression/fallback, APNs relay defaults, and stdio JSON-RPC E2E', async (t) => {
  const stateDir = makeTmpDir('dot-iphone-mcp-test-');
  const prevHome = process.env.HOME;
  const fakeHome = makeTmpDir('dot-iphone-mcp-home-');
  t.after(() => {
    process.env.HOME = prevHome;
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  // Ensure transport resolution checks remain hermetic regardless of local machine ~/.appstoreconnect files
  process.env.HOME = fakeHome;

  const liveActivityCalls = [];
  const apnsAlertCalls = [];
  const srv = createStandaloneBridgeServer({
    stateDir,
    port: 0,
    enableBonjour: false,
    enableTunnel: false,
    enableRendezvous: false,
    enableNotifications: false,
    env: {},
    execOverrides: {
      sendApnsImpl: async (req) => {
        apnsAlertCalls.push({ ...req, parsedPayload: JSON.parse(req.payload) });
        return 200;
      },
      sendLiveActivityPushImpl: async (req) => {
        liveActivityCalls.push({ ...req, parsedPayload: JSON.parse(req.payload) });
        return 200;
      },
    },
  });

  const started = await srv.start({ host: '127.0.0.1' });
  t.after(() => srv.stop());
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const pin = srv.getConfig().pairingPin;

  // 1. 6-digit PIN pairing exchanges for Bearer token & App Store snapshot schema
  const badPinRes = await fetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: pin === '000000' ? '999999' : '000000' }),
  });
  assert.equal(badPinRes.status, 401);

  const pairRes = await fetch(`${baseUrl}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin, deviceName: 'Test-iPhone' }),
  });
  assert.equal(pairRes.status, 200);
  const pairJson = await pairRes.json();
  assert.equal(pairJson.ok, true);
  assert.ok(/^[0-9a-f]{64}$/i.test(pairJson.token));
  assert.equal(typeof pairJson.snapshot.greetingTitle, 'string');
  assert.equal(typeof pairJson.snapshot.rhythm.mode, 'string');
  assert.equal(typeof pairJson.snapshot.counts.wait, 'number');
  assert.equal(typeof pairJson.snapshot.firstAha.headline, 'string');
  assert.equal(pairJson.snapshot.todayFocus.id, 'mcp-welcome-card');
  assert.ok(pairJson.snapshot.carouselCards.length >= 1);
  assert.ok(pairJson.snapshot.messages.length >= 1);
  assert.ok(Array.isArray(pairJson.snapshot.connectors));
  assert.equal(typeof pairJson.snapshot.proactiveSettings.quietHours.start, 'string');
  assert.equal(typeof pairJson.snapshot.proactiveSettings.quietHours.end, 'string');
  assert.equal(pairJson.snapshot.suggestedPrompts.length, 2);

  const token = pairJson.token;
  const authHeaders = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  // 1a. /api/health matches tunnel.mjs verifier contract (app + fingerprint) and DOT_MOBILE_* env fallback
  const healthJson = await (await fetch(`${baseUrl}/api/health`)).json();
  assert.equal(healthJson.ok, true);
  assert.equal(healthJson.app, 'dot-mobile-bridge');
  assert.equal(healthJson.service, 'dot-iphone-mcp-bridge');
  assert.equal(healthJson.fingerprint, pairJson.fingerprint);
  const tunnelProbe = await probeDotTunnelHealth(baseUrl, {
    expectedFingerprint: pairJson.fingerprint,
    allowProxyFallback: false,
  });
  assert.equal(tunnelProbe.healthy, true);
  assert.equal(tunnelProbe.status, 200);
  const envResolved = resolveBridgeConnectionFromEnv({
    DOT_MOBILE_STATE_DIR: stateDir,
    DOT_MOBILE_PORT: String(started.port),
  });
  assert.equal(envResolved.bridgeUrl, baseUrl);
  assert.equal(envResolved.bearerToken, token);
  assert.equal(envResolved.stateDir, stateDir);

  // 1b. Non-DSH iOS tabs & chat endpoints return clean 200 JSON / NDJSON (zero 404s)
  const chatStreamRes = await fetch(`${baseUrl}/api/chat/stream`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ text: '支持哪些 iPhone 能力与审批？', clientRequestId: 'req-stream-1' }),
  });
  assert.equal(chatStreamRes.status, 200);
  const ndjsonLines = (await chatStreamRes.text()).trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(ndjsonLines.map((x) => x.type), ['ack', 'text_delta', 'done']);
  assert.equal(ndjsonLines[2].ok, true);
  assert.match(ndjsonLines[2].reply, /13 项/);

  const cmdRes = await fetch(`${baseUrl}/api/command`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ text: '再试一下', clientRequestId: 'req-cmd-1' }),
  });
  assert.equal(cmdRes.status, 200);
  assert.equal((await cmdRes.json()).ok, true);

  const connJson = await (await fetch(`${baseUrl}/api/connectors`, { headers: authHeaders })).json();
  assert.equal(connJson.ok, true);
  assert.ok(Array.isArray(connJson.connectors));

  const sessionsJson = await (await fetch(`${baseUrl}/api/sessions`, { headers: authHeaders })).json();
  assert.equal(sessionsJson.ok, true);
  assert.ok(sessionsJson.sessions.length >= 1);

  const todayDismissRes = await (await fetch(`${baseUrl}/api/today/act`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ cardId: 'mcp-welcome-card', action: 'complete' }),
  })).json();
  assert.equal(todayDismissRes.ok, true);
  assert.equal(todayDismissRes.snapshot.todayFocus, null);
  assert.deepEqual(todayDismissRes.snapshot.carouselCards, []);

  const archiveJson = await (await fetch(`${baseUrl}/api/outputs/archive`, { headers: authHeaders })).json();
  assert.equal(archiveJson.ok, true);
  assert.deepEqual(archiveJson.items, []);

  const remAdd = await (await fetch(`${baseUrl}/api/reminders`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ action: 'add', text: '测试提醒项', timeLabel: '今天' }),
  })).json();
  assert.equal(remAdd.ok, true);
  assert.equal(remAdd.snapshot.reminders.length, 1);
  const remToggle = await (await fetch(`${baseUrl}/api/reminders`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ action: 'toggle', id: remAdd.snapshot.reminders[0].id }),
  })).json();
  assert.equal(remToggle.ok, true);
  assert.equal(remToggle.snapshot.reminders[0].done, true);

  // 2. /api/mcp/device-call enforces strict loopback, Bearer auth, write block, and Sentinel secret filter
  const forwardedRes = await fetch(`${baseUrl}/api/mcp/device-call`, {
    method: 'POST',
    headers: { ...authHeaders, 'X-Forwarded-For': '1.2.3.4' },
    body: JSON.stringify({ op: 'capabilities' }),
  });
  assert.equal(forwardedRes.status, 403);

  const unauthRes = await fetch(`${baseUrl}/api/mcp/device-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ op: 'capabilities' }),
  });
  assert.equal(unauthRes.status, 401);

  const blockedWriteRes = await fetch(`${baseUrl}/api/mcp/device-call`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ op: 'invoke', tool: 'calendar.create', args: { title: 'Test' } }),
  });
  assert.equal(blockedWriteRes.status, 403);
  assert.equal((await blockedWriteRes.json()).code, 'approval_required');

  const fakeSecret = ['sk', 'standalone1234567890abcdefgh'].join('-');
  const secretRes = await fetch(`${baseUrl}/api/mcp/device-call`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      op: 'stage_approval',
      title: '密钥泄露拦截测试',
      summary: `key=${fakeSecret}`,
    }),
  });
  assert.equal(secretRes.status, 400);
  const secretBody = await secretRes.text();
  assert.equal(JSON.parse(secretBody).code, 'SENTINEL_SECRET_BLOCKED');
  assert.equal(secretBody.includes(fakeSecret), false);

  // 3. Register APNs + LiveActivity tokens and connect mock iOS SSE client with device capabilities
  await fetch(`${baseUrl}/api/push/register`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      token: 'a'.repeat(64),
      liveActivityPushToStartToken: 'b'.repeat(64),
      environment: 'production',
      platform: 'ios',
      deviceName: 'Test-iPhone',
    }),
  });

  const abort = new AbortController();
  t.after(() => abort.abort());
  const sseRes = await fetch(`${baseUrl}/api/events?clientId=ios-pub-1&platform=ios&deviceName=Test-iPhone`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: abort.signal,
  });
  assert.equal(sseRes.status, 200);

  await fetch(`${baseUrl}/api/device/capabilities`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      clientId: 'ios-pub-1',
      platform: 'ios',
      deviceName: 'Test-iPhone',
      modules: [
        { id: 'calendar', title: '日历', enabled: true, available: true, tools: ['calendar.query'] },
      ],
    }),
  });

  // Listen to SSE device_tool_request and respond via /api/device/tool-result
  const sseReader = sseRes.body.getReader();
  const dec = new TextDecoder();
  let sseBuf = '';
  const respondLoop = (async () => {
    while (true) {
      const { value, done } = await sseReader.read();
      if (done) break;
      sseBuf += dec.decode(value, { stream: true });
      const blocks = sseBuf.split('\n\n');
      sseBuf = blocks.pop() || '';
      for (const blk of blocks) {
        if (!blk.includes('event: device_tool_request')) continue;
        const dataLine = blk.split('\n').find((l) => l.startsWith('data: '));
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine.slice(6));
        await fetch(`${baseUrl}/api/device/tool-result`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            requestId: payload.requestId,
            ok: true,
            result: { events: [{ title: '周会', timeLabel: '10:00-11:00' }] },
          }),
        });
      }
    }
  })().catch(() => {});
  t.after(() => respondLoop);

  const mcp = createIphoneMcpServer({ bridgeUrl: baseUrl, bearerToken: token, pollIntervalMs: 25, env: {} });
  assert.equal(MCP_TOOLS.length, 13);

  const calOut = await mcp.callTool('iphone_calendar_list', {});
  assert.equal(calOut.ok, true);
  assert.equal(calOut.count, 1);
  assert.equal(calOut.events[0].title, '周会');

  // 4. Approval triggers LiveActivity Push-to-Start & suppresses redundant alert notification
  const approvalPromise = mcp.callTool('iphone_request_approval', {
    title: '允许发布 npm 版本',
    summary: '核验产物并确认发布',
    caller: 'Codex',
    waitSeconds: 5,
  });

  let actionId = null;
  for (let i = 0; i < 30; i += 1) {
    const pend = await (await fetch(`${baseUrl}/api/actions/pending`, { headers: authHeaders })).json();
    if (pend.actions?.[0]?.actionId) {
      actionId = pend.actions[0].actionId;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(actionId);
  assert.equal(liveActivityCalls.length, 1);
  assert.equal(apnsAlertCalls.length, 0);

  await fetch(`${baseUrl}/api/actions/${encodeURIComponent(actionId)}/confirm`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ decision: 'approve', receiptText: '已从灵动岛放行' }),
  });

  const approved = await approvalPromise;
  assert.equal(approved.ok, true);
  assert.equal(approved.approved, true);
  assert.equal(approved.status, 'executed');

  // 5. Clearing LiveActivity token triggers alert notification fallback
  srv.store.state.apnsDevices[0].liveActivityPushToStartToken = null;
  const fallbackOut = await mcp.callTool('iphone_request_approval', {
    title: '无灵动岛降级锁屏测试',
    summary: '验证普通推送兜底',
    waitSeconds: 0,
  });
  assert.equal(fallbackOut.ok, true);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(apnsAlertCalls.length, 1);
  await mcp.callTool('iphone_check_action', { actionId: fallbackOut.actionId, cancel: true });

  // 6. APNs Relay URL defaults, explicit override, and off/none/0 opt-out
  assert.equal(resolveApnsTransport({}).mode, 'relay');
  assert.equal(resolveApnsTransport({}).relayCfg.url, DEFAULT_PUBLIC_APNS_RELAY_URL);
  assert.equal(resolveApnsTransport({ DOT_APNS_RELAY_URL: 'off' }).mode, 'unconfigured');
  assert.equal(resolveApnsTransport({ DOT_APNS_RELAY_URL: 'none' }).mode, 'unconfigured');
  assert.equal(resolveApnsTransport({ DOT_APNS_RELAY_URL: '0' }).mode, 'unconfigured');
  assert.equal(getApnsDeliveryStatus({ devices: [{ token: 'a'.repeat(64) }], env: {} }).mode, 'relay');
  assert.equal(getApnsDeliveryStatus({ devices: [{ token: 'a'.repeat(64) }], env: { DOT_APNS_RELAY_URL: 'off' } }).mode, 'unconfigured');

  const relayCalls = [];
  const relaySendRes = await sendLiveActivityPush({
    devices: [{ liveActivityPushToStartToken: 'c'.repeat(64), environment: 'production' }],
    attributes: { actionId: 'act-default-relay', title: 'Test' },
    contentState: { status: 'pending', receiptText: '', updatedAt: 10 },
    env: {},
    fetchImpl: async (url, init) => {
      relayCalls.push({ url, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, apnsStatus: 200, stale: false }), { status: 200 });
    },
  });
  assert.equal(relaySendRes.ok, true);
  assert.equal(relayCalls[0].url, `${DEFAULT_PUBLIC_APNS_RELAY_URL}/v1/apns/send`);

  // 7. Stdio JSON-RPC E2E via bin/dot-iphone-mcp.mjs
  const binPath = path.resolve('bin/dot-iphone-mcp.mjs');
  const child = spawn(process.execPath, [binPath], {
    env: {
      ...process.env,
      DOT_BRIDGE_URL: baseUrl,
      DOT_BRIDGE_TOKEN: token,
      DOT_BRIDGE_STATE_DIR: stateDir,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try { child.kill(); } catch {}
  });

  const responses = [];
  let buf = '';
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
    }
  });

  child.stdin.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { clientInfo: { name: 'claude-code', version: '1.0' } },
  })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'iphone_status', arguments: {} } })}\n`);

  for (let i = 0; i < 40 && responses.length < 3; i += 1) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.name, 'dot-iphone-mcp');
  assert.equal(responses[1].result.tools.length, 13);
  assert.equal(JSON.parse(responses[2].result.content[0].text).onlineCount, 1);

  // 8. Cloudflared auto-bootstrap spec + hermetic install into managed stateDir/bin
  assert.match(resolveCloudflaredDownloadSpec('darwin', 'arm64').url, /cloudflared-darwin-arm64\.tgz$/);
  assert.match(resolveCloudflaredDownloadSpec('darwin', 'x64').url, /cloudflared-darwin-amd64\.tgz$/);
  assert.match(resolveCloudflaredDownloadSpec('linux', 'x64').url, /cloudflared-linux-amd64$/);
  assert.match(resolveCloudflaredDownloadSpec('win32', 'x64').url, /cloudflared-windows-amd64\.exe$/);

  if (process.platform !== 'win32') {
    const cfStateDir = makeTmpDir('dot-cf-install-');
    t.after(() => fs.rmSync(cfStateDir, { recursive: true, force: true }));
    const { execFileSync } = await import('node:child_process');
    const installRes = await ensureCloudflaredBinary({
      stateDir: cfStateDir,
      skipExisting: true,
      logger: { log() {}, warn() {} },
      downloadImpl: async (_url, destPath, spec) => {
        if (spec.archive === 'tgz') {
          const stageDir = makeTmpDir('dot-cf-stage-');
          try {
            const fakeBin = path.join(stageDir, 'cloudflared');
            fs.writeFileSync(fakeBin, '#!/bin/sh\necho "cloudflared version 2026.11.test"\n', { mode: 0o755 });
            execFileSync('tar', ['-czf', destPath, '-C', stageDir, 'cloudflared']);
          } finally {
            fs.rmSync(stageDir, { recursive: true, force: true });
          }
        } else {
          fs.writeFileSync(destPath, '#!/bin/sh\necho "cloudflared version 2026.11.test"\n', { mode: 0o755 });
        }
      },
    });
    assert.equal(installRes.ok, true);
    assert.equal(installRes.installed, true);
    assert.equal(installRes.binary, getManagedCloudflaredPath(cfStateDir));
    assert.ok(fs.existsSync(installRes.binary));
  }
});

test('Tailscale rendezvous beacons & pairing URI include ts endpoints cleanly', async () => {
  const { buildPairingUri, formatPairingBanner } = await import('../lib/qr-terminal.mjs');
  const {
    openEndpointPayload,
    openPinBootstrapPayload,
    publishPinBootstrapBeacon,
    publishRendezvousBeacon,
  } = await import('../lib/rendezvous.mjs');

  const uri = buildPairingUri({
    lanUrl: 'http://192.168.1.10:58471',
    tailscaleUrl: 'http://100.88.12.9:58471',
    remoteUrl: 'https://demo.trycloudflare.com',
    pin: '123456',
    deviceName: 'MacMini',
  });
  const parsed = new URL(uri);
  assert.equal(parsed.searchParams.get('ts'), 'http://100.88.12.9:58471');
  const banner = formatPairingBanner({
    deviceName: 'MacMini',
    port: 58471,
    lanUrls: ['http://192.168.1.10:58471'],
    tailscaleUrls: ['http://100.88.12.9:58471'],
    remoteUrl: null,
    pin: '123456',
    expiresAt: Date.now() + 600_000,
  });
  assert.ok(banner.includes('Tailscale 直连'));

  const posted = [];
  const fakeFetch = async (url, init) => {
    posted.push({ url, body: init.body });
    return new Response('ok', { status: 200 });
  };
  const token = 'ef'.repeat(32);
  const r1 = await publishRendezvousBeacon({
    bearerTokenHex: token,
    lanUrl: null,
    tailscaleUrl: 'http://100.88.12.9:58471',
    tailscaleUrls: ['http://100.88.12.9:58471'],
    remoteUrl: null,
    deviceName: 'MacMini',
    port: 58471,
    fetchImpl: fakeFetch,
  });
  assert.equal(r1.ok, true);
  assert.equal(openEndpointPayload(posted[0].body, token).tailscaleUrl, 'http://100.88.12.9:58471');

  const r2 = await publishPinBootstrapBeacon({
    pin: '654321',
    expiresAt: Date.now() + 600_000,
    lanUrl: 'http://192.168.1.10:58471',
    tailscaleUrl: 'http://100.88.12.9:58471',
    tailscaleUrls: ['http://100.88.12.9:58471'],
    remoteUrl: null,
    deviceName: 'MacMini',
    fetchImpl: fakeFetch,
  });
  assert.equal(r2.ok, true);
  assert.equal(openPinBootstrapPayload(posted[1].body, '654321').tailscaleUrl, 'http://100.88.12.9:58471');
});
