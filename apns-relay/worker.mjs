/**
 * Stateless APNs Relay for Cloudflare Workers.
 * Holds zero user data, logs zero notification payloads, and forwards
 * ephemeral push signals from local dot-mobile-bridge / dot-iphone-mcp
 * instances to Apple APNs.
 */

const APNS_PROD_HOST = 'https://api.push.apple.com';
const APNS_SANDBOX_HOST = 'https://api.sandbox.push.apple.com';
const ALLOWED_PUSH_TYPES = new Set(['alert', 'liveactivity', 'widgets']);
const MAX_BODY_BYTES = 16 * 1024;
const WINDOW_MS = 60 * 1000;
const DEFAULT_IP_LIMIT = 60;
const DEFAULT_TOKEN_LIMIT = 30;
const MAX_BUCKET_ENTRIES = 2000;

let cachedJwt = { token: '', issuedAt: 0, keyId: '', teamId: '' };
const ipBuckets = new Map();
const tokenBuckets = new Map();

function base64UrlEncode(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function pemToArrayBuffer(pem) {
  const clean = String(pem || '')
    .replace(/-----[^-]+-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function signApnsJwt({ keyPem, keyId, teamId }) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (cachedJwt.token && cachedJwt.keyId === keyId && cachedJwt.teamId === teamId && nowSec - cachedJwt.issuedAt < 2700) {
    return cachedJwt.token;
  }
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(keyPem),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const enc = new TextEncoder();
  const header = base64UrlEncode(enc.encode(JSON.stringify({ alg: 'ES256', kid: keyId })));
  const claims = base64UrlEncode(enc.encode(JSON.stringify({ iss: teamId, iat: nowSec })));
  const unsigned = `${header}.${claims}`;
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    cryptoKey,
    enc.encode(unsigned),
  );
  const token = `${unsigned}.${base64UrlEncode(sig)}`;
  cachedJwt = { token, issuedAt: nowSec, keyId, teamId };
  return token;
}

function pruneBucketsIfNeeded(buckets, now) {
  if (buckets.size <= MAX_BUCKET_ENTRIES) {
    return;
  }
  const cutoff = now - WINDOW_MS;
  for (const [key, timestamps] of buckets.entries()) {
    const active = timestamps.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      buckets.delete(key);
    } else {
      buckets.set(key, active);
    }
  }
}

function checkRateLimit(buckets, key, maxRequests, now = Date.now()) {
  if (!key || maxRequests <= 0) {
    return { allowed: true, retryAfterSec: 0 };
  }
  pruneBucketsIfNeeded(buckets, now);
  const cutoff = now - WINDOW_MS;
  const existing = buckets.get(key) || [];
  const active = existing.filter((ts) => ts > cutoff);
  if (active.length >= maxRequests) {
    const oldest = active[0];
    const retryAfterSec = Math.max(1, Math.ceil((oldest + WINDOW_MS - now) / 1000));
    buckets.set(key, active);
    return { allowed: false, retryAfterSec };
  }
  active.push(now);
  buckets.set(key, active);
  return { allowed: true, retryAfterSec: 0 };
}

function parseLimit(raw, fallback) {
  const n = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function jsonResponse(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const forceProduction = String(env.APNS_FORCE_PRODUCTION || '').trim() === '1';

    if (request.method === 'GET' && url.pathname === '/health') {
      return jsonResponse(200, {
        ok: true,
        service: 'dot-apns-relay',
        configured: Boolean(env.APNS_KEY_P8 && env.APNS_KEY_ID && env.APNS_TEAM_ID),
        forceProduction,
      });
    }
    if (request.method !== 'POST' || url.pathname !== '/v1/apns/send') {
      return jsonResponse(404, { ok: false, error: 'Not Found' });
    }
    if (env.RELAY_SHARED_SECRET) {
      const auth = request.headers.get('authorization') || '';
      if (auth !== `Bearer ${env.RELAY_SHARED_SECRET}`) {
        return jsonResponse(401, { ok: false, error: 'Unauthorized' });
      }
    }
    if (!env.APNS_KEY_P8 || !env.APNS_KEY_ID || !env.APNS_TEAM_ID) {
      return jsonResponse(503, { ok: false, error: 'APNs relay secrets unconfigured' });
    }

    const now = Date.now();
    const clientIp = (request.headers.get('cf-connecting-ip') || 'unknown').trim();
    const ipCheck = checkRateLimit(
      ipBuckets,
      clientIp,
      parseLimit(env.RATE_LIMIT_PER_IP_PER_MIN, DEFAULT_IP_LIMIT),
      now,
    );
    if (!ipCheck.allowed) {
      return jsonResponse(
        429,
        { ok: false, error: 'Rate limit exceeded (IP)' },
        { 'Retry-After': String(ipCheck.retryAfterSec) },
      );
    }

    const contentLengthHeader = request.headers.get('content-length');
    if (contentLengthHeader && Number.parseInt(contentLengthHeader, 10) > MAX_BODY_BYTES) {
      return jsonResponse(413, { ok: false, error: 'Payload exceeds 16KB limit' });
    }

    let rawText;
    try {
      rawText = await request.text();
    } catch {
      return jsonResponse(400, { ok: false, error: 'Unable to read request body' });
    }
    if (new TextEncoder().encode(rawText).length > MAX_BODY_BYTES) {
      return jsonResponse(413, { ok: false, error: 'Payload exceeds 16KB limit' });
    }

    let body;
    try {
      body = JSON.parse(rawText);
    } catch {
      return jsonResponse(400, { ok: false, error: 'Invalid JSON' });
    }

    const pushType = String(body?.pushType || '').trim();
    const deviceToken = String(body?.deviceToken || '').trim().toLowerCase();
    const requestedEnv = body?.environment === 'sandbox' || body?.environment === 'development'
      ? 'sandbox'
      : 'production';
    const environment = forceProduction ? 'production' : requestedEnv;

    if (!ALLOWED_PUSH_TYPES.has(pushType)) {
      return jsonResponse(400, { ok: false, error: 'Unsupported pushType' });
    }
    if (!/^[a-f0-9]{64,256}$/.test(deviceToken)) {
      return jsonResponse(400, { ok: false, error: 'Invalid deviceToken' });
    }
    if (!body?.payload || typeof body.payload !== 'object' || Array.isArray(body.payload)) {
      return jsonResponse(400, { ok: false, error: 'Invalid payload object' });
    }

    const tokenCheck = checkRateLimit(
      tokenBuckets,
      deviceToken,
      parseLimit(env.RATE_LIMIT_PER_TOKEN_PER_MIN, DEFAULT_TOKEN_LIMIT),
      now,
    );
    if (!tokenCheck.allowed) {
      return jsonResponse(
        429,
        { ok: false, error: 'Rate limit exceeded (deviceToken)' },
        { 'Retry-After': String(tokenCheck.retryAfterSec) },
      );
    }

    const bundleId = String(env.APNS_BUNDLE_ID || 'com.linfengli.dot.mobile').trim();
    const topic = pushType === 'liveactivity'
      ? `${bundleId}.push-type.liveactivity`
      : (pushType === 'widgets' ? `${bundleId}.push-type.widgets` : bundleId);
    const priority = pushType === 'widgets' ? '5' : '10';
    const host = environment === 'sandbox' ? APNS_SANDBOX_HOST : APNS_PROD_HOST;
    const jwt = await signApnsJwt({
      keyPem: env.APNS_KEY_P8,
      keyId: env.APNS_KEY_ID,
      teamId: env.APNS_TEAM_ID,
    });

    const collapseId = typeof body?.collapseId === 'string' && body.collapseId.trim()
      ? body.collapseId.trim().slice(0, 64)
      : null;

    const apnsResp = await fetch(`${host}/3/device/${deviceToken}`, {
      method: 'POST',
      headers: {
        authorization: `bearer ${jwt}`,
        'apns-topic': topic,
        'apns-push-type': pushType,
        'apns-priority': priority,
        ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
        'content-type': 'application/json',
      },
      body: JSON.stringify(body.payload),
    });

    const apnsStatus = apnsResp.status;
    let apnsReason = '';
    if (apnsStatus < 200 || apnsStatus >= 300) {
      try {
        const errJson = await apnsResp.json();
        if (typeof errJson?.reason === 'string') {
          apnsReason = errJson.reason;
        }
      } catch {
        // Ignore non-JSON error responses from APNs.
      }
    }

    return jsonResponse(apnsStatus >= 200 && apnsStatus < 300 ? 200 : 502, {
      ok: apnsStatus >= 200 && apnsStatus < 300,
      apnsStatus,
      ...(apnsReason ? { apnsReason } : {}),
      stale: apnsStatus === 410 || apnsStatus === 400,
    });
  },
};
