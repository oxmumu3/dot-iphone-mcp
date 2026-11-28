import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { discoverReadOnlyLoopbackProxies } from './rendezvous.mjs';

const execFileAsync = promisify(execFile);

const CLOUDFLARED_PATHS = [
  '/opt/homebrew/bin/cloudflared',
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
];

const CLOUDFLARED_RELEASE_BASE = 'https://github.com/cloudflare/cloudflared/releases/latest/download';

const EXCLUDED_TRYCLOUDFLARE_HOSTS = new Set(['api', 'www', 'update']);
const MIN_RECYCLE_COOLDOWN_MS = 60_000;
const EDGE_WARMUP_MS = 65_000;
const WATCHDOG_INTERVAL_MS = 45_000;

const ensureInFlightByDir = new Map();

export function getManagedCloudflaredPath(stateDir, platform = process.platform) {
  const baseDir = stateDir || process.env.DOT_MOBILE_STATE_DIR || path.join(os.homedir(), '.dsh', 'dot-mobile-bridge');
  const binName = platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  return path.join(baseDir, 'bin', binName);
}

export function resolveCloudflaredDownloadSpec(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch === 'arm64') {
    return {
      url: `${CLOUDFLARED_RELEASE_BASE}/cloudflared-darwin-arm64.tgz`,
      archive: 'tgz',
      binName: 'cloudflared',
    };
  }
  if (platform === 'darwin' && arch === 'x64') {
    return {
      url: `${CLOUDFLARED_RELEASE_BASE}/cloudflared-darwin-amd64.tgz`,
      archive: 'tgz',
      binName: 'cloudflared',
    };
  }
  if (platform === 'linux' && arch === 'x64') {
    return {
      url: `${CLOUDFLARED_RELEASE_BASE}/cloudflared-linux-amd64`,
      archive: 'raw',
      binName: 'cloudflared',
    };
  }
  if (platform === 'linux' && arch === 'arm64') {
    return {
      url: `${CLOUDFLARED_RELEASE_BASE}/cloudflared-linux-arm64`,
      archive: 'raw',
      binName: 'cloudflared',
    };
  }
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return {
      url: `${CLOUDFLARED_RELEASE_BASE}/cloudflared-windows-amd64.exe`,
      archive: 'raw',
      binName: 'cloudflared.exe',
    };
  }
  return null;
}

function findCloudflaredInPath() {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const out = execFileSync(cmd, ['cloudflared'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = String(out || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  } catch {
    // Not in PATH
  }
  return null;
}

export function findCloudflaredBinary(stateDir = null) {
  const override = String(process.env.DOT_CLOUDFLARED_BIN || '').trim();
  if (override && fs.existsSync(override)) return override;

  const managed = getManagedCloudflaredPath(stateDir);
  if (fs.existsSync(managed)) return managed;

  for (const p of CLOUDFLARED_PATHS) {
    if (fs.existsSync(p)) return p;
  }
  return findCloudflaredInPath();
}

async function downloadFileWithProxyFallback(url, destPath, { timeoutMs = 60_000 } = {}) {
  let directError = null;
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`);
    }
    const writer = fs.createWriteStream(destPath);
    await pipeline(Readable.fromWeb(res.body), writer);
    return { ok: true, via: 'direct' };
  } catch (err) {
    directError = err;
    try { fs.rmSync(destPath, { force: true }); } catch {}
  }

  if (process.platform !== 'win32' && fs.existsSync('/usr/bin/curl')) {
    for (const proxyUrl of discoverReadOnlyLoopbackProxies()) {
      try {
        await execFileAsync(
          '/usr/bin/curl',
          [
            '-fsSL',
            '-x',
            proxyUrl,
            '--connect-timeout',
            '8',
            '--max-time',
            String(Math.ceil(timeoutMs / 1000)),
            '-o',
            destPath,
            url,
          ],
          { timeout: timeoutMs + 5000 }
        );
        if (fs.existsSync(destPath) && fs.statSync(destPath).size > 1024) {
          return { ok: true, via: 'local-proxy', proxyUrl };
        }
      } catch {
        try { fs.rmSync(destPath, { force: true }); } catch {}
      }
    }
  }

  throw directError || new Error(`Failed to download ${url}`);
}

export async function ensureCloudflaredBinary({
  stateDir = null,
  logger = console,
  downloadImpl = null,
  skipExisting = false,
} = {}) {
  if (
    process.env.DOT_MOBILE_DISABLE_TUNNEL === '1'
    || process.env.DOT_MOBILE_DISABLE_CLOUDFLARED_AUTO_INSTALL === '1'
  ) {
    return { ok: false, skipped: 'disabled', binary: null };
  }

  if (!skipExisting) {
    const existing = findCloudflaredBinary(stateDir);
    if (existing) {
      return { ok: true, binary: existing, installed: false };
    }
  }

  const targetPath = getManagedCloudflaredPath(stateDir);
  if (ensureInFlightByDir.has(targetPath)) {
    return ensureInFlightByDir.get(targetPath);
  }

  const run = (async () => {
    const spec = resolveCloudflaredDownloadSpec();
    if (!spec) {
      return { ok: false, error: `Unsupported platform ${process.platform}/${process.arch}`, binary: null };
    }

    const binDir = path.dirname(targetPath);
    fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
    const tmpDir = path.join(binDir, `.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

    try {
      const downloadDest = path.join(tmpDir, spec.archive === 'tgz' ? 'cloudflared.tgz' : spec.binName);
      logger.log?.(`[dot-iphone-mcp] installing official cloudflared for 5G remote tunnel...`);
      if (typeof downloadImpl === 'function') {
        await downloadImpl(spec.url, downloadDest, spec);
      } else {
        await downloadFileWithProxyFallback(spec.url, downloadDest);
      }

      let candidatePath = downloadDest;
      if (spec.archive === 'tgz') {
        await execFileAsync('tar', ['-xzf', downloadDest, '-C', tmpDir], { timeout: 20_000 });
        candidatePath = path.join(tmpDir, spec.binName);
      }

      if (!fs.existsSync(candidatePath)) {
        throw new Error('Downloaded archive did not contain cloudflared binary');
      }
      if (process.platform !== 'win32') {
        fs.chmodSync(candidatePath, 0o755);
      }

      await execFileAsync(candidatePath, ['--version'], { timeout: 6000 });
      fs.renameSync(candidatePath, targetPath);
      logger.log?.(`[dot-iphone-mcp] cloudflared ready: ${targetPath}`);
      return { ok: true, binary: targetPath, installed: true };
    } catch (err) {
      const msg = err?.message || String(err);
      logger.warn?.(`[dot-iphone-mcp] cloudflared auto-install skipped (${msg}); LAN Wi-Fi pairing still works.`);
      return { ok: false, error: msg, binary: null };
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  })();

  ensureInFlightByDir.set(targetPath, run);
  try {
    return await run;
  } finally {
    ensureInFlightByDir.delete(targetPath);
  }
}

function extractTryCloudflareUrl(text) {
  const matches = String(text || '').match(/https:\/\/([a-z0-9-]+)\.trycloudflare\.com/gi) || [];
  for (const raw of matches) {
    const subMatch = raw.match(/^https:\/\/([a-z0-9-]+)\.trycloudflare\.com$/i);
    if (subMatch && !EXCLUDED_TRYCLOUDFLARE_HOSTS.has(subMatch[1].toLowerCase())) {
      return raw.toLowerCase();
    }
  }
  return null;
}

function httpsGetJsonDirect({ ip, servername, hostHeader, path: reqPath, headers = {}, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };

    const req = https.request(
      {
        host: ip,
        port: 443,
        path: reqPath,
        method: 'GET',
        ...(servername ? { servername } : {}),
        headers: {
          Host: hostHeader,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          done(resolve, { status: res.statusCode || 0, json, raw });
        });
        res.on('error', (err) => done(reject, err));
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Direct HTTPS timeout (${timeoutMs}ms)`));
    });
    req.on('error', (err) => done(reject, err));
    req.end();
  });
}

function extractIPv4Answers(dnsJson) {
  if (!dnsJson || dnsJson.Status !== 0 || !Array.isArray(dnsJson.Answer)) return [];
  const ips = [];
  for (const ans of dnsJson.Answer) {
    if (ans?.type === 1 && typeof ans?.data === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(ans.data.trim())) {
      ips.push(ans.data.trim());
    }
  }
  return ips;
}

/**
 * Resolve A records via public DoH endpoints directly by IP so macOS mDNSResponder
 * does not negative-cache NXDOMAIN for newly allocated trycloudflare subdomains.
 */
export async function resolveHostnameViaDoH(hostname) {
  const cleanHost = String(hostname || '').trim();
  if (!cleanHost) return [];

  const providers = [
    {
      ip: '223.5.5.5',
      servername: 'dns.alidns.com',
      hostHeader: '223.5.5.5',
      path: `/resolve?name=${encodeURIComponent(cleanHost)}&type=A`,
      headers: { Accept: 'application/dns-json' },
    },
    {
      ip: '1.1.1.1',
      servername: 'cloudflare-dns.com',
      hostHeader: 'cloudflare-dns.com',
      path: `/dns-query?name=${encodeURIComponent(cleanHost)}&type=A`,
      headers: { Accept: 'application/dns-json' },
    },
  ];

  for (const p of providers) {
    try {
      const res = await httpsGetJsonDirect({ ...p, timeoutMs: 4000 });
      if (res.status === 200) {
        const ips = extractIPv4Answers(res.json);
        if (ips.length > 0) return ips;
      }
    } catch {
      // Try next DoH provider
    }
  }
  return [];
}

/**
 * Verify external tunnel reachability and confirm /api/health belongs to dot-mobile-bridge.
 */
export async function probeDotTunnelHealth(
  url,
  { timeoutMs = 6000, expectedFingerprint = '', allowProxyFallback = true } = {}
) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { healthy: false, status: 0, dnsReady: false };
  }
  const cleanUrl = String(url).replace(/\/+$/, '');

  const isValidHealthPayload = (json) =>
    json?.ok === true &&
    json?.app === 'dot-mobile-bridge' &&
    (!expectedFingerprint || json?.fingerprint === expectedFingerprint);

  const probeViaLocalProxy = async () => {
    if (!allowProxyFallback || process.env.DOT_MOBILE_DISABLE_PROXY_FALLBACK === '1') {
      return null;
    }
    for (const proxyUrl of discoverReadOnlyLoopbackProxies()) {
      try {
        const { stdout } = await execFileAsync(
          '/usr/bin/curl',
          ['-x', proxyUrl, '-sS', '-m', '6', '-w', '\n%{http_code}', `${cleanUrl}/api/health`],
          { timeout: 8000 }
        );
        const lines = String(stdout || '').trimEnd().split('\n');
        const status = Number(lines.pop() || 0);
        const rawBody = lines.join('\n');
        let json = null;
        try {
          json = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          json = null;
        }
        if (status === 200 && isValidHealthPayload(json)) {
          return { healthy: true, status: 200, dnsReady: true, via: 'local-proxy' };
        }
        if (status >= 400) {
          return { healthy: false, status, dnsReady: true, via: 'local-proxy' };
        }
      } catch {
        // Try next proxy candidate
      }
    }
    return null;
  };

  const ips = await resolveHostnameViaDoH(parsed.hostname);
  if (ips.length > 0) {
    for (const ip of ips.slice(0, 2)) {
      try {
        const direct = await httpsGetJsonDirect({
          ip,
          servername: parsed.hostname,
          hostHeader: parsed.host,
          path: '/api/health',
          timeoutMs,
        });
        if (direct.status === 200 && isValidHealthPayload(direct.json)) {
          return { healthy: true, status: 200, dnsReady: true };
        }
        if (direct.status >= 500) {
          return { healthy: false, status: direct.status, dnsReady: true };
        }
        return { healthy: false, status: direct.status, dnsReady: true };
      } catch {
        // Try next resolved IP
      }
    }
    const proxied = await probeViaLocalProxy();
    if (proxied) return proxied;
    return { healthy: false, status: 0, dnsReady: true };
  }

  if (parsed.hostname.endsWith('.trycloudflare.com')) {
    return { healthy: false, status: 0, dnsReady: false };
  }

  try {
    const res = await fetch(`${cleanUrl}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      return { healthy: false, status: res.status, dnsReady: true };
    }
    const json = await res.json();
    return { healthy: isValidHealthPayload(json), status: 200, dnsReady: true };
  } catch {
    const proxied = await probeViaLocalProxy();
    if (proxied) return proxied;
    return { healthy: false, status: 0, dnsReady: true };
  }
}

async function isLocalBridgeHealthy(localPort, expectedFingerprint = '') {
  try {
    const res = await fetch(`http://127.0.0.1:${localPort}/api/health`, {
      signal: AbortSignal.timeout(2500),
    });
    if (res.status !== 200) return false;
    const json = await res.json();
    return (
      json?.ok === true &&
      json?.app === 'dot-mobile-bridge' &&
      (!expectedFingerprint || json?.fingerprint === expectedFingerprint)
    );
  } catch {
    return false;
  }
}

async function hasOutboundInternet() {
  try {
    const res = await httpsGetJsonDirect({
      ip: '223.5.5.5',
      servername: 'dns.alidns.com',
      hostHeader: '223.5.5.5',
      path: '/resolve?name=cloudflare.com&type=A',
      headers: { Accept: 'application/dns-json' },
      timeoutMs: 3500,
    });
    if (res.status === 200) return true;
  } catch {
    // Fallback below
  }
  try {
    await fetch('https://cloudflare.com/cdn-cgi/trace', {
      method: 'HEAD',
      signal: AbortSignal.timeout(4000),
    });
    return true;
  } catch {
    return false;
  }
}

export function startQuickTunnel({
  localPort,
  stateDir = null,
  binary = null,
  expectedFingerprint = '',
  onUrl,
  logger = console,
}) {
  if (process.env.DOT_MOBILE_DISABLE_TUNNEL === '1') {
    return {
      active: false,
      getUrl: () => null,
      isVerified: () => false,
      checkNow: async () => ({ healthy: false, skipped: true }),
      stop() {},
    };
  }
  const bin = binary || findCloudflaredBinary(stateDir);
  if (!bin) {
    return {
      active: false,
      getUrl: () => null,
      isVerified: () => false,
      checkNow: async () => ({ healthy: false, skipped: true }),
      stop() {},
    };
  }

  let stopped = false;
  let generation = 0;
  let child = null;
  let currentUrl = null;
  let verified = false;
  let urlActivatedAtMs = 0;
  let lastRecycleAtMs = 0;
  let consecutiveFailures = 0;
  let retryDelayMs = 2500;
  let retryTimer = null;
  let verifyTimer = null;
  let watchdogTimer = null;
  let checkInFlight = null;

  const clearVerifyTimer = () => {
    if (verifyTimer) {
      clearTimeout(verifyTimer);
      verifyTimer = null;
    }
  };

  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const notifyUrl = (url, meta) => {
    if (typeof onUrl !== 'function') return;
    try {
      onUrl(url, meta);
    } catch (err) {
      logger.error?.('[tunnel] onUrl callback error:', err?.message || err);
    }
  };

  const scheduleEdgeVerification = (expectedUrl, spawnedChild, expectedGen, attempt = 0) => {
    clearVerifyTimer();
    if (
      stopped ||
      generation !== expectedGen ||
      currentUrl !== expectedUrl ||
      child !== spawnedChild ||
      attempt >= 12
    ) {
      return;
    }
    const delayMs = attempt === 0 ? 2500 : 2000;
    verifyTimer = setTimeout(async () => {
      verifyTimer = null;
      if (stopped || generation !== expectedGen || currentUrl !== expectedUrl || child !== spawnedChild) {
        return;
      }
      try {
        const probe = await probeDotTunnelHealth(expectedUrl, {
          timeoutMs: 6000,
          expectedFingerprint,
        });
        if (stopped || generation !== expectedGen || currentUrl !== expectedUrl || child !== spawnedChild) {
          return;
        }
        if (probe.healthy) {
          verified = true;
          consecutiveFailures = 0;
          notifyUrl(expectedUrl, { verified: true, generation: expectedGen });
          return;
        }
      } catch {
        // Retry below
      }
      scheduleEdgeVerification(expectedUrl, spawnedChild, expectedGen, attempt + 1);
    }, delayMs);
    verifyTimer.unref?.();
  };

  const launch = () => {
    if (stopped) return;
    clearRetryTimer();
    clearVerifyTimer();
    generation += 1;
    const spawnGen = generation;
    verified = false;
    consecutiveFailures = 0;

    const spawnedChild = spawn(
      bin,
      [
        'tunnel',
        '--url',
        `http://127.0.0.1:${localPort}`,
        '--protocol',
        'http2',
        '--no-autoupdate',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    child = spawnedChild;

    const stderrTail = [];
    const recordStderr = (chunk) => {
      for (const rawLine of String(chunk || '').split(/\r?\n/)) {
        const clean = rawLine.trim();
        if (clean) {
          stderrTail.push(clean);
          if (stderrTail.length > 3) stderrTail.shift();
        }
      }
    };

    const parseChunk = (chunk, isStderr = false) => {
      if (isStderr) recordStderr(chunk);
      if (stopped || generation !== spawnGen || child !== spawnedChild) return;
      const found = extractTryCloudflareUrl(chunk);
      if (found && found !== currentUrl) {
        currentUrl = found;
        verified = false;
        urlActivatedAtMs = Date.now();
        consecutiveFailures = 0;
        retryDelayMs = 2500;
        notifyUrl(currentUrl, { verified: false, generation: spawnGen });
        scheduleEdgeVerification(currentUrl, spawnedChild, spawnGen, 0);
      }
    };

    const handleExit = (code, signal) => {
      if (child !== spawnedChild) return;
      child = null;
      generation += 1;
      clearVerifyTimer();
      verified = false;
      consecutiveFailures = 0;
      if (!stopped) {
        const detail = stderrTail.length ? `: ${stderrTail.join(' | ')}` : '';
        logger.log?.(`[tunnel] cloudflared exited (code=${code}, signal=${signal})${detail}`);
      }
      if (!stopped && !retryTimer) {
        const wait = retryDelayMs;
        retryDelayMs = Math.min(30_000, Math.round(retryDelayMs * 1.6));
        retryTimer = setTimeout(() => {
          retryTimer = null;
          launch();
        }, wait);
      }
    };

    spawnedChild.stdout?.on('data', (d) => parseChunk(d, false));
    spawnedChild.stderr?.on('data', (d) => parseChunk(d, true));
    spawnedChild.on('exit', (code, signal) => handleExit(code, signal));
    spawnedChild.on('error', (err) => handleExit(err?.message || 'error', null));
  };

  const recycleTunnel = () => {
    if (stopped) return false;
    if (Date.now() - lastRecycleAtMs < MIN_RECYCLE_COOLDOWN_MS) return false;
    lastRecycleAtMs = Date.now();
    generation += 1;
    clearVerifyTimer();
    verified = false;
    consecutiveFailures = 0;
    retryDelayMs = 1000;
    currentUrl = null;
    urlActivatedAtMs = 0;
    const oldChild = child;
    if (oldChild && !oldChild.killed) {
      logger.log?.('[tunnel] recycling unresponsive cloudflared Quick Tunnel');
      try {
        oldChild.kill('SIGTERM');
      } catch {
        // Ignore
      }
      return true;
    }
    launch();
    return true;
  };

  const checkNow = async ({ immediateRecycle = false } = {}) => {
    if (stopped) return { healthy: false, skipped: true };
    if (!child && !retryTimer) {
      launch();
      return { healthy: false, relaunched: true };
    }
    if (!currentUrl) return { healthy: false, skipped: true };
    if (!immediateRecycle && Date.now() - urlActivatedAtMs <= EDGE_WARMUP_MS) {
      return { healthy: verified, warmup: true };
    }
    if (checkInFlight) return checkInFlight;

    checkInFlight = (async () => {
      const checkGen = generation;
      const checkUrl = currentUrl;
      try {
        const probe = await probeDotTunnelHealth(checkUrl, {
          timeoutMs: 6000,
          expectedFingerprint,
        });
        if (stopped || generation !== checkGen || currentUrl !== checkUrl) {
          return { healthy: false, stale: true };
        }
        if (probe.healthy) {
          consecutiveFailures = 0;
          verified = true;
          return { healthy: true, status: 200 };
        }
        const [localOk, internetOk] = await Promise.all([
          isLocalBridgeHealthy(localPort, expectedFingerprint),
          hasOutboundInternet(),
        ]);
        if (stopped || generation !== checkGen || currentUrl !== checkUrl) {
          return { healthy: false, stale: true };
        }
        if (localOk && internetOk) {
          consecutiveFailures += 1;
          const confirmedDeadOrigin = probe.dnsReady === false || probe.status >= 500;
          if (immediateRecycle || confirmedDeadOrigin || consecutiveFailures >= 3) {
            const recycled = recycleTunnel();
            return { healthy: false, recycled, failures: consecutiveFailures };
          }
        }
        return { healthy: false, recycled: false, failures: consecutiveFailures };
      } catch {
        return { healthy: false, error: true };
      } finally {
        checkInFlight = null;
      }
    })();

    return checkInFlight;
  };

  launch();

  watchdogTimer = setInterval(() => {
    if (!stopped && !child && !retryTimer) {
      launch();
      return;
    }
    void checkNow();
  }, WATCHDOG_INTERVAL_MS);
  watchdogTimer.unref?.();

  return {
    active: true,
    binary: bin,
    getUrl: () => currentUrl,
    isVerified: () => verified,
    checkNow,
    stop() {
      stopped = true;
      generation += 1;
      clearVerifyTimer();
      clearRetryTimer();
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      if (child && !child.killed) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore
        }
      }
      child = null;
    },
  };
}
