import crypto from 'node:crypto';
import fs from 'node:fs';
import http2 from 'node:http2';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_TEAM_ID = 'M953F4AZL8';
const DEFAULT_BUNDLE_ID = 'com.linfengli.dot.mobile';
const APNS_PROD_HOST = 'https://api.push.apple.com';
const APNS_SANDBOX_HOST = 'https://api.sandbox.push.apple.com';
export const DEFAULT_PUBLIC_APNS_RELAY_URL = 'https://dot-apns-relay.dsh-plugin-finder.workers.dev';
const RELAY_OPT_OUT_VALUES = new Set(['off', 'none', 'disabled', 'false', '0']);

let cachedJwt = { token: '', issuedAt: 0, keyId: '', teamId: '' };

function base64Url(input) {
  return Buffer.from(input).toString('base64url');
}

function findApnsRelayConfig(env = process.env) {
  const hasExplicit = Object.prototype.hasOwnProperty.call(env, 'DOT_APNS_RELAY_URL');
  if (!hasExplicit) return null;
  const rawUrl = String(env.DOT_APNS_RELAY_URL ?? '').trim();
  if (!rawUrl || RELAY_OPT_OUT_VALUES.has(rawUrl.toLowerCase())) return null;
  if (!/^https?:\/\//i.test(rawUrl)) return null;
  const url = rawUrl.replace(/\/+$/, '');
  const secret = env.DOT_APNS_RELAY_SECRET?.trim() || '';
  return { url, secret };
}

function findExplicitApnsKeyConfig(env = process.env) {
  const keyId = env.DOT_APNS_KEY_ID?.trim() || '';
  const teamId = env.DOT_APNS_TEAM_ID?.trim() || DEFAULT_TEAM_ID;
  const bundleId = env.DOT_APNS_BUNDLE_ID?.trim() || DEFAULT_BUNDLE_ID;
  const explicitPath = env.DOT_APNS_KEY_PATH?.trim() || '';
  if (explicitPath && keyId && fs.existsSync(explicitPath)) {
    return { keyPath: explicitPath, keyId, teamId, bundleId };
  }
  return null;
}

function findAutoDiscoveredApnsKeyConfig(env = process.env) {
  const keyId = env.DOT_APNS_KEY_ID?.trim() || '';
  const teamId = env.DOT_APNS_TEAM_ID?.trim() || DEFAULT_TEAM_ID;
  const bundleId = env.DOT_APNS_BUNDLE_ID?.trim() || DEFAULT_BUNDLE_ID;
  const keysDir = path.join(os.homedir(), '.appstoreconnect', 'private_keys');
  try {
    if (fs.existsSync(keysDir)) {
      const files = fs.readdirSync(keysDir).filter((name) => /^AuthKey_APNS_([A-Z0-9]+)\.p8$/i.test(name));
      if (files.length > 0) {
        const match = files[0].match(/^AuthKey_APNS_([A-Z0-9]+)\.p8$/i);
        return { keyPath: path.join(keysDir, files[0]), keyId: keyId || match[1], teamId, bundleId };
      }
    }
  } catch {
    // Ignore unreadable directory
  }
  return null;
}

export function resolveApnsTransport(env = process.env) {
  const explicitKey = findExplicitApnsKeyConfig(env);
  if (explicitKey) return { mode: 'direct', keyCfg: explicitKey, relayCfg: null };
  const explicitRelay = findApnsRelayConfig(env);
  if (explicitRelay) return { mode: 'relay', keyCfg: null, relayCfg: explicitRelay };
  const discoveredKey = findAutoDiscoveredApnsKeyConfig(env);
  if (discoveredKey) return { mode: 'direct', keyCfg: discoveredKey, relayCfg: null };
  const hasExplicitRelayEnv = Object.prototype.hasOwnProperty.call(env, 'DOT_APNS_RELAY_URL');
  if (!hasExplicitRelayEnv) {
    return {
      mode: 'relay',
      keyCfg: null,
      relayCfg: { url: DEFAULT_PUBLIC_APNS_RELAY_URL, secret: env.DOT_APNS_RELAY_SECRET?.trim() || '' },
    };
  }
  return { mode: 'unconfigured', keyCfg: null, relayCfg: null };
}

export function getApnsDeliveryStatus({ devices = [], env = process.env } = {}) {
  const list = Array.isArray(devices) ? devices : [];
  const registeredDeviceCount = list.filter(
    (d) => d && (!d.platform || d.platform === 'ios') && typeof d.token === 'string' && /^[a-f0-9]{64,256}$/i.test(d.token),
  ).length;
  const liveActivityTokenCount = list.filter(
    (d) => d && (!d.platform || d.platform === 'ios') && typeof d.liveActivityPushToStartToken === 'string' && /^[a-f0-9]{64,256}$/i.test(d.liveActivityPushToStartToken),
  ).length;
  const widgetTokenCount = list.filter(
    (d) => d && (!d.platform || d.platform === 'ios') && typeof d.widgetPushToken === 'string' && /^[a-f0-9]{64,256}$/i.test(d.widgetPushToken),
  ).length;
  const { mode } = resolveApnsTransport(env);
  const configured = mode !== 'unconfigured';
  return {
    configured,
    mode,
    registeredDeviceCount,
    liveActivityTokenCount,
    widgetTokenCount,
    apnsReady: configured && registeredDeviceCount > 0,
    liveActivityReady: configured && liveActivityTokenCount > 0,
  };
}

async function sendViaApnsRelay({
  relayCfg,
  pushType,
  environment,
  deviceToken,
  topic,
  priority,
  collapseId = null,
  payload,
  fetchImpl = globalThis.fetch,
}) {
  const headers = { 'Content-Type': 'application/json' };
  if (relayCfg.secret) {
    headers.Authorization = `Bearer ${relayCfg.secret}`;
  }
  const resp = await fetchImpl(`${relayCfg.url}/v1/apns/send`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      pushType,
      environment,
      deviceToken,
      topic,
      priority: Number(priority || 10),
      ...(typeof collapseId === 'string' && collapseId.trim() ? { collapseId: collapseId.trim().slice(0, 64) } : {}),
      payload: typeof payload === 'string' ? JSON.parse(payload) : payload,
    }),
    signal: AbortSignal.timeout(8000),
  });
  let body = null;
  try {
    body = await resp.json();
  } catch {
    body = null;
  }
  const apnsStatus = Number(body?.apnsStatus || resp.status || 0);
  return {
    status: apnsStatus,
    stale: body?.stale === true || apnsStatus === 410 || apnsStatus === 400,
  };
}

// Helper functions moved above getApnsDeliveryStatus for transport resolution.

function signApnsJwt({ keyPath, keyId, teamId }, nowSec = Math.floor(Date.now() / 1000)) {
  if (cachedJwt.token && cachedJwt.keyId === keyId && cachedJwt.teamId === teamId && nowSec - cachedJwt.issuedAt < 2700) {
    return cachedJwt.token;
  }
  const privateKey = fs.readFileSync(keyPath, 'utf8');
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = base64Url(JSON.stringify({ iss: teamId, iat: nowSec }));
  const unsigned = `${header}.${claims}`;
  const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const token = `${unsigned}.${sig.toString('base64url')}`;
  cachedJwt = { token, issuedAt: nowSec, keyId, teamId };
  return token;
}

export function buildApnsNotificationPayload({
  title = 'DSH Dot',
  body = '',
  deepLink = 'dotmobile://chat',
  category = null,
  mutableContent = false,
  interruptionLevel = null,
  threadId = null,
  extra = null,
  privacyMode = 'standard',
} = {}) {
  const genericOnly = privacyMode === 'generic';
  const kind = String(extra?.kind || '').trim();
  const effectiveTitle = genericOnly
    ? 'DSH Dot'
    : String(title || 'DSH Dot').slice(0, 64);
  const effectiveBody = genericOnly
    ? (kind === 'approval'
      ? '有一项操作等待你的确认'
      : (kind === 'proactive' ? '你有一条新的参谋简报' : '你有一条新消息，打开查看'))
    : String(body || '').slice(0, 240);
  const aps = {
    alert: {
      title: effectiveTitle,
      body: effectiveBody,
    },
    sound: 'default',
  };
  if (typeof category === 'string' && category.trim()) {
    aps.category = category.trim().slice(0, 48);
  }
  if (mutableContent && !genericOnly) {
    aps['mutable-content'] = 1;
  }
  if (interruptionLevel === 'time-sensitive' || interruptionLevel === 'active' || interruptionLevel === 'passive') {
    aps['interruption-level'] = interruptionLevel;
  }
  if (typeof threadId === 'string' && threadId.trim()) {
    aps['thread-id'] = threadId.trim().slice(0, 64);
  }

  const root = { aps, deepLink };
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) {
    const safeExtra = {};
    if (genericOnly) {
      for (const k of ['kind', 'actionId', 'messageId', 'dossierId', 'privacyScope', 'riskLevel']) {
        const v = extra[k];
        if (typeof v === 'string' && v.trim()) safeExtra[k] = v.slice(0, 120);
      }
      safeExtra.genericPrivacy = true;
    } else {
      for (const [k, v] of Object.entries(extra)) {
        if (k === 'aps' || k === 'deepLink' || v === undefined || v === null) continue;
        if (k === 'fields' && Array.isArray(v)) {
          safeExtra.fields = v
            .filter((f) => f && typeof f === 'object')
            .slice(0, 5)
            .map((f) => ({
              label: String(f.label || '').slice(0, 24),
              value: String(f.value || '').slice(0, 120),
            }));
        } else if (k === 'bodyPreview' && typeof v === 'string') {
          safeExtra.bodyPreview = v.slice(0, 600);
        } else if (typeof v === 'string') {
          safeExtra[k] = v.slice(0, 200);
        } else if (typeof v === 'number' || typeof v === 'boolean') {
          safeExtra[k] = v;
        }
      }
    }
    Object.assign(root, safeExtra);
  }
  return JSON.stringify(root);
}

async function defaultSendHttp2Push({ host, path: reqPath, headers, payload }) {
  return await new Promise((resolve, reject) => {
    const client = http2.connect(host);
    client.once('error', (err) => {
      try { client.close(); } catch {}
      reject(err);
    });
    const req = client.request({
      ':method': 'POST',
      ':path': reqPath,
      ...headers,
    });
    req.setTimeout(8000, () => {
      req.close();
      try { client.close(); } catch {}
      reject(new Error('APNs timeout'));
    });
    let respStatus = 0;
    req.on('response', (respHeaders) => {
      respStatus = Number(respHeaders[':status'] || 0);
    });
    req.on('end', () => {
      try { client.close(); } catch {}
      resolve(respStatus);
    });
    req.on('error', (err) => {
      try { client.close(); } catch {}
      reject(err);
    });
    req.end(payload);
  });
}

async function dispatchApnsTargets({
  targets,
  tokenField,
  pushType,
  topicSuffix = '',
  priority = '10',
  collapseId = null,
  payload,
  env = process.env,
  requestImpl = null,
  fetchImpl = globalThis.fetch,
  unconfiguredExtra = {},
}) {
  const { keyCfg, relayCfg } = typeof requestImpl === 'function'
    ? {
        keyCfg: findExplicitApnsKeyConfig(env) || findAutoDiscoveredApnsKeyConfig(env) || {
          keyPath: null,
          keyId: 'test',
          teamId: DEFAULT_TEAM_ID,
          bundleId: env.DOT_APNS_BUNDLE_ID?.trim() || DEFAULT_BUNDLE_ID,
        },
        relayCfg: null,
      }
    : resolveApnsTransport(env);
  if (!keyCfg && !relayCfg) {
    return { ok: false, skipped: 'apns_key_unconfigured', sent: 0, staleTokens: [], ...unconfiguredExtra };
  }

  const bundleId = keyCfg?.bundleId || env.DOT_APNS_BUNDLE_ID?.trim() || DEFAULT_BUNDLE_ID;
  const topic = topicSuffix ? `${bundleId}.${topicSuffix}` : bundleId;
  const cleanCollapseId = typeof collapseId === 'string' && collapseId.trim()
    ? collapseId.trim().slice(0, 64)
    : null;

  let jwt = 'test-jwt';
  if (keyCfg && typeof requestImpl !== 'function') {
    try {
      jwt = signApnsJwt(keyCfg);
    } catch (err) {
      return { ok: false, skipped: 'apns_sign_failed', error: String(err?.message || err), sent: 0, staleTokens: [], ...unconfiguredExtra };
    }
  }

  const sender = typeof requestImpl === 'function' ? requestImpl : defaultSendHttp2Push;
  let sent = 0;
  const staleTokens = [];
  for (const device of targets.slice(0, 8)) {
    const devEnv = device.environment === 'sandbox' || device.environment === 'development'
      ? 'sandbox'
      : 'production';
    const token = device[tokenField];
    try {
      let status = 0;
      let stale = false;
      if (keyCfg || typeof requestImpl === 'function') {
        const host = devEnv === 'sandbox' ? APNS_SANDBOX_HOST : APNS_PROD_HOST;
        status = await sender({
          host,
          path: `/3/device/${token}`,
          headers: {
            authorization: `bearer ${jwt}`,
            'apns-topic': topic,
            'apns-push-type': pushType,
            'apns-priority': priority,
            ...(cleanCollapseId ? { 'apns-collapse-id': cleanCollapseId } : {}),
          },
          payload,
        });
        stale = status === 410 || status === 400;
      } else {
        const relayOut = await sendViaApnsRelay({
          relayCfg,
          pushType,
          environment: devEnv,
          deviceToken: token,
          topic,
          priority,
          collapseId: cleanCollapseId,
          payload,
          fetchImpl,
        });
        status = relayOut.status;
        stale = relayOut.stale;
      }
      if (status >= 200 && status < 300) sent += 1;
      else if (stale) staleTokens.push(token);
    } catch {
      // Ignore transient APNs failure for one device
    }
  }
  return { ok: sent > 0, sent, staleTokens };
}

export async function sendApnsNotification({
  devices = [],
  title = 'DSH Dot',
  body = '',
  deepLink = 'dotmobile://chat',
  category = null,
  mutableContent = false,
  interruptionLevel = null,
  threadId = null,
  collapseId = null,
  extra = null,
  privacyMode = null,
  env = process.env,
  requestImpl = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const validDevices = (Array.isArray(devices) ? devices : []).filter(
    (d) => d && typeof d.token === 'string' && /^[a-f0-9]{64,256}$/i.test(d.token),
  );
  if (validDevices.length === 0) return { ok: false, skipped: 'no_registered_devices', sent: 0 };

  const effectivePrivacyMode = privacyMode
    || (String(env?.DOT_APNS_PRIVACY_MODE || '').trim().toLowerCase() === 'generic' ? 'generic' : 'standard');

  const payload = buildApnsNotificationPayload({
    title,
    body,
    deepLink,
    category,
    mutableContent,
    interruptionLevel,
    threadId,
    extra,
    privacyMode: effectivePrivacyMode,
  });

  const out = await dispatchApnsTargets({
    targets: validDevices,
    tokenField: 'token',
    pushType: 'alert',
    priority: '10',
    collapseId,
    payload,
    env,
    requestImpl,
    fetchImpl,
  });
  return out.skipped
    ? { ok: false, skipped: out.skipped, ...(out.error ? { error: out.error } : {}), sent: 0 }
    : { ok: out.ok, sent: out.sent, staleTokens: out.staleTokens };
}

export async function sendWidgetKitPush({
  devices = [],
  env = process.env,
  requestImpl = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const targets = (Array.isArray(devices) ? devices : []).filter(
    (d) => d && typeof d.widgetPushToken === 'string' && /^[a-f0-9]{64,256}$/i.test(d.widgetPushToken),
  );
  if (targets.length === 0) return { ok: false, skipped: 'no_widget_push_tokens', sent: 0, staleWidgetTokens: [] };

  const out = await dispatchApnsTargets({
    targets,
    tokenField: 'widgetPushToken',
    pushType: 'widgets',
    topicSuffix: 'push-type.widgets',
    priority: '5',
    payload: JSON.stringify({ aps: { 'content-changed': true } }),
    env,
    requestImpl,
    fetchImpl,
    unconfiguredExtra: { staleWidgetTokens: [] },
  });
  return out.skipped
    ? { ok: false, skipped: out.skipped, ...(out.error ? { error: out.error } : {}), sent: 0, staleWidgetTokens: [] }
    : { ok: out.ok, sent: out.sent, staleWidgetTokens: out.staleTokens };
}

export async function sendLiveActivityPush({
  devices = [],
  event = 'start',
  attributesType = 'DotApprovalActivityAttributes',
  attributes = {},
  contentState = {},
  title = '待你拍板',
  body = '',
  env = process.env,
  requestImpl = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const targets = (Array.isArray(devices) ? devices : []).filter(
    (d) => d && typeof d.liveActivityPushToStartToken === 'string'
      && /^[a-f0-9]{64,256}$/i.test(d.liveActivityPushToStartToken),
  );
  if (targets.length === 0) return { ok: false, skipped: 'no_live_activity_tokens', sent: 0, staleLiveActivityTokens: [] };

  const nowSec = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    aps: {
      timestamp: nowSec,
      event: event === 'end' ? 'end' : (event === 'update' ? 'update' : 'start'),
      'attributes-type': attributesType,
      attributes,
      'content-state': contentState,
      alert: {
        title: String(title || 'DSH Dot').slice(0, 64),
        body: String(body || '').slice(0, 180),
      },
    },
  });

  const out = await dispatchApnsTargets({
    targets,
    tokenField: 'liveActivityPushToStartToken',
    pushType: 'liveactivity',
    topicSuffix: 'push-type.liveactivity',
    priority: '10',
    payload,
    env,
    requestImpl,
    fetchImpl,
    unconfiguredExtra: { staleLiveActivityTokens: [] },
  });
  return out.skipped
    ? { ok: false, skipped: out.skipped, ...(out.error ? { error: out.error } : {}), sent: 0, staleLiveActivityTokens: [] }
    : { ok: out.ok, sent: out.sent, staleLiveActivityTokens: out.staleTokens };
}
