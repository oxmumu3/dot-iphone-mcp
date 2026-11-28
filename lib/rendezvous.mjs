import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const RENDEZVOUS_BASE_URL = 'https://ntfy.sh';
export const PAIR_PBKDF2_ITERATIONS = 100_000;

function isLoopbackHttpProxyUrl(val) {
  return typeof val === 'string' && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/i.test(val.trim());
}

export function discoverReadOnlyLoopbackProxies() {
  const candidates = [];
  const envVal =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy;
  if (isLoopbackHttpProxyUrl(envVal)) {
    candidates.push(envVal.trim().replace(/\/+$/, ''));
  }

  try {
    const psOut = execFileSync('/bin/ps', ['-axo', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 2000,
    });
    for (const line of psOut.split('\n')) {
      if (!line.includes('Antigravity 日本出口.app/Contents/Helpers/mihomo')) continue;
      const m = line.trim().match(/^(\d+)\s+/);
      if (!m) continue;
      try {
        const lsofOut = execFileSync(
          '/usr/sbin/lsof',
          ['-nP', '-a', '-p', m[1], '-iTCP', '-sTCP:LISTEN'],
          { encoding: 'utf8', timeout: 2000 }
        );
        const portMatch = lsofOut.match(/127\.0\.0\.1:(\d+)\s+\(LISTEN\)/);
        if (portMatch) {
          candidates.push(`http://127.0.0.1:${portMatch[1]}`);
        }
      } catch {
        // Ignore single pid lookup error
      }
    }
  } catch {
    // Ignore ps lookup error
  }

  candidates.push('http://127.0.0.1:7890', 'http://127.0.0.1:7897', 'http://127.0.0.1:1087');
  return [...new Set(candidates)];
}

export async function postTextWithProxyFallback(
  url,
  headers,
  body,
  { fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}
) {
  let directError = null;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) {
      return { ok: true, status: res.status, via: 'direct' };
    }
    if (res.status === 429 || fetchImpl !== globalThis.fetch) {
      return { ok: false, status: res.status, via: 'direct' };
    }
    directError = new Error(`HTTP ${res.status}`);
  } catch (err) {
    directError = err;
    if (fetchImpl !== globalThis.fetch) {
      return { ok: false, error: err?.message || String(err), via: 'direct' };
    }
  }

  const proxies = discoverReadOnlyLoopbackProxies();
  const headerFlags = [];
  for (const [k, v] of Object.entries(headers || {})) {
    headerFlags.push('-H', `${k}: ${v}`);
  }

  for (const proxyUrl of proxies) {
    try {
      const { stdout } = await execFileAsync(
        '/usr/bin/curl',
        [
          '-x',
          proxyUrl,
          '-sS',
          '-m',
          '6',
          '-o',
          '/dev/null',
          '-w',
          '%{http_code}',
          '-X',
          'POST',
          ...headerFlags,
          '--data-binary',
          body,
          url,
        ],
        { timeout: 8000 }
      );
      const status = Number(String(stdout || '').trim());
      if (status >= 200 && status < 300) {
        return { ok: true, status, via: 'local-proxy', proxyUrl };
      }
      if (status === 429) {
        return { ok: false, status: 429, via: 'local-proxy', proxyUrl };
      }
    } catch {
      // Try next proxy candidate
    }
  }

  return {
    ok: false,
    error: directError?.message || String(directError || 'Failed to publish beacon'),
  };
}

function sha256(input) {
  return crypto.createHash('sha256').update(input).digest();
}

function base64UrlEncode(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function base64UrlDecode(str) {
  const padded = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

/**
 * Derives permanent post-pairing auto-healing Rendezvous topic and AES-256-GCM key
 * from the 256-bit bearerTokenHex. Must match DotRendezvousCrypto.swift byte-for-byte.
 */
export function deriveRendezvousMaterial(bearerTokenHex) {
  const cleanHex = String(bearerTokenHex || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanHex)) {
    throw new Error('Invalid 256-bit bearerTokenHex for Rendezvous derivation');
  }
  const ikm = Buffer.from(cleanHex, 'hex');
  const topicSalt = sha256('dot-mobile-rendezvous-topic-v1');
  const topicBytes = Buffer.from(
    crypto.hkdfSync('sha256', ikm, topicSalt, Buffer.from('ntfy-topic', 'utf8'), 16)
  );
  const topic = `dotmb1-${topicBytes.toString('hex')}`;

  const keySalt = sha256('dot-mobile-rendezvous-aead-v1');
  const key = Buffer.from(
    crypto.hkdfSync('sha256', ikm, keySalt, Buffer.from('aes-256-gcm-key', 'utf8'), 32)
  );
  return { topic, key };
}

export function sealEndpointPayload(payloadObj, bearerTokenHex) {
  const { key } = deriveRendezvousMaterial(bearerTokenHex);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `dotbox1:${base64UrlEncode(Buffer.concat([nonce, ciphertext, tag]))}`;
}

export function openEndpointPayload(envelope, bearerTokenHex) {
  const text = String(envelope || '').trim();
  if (!text.startsWith('dotbox1:')) {
    throw new Error('Unsupported Rendezvous envelope prefix');
  }
  const raw = base64UrlDecode(text.slice('dotbox1:'.length));
  if (raw.length < 12 + 16 + 2) {
    throw new Error('Truncated dotbox1 envelope');
  }
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const { key } = deriveRendezvousMaterial(bearerTokenHex);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

/**
 * Derives 5G first-time 6-digit PIN pairing topic & PBKDF2-HMAC-SHA256 (100,000 iter) key.
 * Allows an iPhone on cellular (5G) to resolve the Mac's current Quick Tunnel URL from just
 * the 6-digit code, then exchange the PIN over HTTPS for the permanent 256-bit bearer token.
 * Must match DotRendezvousCrypto.swift byte-for-byte.
 */
export function derivePinBootstrapMaterial(pin) {
  const normalizedPin = String(pin || '').trim();
  if (!/^\d{6}$/.test(normalizedPin)) {
    throw new Error('Pairing PIN must be exactly 6 digits');
  }
  const topicMac = crypto
    .createHmac('sha256', 'dot-mobile-pair-topic-v1')
    .update(normalizedPin, 'utf8')
    .digest('hex')
    .slice(0, 14);
  const topic = `dotpair1-${topicMac}`;
  const salt = Buffer.from(`dot-mobile-pair-aead-salt-v1:${topic}`, 'utf8');
  const key = crypto.pbkdf2Sync(
    Buffer.from(normalizedPin, 'utf8'),
    salt,
    PAIR_PBKDF2_ITERATIONS,
    32,
    'sha256'
  );
  return { topic, key };
}

export function sealPinBootstrapPayload(payloadObj, pin) {
  const { key } = derivePinBootstrapMaterial(pin);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `dotpair1:${base64UrlEncode(Buffer.concat([nonce, ciphertext, tag]))}`;
}

export function openPinBootstrapPayload(envelope, pin) {
  const text = String(envelope || '').trim();
  if (!text.startsWith('dotpair1:')) {
    throw new Error('Unsupported PIN bootstrap envelope prefix');
  }
  const raw = base64UrlDecode(text.slice('dotpair1:'.length));
  if (raw.length < 12 + 16 + 2) {
    throw new Error('Truncated dotpair1 envelope');
  }
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(12, raw.length - 16);
  const { key } = derivePinBootstrapMaterial(pin);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

export async function publishRendezvousBeacon({
  bearerTokenHex,
  lanUrl,
  remoteUrl,
  deviceName,
  port,
  baseUrl = RENDEZVOUS_BASE_URL,
  fetchImpl = globalThis.fetch,
}) {
  if (
    process.env.DOT_MOBILE_DISABLE_RENDEZVOUS === '1' ||
    typeof fetchImpl !== 'function' ||
    (!lanUrl && !remoteUrl)
  ) {
    return { ok: false, skipped: true };
  }
  const { topic } = deriveRendezvousMaterial(bearerTokenHex);
  const sealed = sealEndpointPayload(
    {
      v: 1,
      lanUrl: lanUrl || null,
      remoteUrl: remoteUrl || null,
      deviceName: deviceName || 'Mac',
      port: Number(port || 58471),
      publishedAt: new Date().toISOString(),
    },
    bearerTokenHex
  );
  const postRes = await postTextWithProxyFallback(
    `${baseUrl.replace(/\/$/, '')}/${topic}`,
    {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Title': 'dot-endpoint',
      'X-Cache': 'yes',
    },
    sealed,
    { fetchImpl, timeoutMs: 8000 }
  );
  return { ...postRes, topic };
}

export async function publishPinBootstrapBeacon({
  pin,
  expiresAt,
  lanUrl,
  remoteUrl,
  deviceName,
  baseUrl = RENDEZVOUS_BASE_URL,
  fetchImpl = globalThis.fetch,
}) {
  if (process.env.DOT_MOBILE_DISABLE_RENDEZVOUS === '1' || typeof fetchImpl !== 'function') {
    return { ok: false, skipped: true };
  }
  const { topic } = derivePinBootstrapMaterial(pin);
  const sealed = sealPinBootstrapPayload(
    {
      v: 1,
      lanUrl: lanUrl || null,
      remoteUrl: remoteUrl || null,
      deviceName: deviceName || 'Mac',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(expiresAt || Date.now() + 600_000).toISOString(),
    },
    pin
  );
  const postRes = await postTextWithProxyFallback(
    `${baseUrl.replace(/\/$/, '')}/${topic}`,
    {
      'Content-Type': 'text/plain; charset=utf-8',
      'X-Title': 'dot-pair',
      'X-Cache': 'yes',
    },
    sealed,
    { fetchImpl, timeoutMs: 8000 }
  );
  return { ...postRes, topic };
}
