import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { isIPv6 } from 'node:net';
import path from 'node:path';
import { startBonjourPublisher } from './bonjour.mjs';
import {
  computeTokenFingerprint,
  listLanIPv4Addresses,
  listTailscaleAddresses,
  loadOrCreateBridgeConfig,
  recordPairingSuccess,
  rotatePairingPin,
  updateBridgeRemoteUrl,
} from './config.mjs';
import { DeviceToolHub, READ_ONLY_BLOCKED_DEVICE_TOOLS } from './device-tool-hub.mjs';
import { notifyPairingPin } from './notify.mjs';
import {
  deriveRendezvousMaterial,
  publishPinBootstrapBeacon,
  publishRendezvousBeacon,
} from './rendezvous.mjs';
import { StandaloneBridgeStore } from './standalone-store.mjs';
import {
  ensureCloudflaredBinary,
  findCloudflaredBinary,
  startQuickTunnel,
} from './tunnel.mjs';

const PKG_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

function safeTimingEqualString(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isStrictLoopbackRequest(req) {
  const addr = String(req.socket?.remoteAddress || '');
  const isLoopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  if (!isLoopback) return false;
  if (
    req.headers['x-forwarded-for']
    || req.headers['cf-connecting-ip']
    || req.headers['x-real-ip']
    || req.headers.forwarded
  ) {
    return false;
  }
  return true;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Payload too large');
      err.httpStatus = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text);
}

export function createStandaloneBridgeServer({
  stateDir,
  port,
  enableBonjour = true,
  enableTunnel = true,
  enableRendezvous = true,
  enableNotifications = true,
  fetchImpl = globalThis.fetch,
  execOverrides = {},
  env = process.env,
} = {}) {
  const loaded = loadOrCreateBridgeConfig(stateDir);
  let config = loaded.config;
  const resolvedStateDir = loaded.stateDir;
  const listenPort = Number(port ?? config.port);

  const sseClients = new Set();
  const deviceToolHub = new DeviceToolHub();
  const store = new StandaloneBridgeStore({
    stateDir: resolvedStateDir,
    deviceName: config.deviceName,
    execOverrides,
    fetchImpl,
    env,
  });

  const pairAttemptsByKey = new Map();
  let boundPort = listenPort;
  const actualPort = () => boundPort;

  const currentLanUrls = () => {
    const ips = listLanIPv4Addresses();
    return ips.map((ip) => `http://${ip}:${actualPort()}`);
  };

  const connectionUrls = () => {
    const lanUrls = currentLanUrls();
    const tailscaleUrls = listTailscaleAddresses().map((ip) =>
      `http://${isIPv6(ip) ? `[${ip}]` : ip}:${actualPort()}`);
    const remoteUrl = config.remoteUrl || null;
    return {
      lanUrl: lanUrls[0] || null,
      lanUrls,
      tailscaleUrl: tailscaleUrls[0] || null,
      tailscaleUrls,
      remoteUrl,
      reachableUrls: [...new Set([...lanUrls, ...tailscaleUrls, ...(remoteUrl ? [remoteUrl] : [])])],
    };
  };

  const broadcastSseEvent = (eventName, payload) => {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  };

  const broadcastSnapshot = () => {
    if (sseClients.size === 0) return;
    broadcastSseEvent('snapshot', store.getSnapshot({ deviceName: config.deviceName }));
  };

  store.on('change', broadcastSnapshot);
  store.on('approval_staged', (widget) => broadcastSseEvent('approval_staged', widget));
  store.on('approval_resolved', (widget) => broadcastSseEvent('approval_resolved', widget));

  const syncBeacons = async (remoteUrlOverride) => {
    if (!enableRendezvous) return;
    const urls = connectionUrls();
    const lanUrl = urls.lanUrl || `http://127.0.0.1:${actualPort()}`;
    const remoteUrl = remoteUrlOverride ?? urls.remoteUrl ?? null;
    await publishRendezvousBeacon({
      bearerTokenHex: config.bearerToken,
      lanUrl,
      tailscaleUrl: urls.tailscaleUrl,
      tailscaleUrls: urls.tailscaleUrls,
      remoteUrl,
      deviceName: config.deviceName,
      port: actualPort(),
      fetchImpl,
    });
    if (config.pinExpiresAt > Date.now()) {
      await publishPinBootstrapBeacon({
        pin: config.pairingPin,
        expiresAt: config.pinExpiresAt,
        lanUrl,
        tailscaleUrl: urls.tailscaleUrl,
        tailscaleUrls: urls.tailscaleUrls,
        remoteUrl,
        deviceName: config.deviceName,
        fetchImpl,
      });
    }
  };

  const checkPairRateLimit = (req) => {
    const cfIp = String(req.headers['cf-connecting-ip'] || '').trim();
    const sockIp = String(req.socket?.remoteAddress || 'unknown');
    const key = cfIp ? `cf:${cfIp}` : `sock:${sockIp}`;
    const now = Date.now();
    const record = pairAttemptsByKey.get(key) || { count: 0, resetAt: now + 60_000 };
    if (now > record.resetAt) {
      record.count = 0;
      record.resetAt = now + 60_000;
    }
    record.count += 1;
    pairAttemptsByKey.set(key, record);
    return record.count <= 8;
  };

  const isAuthorized = (req, urlObj) => {
    const authHeader = String(req.headers.authorization || '');
    const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const queryToken = urlObj.searchParams.get('token') || '';
    const candidate = headerToken || queryToken;
    if (!candidate) return false;
    return safeTimingEqualString(candidate.toLowerCase(), config.bearerToken.toLowerCase());
  };

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const urls = connectionUrls();
        sendJson(res, 200, {
          ok: true,
          app: 'dot-mobile-bridge',
          service: 'dot-iphone-mcp-bridge',
          version: PKG_VERSION,
          deviceName: config.deviceName,
          port: actualPort(),
          fingerprint: computeTokenFingerprint(config.bearerToken),
          pairedCount: Number(config.pairedCount || 0),
          apns: store.getPushDeliveryStatus(),
          onlineClients: deviceToolHub.listCapabilities().onlineCount,
          ...urls,
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pair/request-pin') {
        if (!checkPairRateLimit(req)) {
          sendJson(res, 429, { ok: false, error: '请求过于频繁，请稍候一分钟再试' });
          return;
        }
        const body = await readJsonBody(req);
        config = loadOrCreateBridgeConfig(resolvedStateDir).config;
        if (body?.rotate === true || config.pinExpiresAt <= Date.now()) {
          config = rotatePairingPin(resolvedStateDir);
        }
        syncBeacons().catch(() => {});
        const notifyRes = body?.silent === true
          ? { ok: false, skipped: true }
          : await notifyPairingPin({
              pin: config.pairingPin,
              deviceName: config.deviceName,
              devicePlatform: body?.platform || body?.devicePlatform || '',
              dryRun: !enableNotifications,
            });
        sendJson(res, 200, {
          ok: true,
          notified: Boolean(notifyRes?.ok),
          deviceName: config.deviceName,
          expiresAt: config.pinExpiresAt,
          message: '已在 Mac 上弹出配对提示，可输入 6 位配对码完成连接',
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pair') {
        if (!checkPairRateLimit(req)) {
          sendJson(res, 429, { ok: false, error: '尝试过于频繁，请稍候一分钟再试' });
          return;
        }
        const body = await readJsonBody(req);
        config = loadOrCreateBridgeConfig(resolvedStateDir).config;
        const submittedPin = String(body?.pin ?? '').trim();
        if (!/^\d{6}$/.test(submittedPin)) {
          sendJson(res, 400, { ok: false, error: '请输入完整的 6 位数字配对码' });
          return;
        }
        if (config.pinExpiresAt <= Date.now()) {
          config = rotatePairingPin(resolvedStateDir);
          sendJson(res, 401, { ok: false, error: '配对码已过期，电脑端已自动刷新新码' });
          return;
        }
        if (!safeTimingEqualString(submittedPin, config.pairingPin)) {
          sendJson(res, 401, { ok: false, error: '6 位配对码不匹配，请核对电脑端显示的数字' });
          return;
        }

        config = recordPairingSuccess(resolvedStateDir, { deviceName: body?.deviceName });
        const { topic: rendezvousTopic } = deriveRendezvousMaterial(config.bearerToken);
        const urls = connectionUrls();
        sendJson(res, 200, {
          ok: true,
          token: config.bearerToken,
          fingerprint: computeTokenFingerprint(config.bearerToken),
          deviceName: config.deviceName,
          port: actualPort(),
          ...urls,
          lanUrl: urls.lanUrl || (urls.tailscaleUrl ? null : `http://127.0.0.1:${actualPort()}`),
          rendezvousTopic,
          snapshot: store.getSnapshot({ deviceName: config.deviceName }),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mcp/device-call') {
        if (!isStrictLoopbackRequest(req)) {
          sendJson(res, 403, { ok: false, error: 'Forbidden: loopback only' });
          return;
        }
        if (!isAuthorized(req, urlObj)) {
          sendJson(res, 401, { ok: false, error: '凭证已失效' });
          return;
        }
        const body = await readJsonBody(req, 512 * 1024);
        const op = String(body?.op || '').trim();
        if (op === 'capabilities') {
          sendJson(res, 200, {
            ok: true,
            bridgeVersion: PKG_VERSION,
            deviceName: config.deviceName,
            paired: Boolean(config.pairedCount > 0 || config.lastPairedAt),
            pairedCount: Number(config.pairedCount || 0),
            lastPairedAt: config.lastPairedAt || null,
            apns: store.getPushDeliveryStatus(),
            ...deviceToolHub.listCapabilities(),
          });
          return;
        }
        if (op === 'invoke') {
          const tool = String(body?.tool || '').trim();
          if (!tool) {
            sendJson(res, 400, { ok: false, code: 'invalid_request', error: '缺少 tool 参数' });
            return;
          }
          if (READ_ONLY_BLOCKED_DEVICE_TOOLS.has(tool)) {
            sendJson(res, 403, {
              ok: false,
              code: 'approval_required',
              error: `写入操作「${tool}」受 Sentinel 安全门保护，请使用 stage_approval 在手机端准奏`,
            });
            return;
          }
          const out = await deviceToolHub.invokeTool({
            tool,
            args: body?.args && typeof body.args === 'object' ? body.args : {},
            timeoutMs: body?.timeoutMs,
            preferredClientId: body?.preferredClientId || null,
          });
          sendJson(res, out?.ok === false && out?.code === 'invalid_request' ? 400 : 200, out);
          return;
        }
        if (op === 'stage_approval') {
          const out = await store.stageMcpApproval({
            actionType: body?.actionType || 'mcp_approval',
            title: body?.title || '外部协作拍板请求',
            summary: body?.summary || '',
            body: body?.body || '',
            primaryLabel: body?.primaryLabel || '准奏',
            riskLevel: body?.riskLevel || 'high',
            caller: body?.caller || '电脑协作工具',
            fields: body?.fields || null,
            payload: body?.payload || {},
          });
          sendJson(res, 200, out);
          return;
        }
        if (op === 'get_action') {
          const actionId = String(body?.actionId || '').trim();
          if (!actionId) {
            sendJson(res, 400, { ok: false, error: '缺少 actionId' });
            return;
          }
          const action = store.getPendingAction(actionId);
          if (!action) {
            sendJson(res, 404, { ok: false, error: '未找到该动作' });
            return;
          }
          sendJson(res, 200, { ok: true, action });
          return;
        }
        if (op === 'cancel_action') {
          const actionId = String(body?.actionId || '').trim();
          if (!actionId) {
            sendJson(res, 400, { ok: false, error: '缺少 actionId' });
            return;
          }
          const out = await store.confirmPendingAction({ actionId, decision: 'cancel' });
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
        sendJson(res, 400, { ok: false, error: '未知 MCP op' });
        return;
      }

      // All endpoints below require paired Bearer authentication.
      if (!isAuthorized(req, urlObj)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/bootstrap') {
        const { topic: rendezvousTopic } = deriveRendezvousMaterial(config.bearerToken);
        sendJson(res, 200, {
          ok: true,
          connection: {
            deviceName: config.deviceName,
            port: actualPort(),
            ...connectionUrls(),
            rendezvousTopic,
          },
          snapshot: store.getSnapshot({ deviceName: config.deviceName }),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        const initial = store.getSnapshot({ deviceName: config.deviceName });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders?.();
        res.write(`event: snapshot\ndata: ${JSON.stringify(initial)}\n\n`);
        sseClients.add(res);
        const clientId = deviceToolHub.registerClient({
          clientId: urlObj.searchParams.get('clientId') || randomUUID(),
          res,
          platform: urlObj.searchParams.get('platform') || 'ios',
          deviceName: urlObj.searchParams.get('deviceName') || config.deviceName,
          appVersion: urlObj.searchParams.get('appVersion') || '',
          osVersion: urlObj.searchParams.get('osVersion') || '',
        });
        const keepaliveTimer = setInterval(() => {
          try {
            res.write(': keepalive\n\n');
          } catch {}
        }, 20_000);
        keepaliveTimer.unref?.();
        res.on('close', () => {
          clearInterval(keepaliveTimer);
          sseClients.delete(res);
          deviceToolHub.unregisterClient(clientId, res);
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/actions/pending') {
        sendJson(res, 200, { ok: true, actions: store.listPendingActions() });
        return;
      }

      const actionSingleMatch = pathname.match(/^\/api\/actions\/([^/]+)$/);
      if (req.method === 'GET' && actionSingleMatch) {
        const actionId = decodeURIComponent(actionSingleMatch[1]);
        const action = store.getPendingAction(actionId);
        if (!action) {
          sendJson(res, 404, { ok: false, error: '未找到该待确认动作' });
          return;
        }
        sendJson(res, 200, { ok: true, action });
        return;
      }

      const actionConfirmMatch = pathname.match(/^\/api\/actions\/([^/]+)\/confirm$/);
      if (req.method === 'POST' && actionConfirmMatch) {
        const actionId = decodeURIComponent(actionConfirmMatch[1]);
        const body = await readJsonBody(req);
        if (body.decision !== 'approve' && body.decision !== 'cancel') {
          sendJson(res, 400, { ok: false, error: '请选择确认或取消' });
          return;
        }
        const out = await store.confirmPendingAction({
          actionId,
          decision: body.decision,
          clientExecuted: body.clientExecuted === true,
          receiptText: body.receiptText || '',
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/push/register') {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.registerPushDevice({
          token: body?.token || null,
          environment: body?.environment,
          deviceName: body?.deviceName,
          platform: body?.platform,
          liveActivityPushToStartToken: body?.liveActivityPushToStartToken || null,
          widgetPushToken: body?.widgetPushToken || null,
        }));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/presence') {
        const body = await readJsonBody(req);
        const out = store.recordClientPresence({
          clientId: body?.clientId,
          platform: body?.platform,
          surface: body?.surface,
          active: body?.active !== false,
        });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/device/capabilities') {
        sendJson(res, 200, { ok: true, ...deviceToolHub.listCapabilities() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/device/capabilities') {
        const body = await readJsonBody(req);
        const capabilities = deviceToolHub.updateCapabilities(body || {});
        sendJson(res, 200, { ok: true, capabilities, summary: deviceToolHub.listCapabilities() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/device/tool-result') {
        const body = await readJsonBody(req, 1024 * 1024);
        const out = deviceToolHub.resolveResult(body || {});
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/chat/stream') {
        const body = await readJsonBody(req);
        const clientRequestId = body?.clientRequestId || body?.operationId || randomUUID();
        const out = store.handleStandaloneChat({ text: body?.text || '', clientRequestId });
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        });
        res.write(`${JSON.stringify({ type: 'ack', clientRequestId })}\n`);
        res.write(`${JSON.stringify({ type: 'text_delta', delta: out.reply })}\n`);
        res.write(`${JSON.stringify({ type: 'done', ...out })}\n`);
        res.end();
        return;
      }

      if (req.method === 'POST' && pathname === '/api/command') {
        const body = await readJsonBody(req);
        const clientRequestId = body?.clientRequestId || body?.operationId || randomUUID();
        const out = store.handleStandaloneChat({ text: body?.text || '', clientRequestId });
        sendJson(res, 200, out);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/connectors') {
        sendJson(res, 200, store.getConnectorsPayload());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/connectors/toggle') {
        sendJson(res, 200, { ok: true, snapshot: store.getSnapshot({ deviceName: config.deviceName }) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        const snap = store.getSnapshot({ deviceName: config.deviceName });
        sendJson(res, 200, { ok: true, totalCount: snap.dossiers.length, sessions: snap.dossiers });
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'GET' && sessionMatch) {
        const targetId = decodeURIComponent(sessionMatch[1]);
        const snap = store.getSnapshot({ deviceName: config.deviceName });
        const dossier = snap.dossiers.find((d) => d.id === targetId);
        if (!dossier) {
          sendJson(res, 404, { ok: false, error: '未找到该会话记录' });
          return;
        }
        sendJson(res, 200, { ok: true, dossier, messages: dossier.messages || [] });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/outputs/archive') {
        sendJson(res, 200, { ok: true, totalCount: 0, items: [] });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reminders') {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.manageReminder(body || {}));
        return;
      }

      if (req.method === 'POST' && pathname === '/api/today/act') {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.handleTodayAct(body || {}));
        return;
      }

      const dossierActMatch = pathname.match(/^\/api\/dossiers\/([^/]+)\/act$/);
      if (req.method === 'POST' && dossierActMatch) {
        const body = await readJsonBody(req);
        sendJson(res, 200, store.handleTodayAct({
          cardId: decodeURIComponent(dossierActMatch[1]),
          action: body?.action || 'complete',
        }));
        return;
      }

      if (req.method === 'POST' && (
        pathname === '/api/undo'
        || pathname === '/api/messages/read'
        || pathname === '/api/offline/flush'
        || pathname === '/api/rhythm'
        || pathname === '/api/apple/sync'
        || pathname === '/api/device/sync'
        || pathname === '/api/proactive/settings'
        || pathname === '/api/health/background/dismiss'
        || pathname === '/api/memory/traits'
        || pathname === '/api/memory/notes'
        || pathname === '/api/memory/items'
      )) {
        const body = await readJsonBody(req);
        if (pathname === '/api/rhythm' && body && typeof body === 'object') {
          store.state.rhythm = { ...store.state.rhythm, ...body };
        }
        sendJson(res, 200, { ok: true, snapshot: store.getSnapshot({ deviceName: config.deviceName }) });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const status = Number(err?.httpStatus) || 400;
      sendJson(res, status, {
        ok: false,
        ...(err?.code ? { code: err.code } : {}),
        error: err?.message || 'Bad Request',
      });
    }
  });

  let bonjourHandle = { stop: () => {}, updateLanUrl: () => {} };
  let tunnelHandle = { stop: () => {}, checkNow: async () => null };
  let serverStopped = false;
  let beaconRefreshInterval = null;
  let networkWatchInterval = null;
  let heartbeatInterval = null;

  const launchTunnelWithBinary = (binary = null) => {
    if (serverStopped || !enableTunnel) return;
    tunnelHandle = startQuickTunnel({
      localPort: boundPort,
      stateDir: resolvedStateDir,
      binary,
      expectedFingerprint: computeTokenFingerprint(config.bearerToken),
      onUrl: (remoteUrl) => {
        config = updateBridgeRemoteUrl(resolvedStateDir, remoteUrl);
        bonjourHandle.updateLanUrl?.(currentLanUrls()[0] || '');
        syncBeacons(remoteUrl).catch(() => {});
      },
    });
  };

  const start = ({ host = '0.0.0.0' } = {}) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(listenPort, host, async () => {
        serverStopped = false;
        const addr = server.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : listenPort;
        bonjourHandle = enableBonjour
          ? startBonjourPublisher({
              port: boundPort,
              deviceName: config.deviceName,
              fingerprint: computeTokenFingerprint(config.bearerToken),
              lanUrl: currentLanUrls()[0] || '',
            })
          : { stop: () => {}, updateLanUrl: () => {} };
        if (enableTunnel) {
          const existingBin = findCloudflaredBinary(resolvedStateDir);
          if (existingBin) {
            launchTunnelWithBinary(existingBin);
          } else {
            void ensureCloudflaredBinary({ stateDir: resolvedStateDir })
              .then((res) => {
                if (!serverStopped && res?.ok && res.binary) {
                  launchTunnelWithBinary(res.binary);
                }
              })
              .catch(() => {});
          }
        }
        syncBeacons().catch(() => {});

        beaconRefreshInterval = setInterval(() => {
          syncBeacons().catch(() => {});
        }, 4 * 60_000);
        beaconRefreshInterval.unref();

        let lastPrimaryLanUrl = currentLanUrls()[0] || '';
        let lastTailscaleUrl = connectionUrls().tailscaleUrl;
        networkWatchInterval = setInterval(() => {
          const nextPrimaryLanUrl = currentLanUrls()[0] || '';
          const nextTailscaleUrl = connectionUrls().tailscaleUrl;
          if (nextPrimaryLanUrl !== lastPrimaryLanUrl || nextTailscaleUrl !== lastTailscaleUrl) {
            lastPrimaryLanUrl = nextPrimaryLanUrl;
            lastTailscaleUrl = nextTailscaleUrl;
            bonjourHandle.updateLanUrl?.(nextPrimaryLanUrl);
            tunnelHandle.checkNow?.({ immediateRecycle: true }).catch(() => {});
            syncBeacons().catch(() => {});
          }
        }, 12_000);
        networkWatchInterval.unref();

        heartbeatInterval = setInterval(() => {
          for (const client of sseClients) {
            try {
              client.write(`event: ping\ndata: {"ts":${Date.now()}}\n\n`);
            } catch {
              sseClients.delete(client);
            }
          }
        }, 20_000);
        heartbeatInterval.unref();

        resolve({
          port: boundPort,
          config,
          lanUrls: currentLanUrls(),
        });
      });
    });

  const stop = () =>
    new Promise((resolve) => {
      serverStopped = true;
      if (heartbeatInterval) clearInterval(heartbeatInterval);
      if (beaconRefreshInterval) clearInterval(beaconRefreshInterval);
      if (networkWatchInterval) clearInterval(networkWatchInterval);
      bonjourHandle.stop();
      tunnelHandle.stop();
      for (const client of sseClients) {
        try {
          client.end();
        } catch {}
      }
      sseClients.clear();
      server.closeAllConnections?.();
      server.close(() => resolve());
    });

  return {
    server,
    store,
    deviceToolHub,
    start,
    stop,
    getConfig: () => loadOrCreateBridgeConfig(resolvedStateDir).config,
    syncBeacons,
  };
}
