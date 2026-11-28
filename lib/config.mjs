import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIPv4, isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_PORT = 58471;
export const PIN_TTL_MS = 15 * 60 * 1000;

export function resolveStateDir(customDir) {
  if (customDir) return path.resolve(customDir);
  if (process.env.DOT_MOBILE_STATE_DIR) {
    return path.resolve(process.env.DOT_MOBILE_STATE_DIR);
  }
  return path.join(os.homedir(), '.dsh', 'dot-mobile-bridge');
}

export function resolveDshHome(customDir) {
  if (customDir) return path.resolve(customDir);
  if (process.env.DOT_MOBILE_DSH_HOME) {
    return path.resolve(process.env.DOT_MOBILE_DSH_HOME);
  }
  return path.join(os.homedir(), '.dsh');
}

export function ensureSecureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Ignore on filesystems without POSIX chmod
  }
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  ensureSecureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Ignore
  }
  fs.renameSync(tmpPath, filePath);
}

export function generatePin() {
  const n = crypto.randomInt(0, 1_000_000);
  return String(n).padStart(6, '0');
}

export function cleanDeviceName(raw = os.hostname()) {
  const cleaned = String(raw || 'Mac')
    .replace(/\.local$/i, '')
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5 _.-]/g, ' ')
    .trim();
  return cleaned || 'MacBook';
}

export function loadOrCreateBridgeConfig(stateDir) {
  const resolvedDir = resolveStateDir(stateDir);
  ensureSecureDir(resolvedDir);
  const configPath = path.join(resolvedDir, 'config.json');

  let current = null;
  if (fs.existsSync(configPath)) {
    try {
      current = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {
      current = null;
    }
  }

  const now = Date.now();
  const port = Number(process.env.DOT_MOBILE_PORT || current?.port || DEFAULT_PORT);
  const bearerToken =
    typeof current?.bearerToken === 'string' && /^[0-9a-f]{64}$/i.test(current.bearerToken)
      ? current.bearerToken.toLowerCase()
      : crypto.randomBytes(32).toString('hex');

  let pairingPin =
    typeof current?.pairingPin === 'string' && /^\d{6}$/.test(current.pairingPin)
      ? current.pairingPin
      : generatePin();
  let pinExpiresAt = Number(current?.pinExpiresAt || 0);
  if (!pinExpiresAt || pinExpiresAt <= now) {
    pairingPin = generatePin();
    pinExpiresAt = now + PIN_TTL_MS;
  }

  const config = {
    version: 1,
    port,
    bearerToken,
    pairingPin,
    pinExpiresAt,
    deviceName: cleanDeviceName(current?.deviceName || os.hostname()),
    remoteUrl: typeof current?.remoteUrl === 'string' ? current.remoteUrl : null,
    lastPairedAt: typeof current?.lastPairedAt === 'string' ? current.lastPairedAt : null,
    pairedCount: Number.isFinite(Number(current?.pairedCount)) ? Number(current.pairedCount) : 0,
    lastPairedDevice: typeof current?.lastPairedDevice === 'string' ? current.lastPairedDevice : null,
    createdAt: current?.createdAt || new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
  };

  atomicWriteJson(configPath, config);
  return { config, configPath, stateDir: resolvedDir };
}

export function rotatePairingPin(stateDir) {
  const { config, configPath } = loadOrCreateBridgeConfig(stateDir);
  const now = Date.now();
  config.pairingPin = generatePin();
  config.pinExpiresAt = now + PIN_TTL_MS;
  config.updatedAt = new Date(now).toISOString();
  atomicWriteJson(configPath, config);
  return config;
}

export function updateBridgeRemoteUrl(stateDir, remoteUrl) {
  const { config, configPath } = loadOrCreateBridgeConfig(stateDir);
  config.remoteUrl = remoteUrl || null;
  config.updatedAt = new Date().toISOString();
  atomicWriteJson(configPath, config);
  return config;
}

export function computeTokenFingerprint(bearerToken) {
  return crypto
    .createHash('sha256')
    .update(`dot-mobile-fp:v1:${String(bearerToken || '')}`)
    .digest('hex')
    .slice(0, 12);
}

export function recordPairingSuccess(stateDir, deviceInfo = {}) {
  const { config, configPath } = loadOrCreateBridgeConfig(stateDir);
  const nowIso = new Date().toISOString();
  config.pairedCount = Number(config.pairedCount || 0) + 1;
  config.lastPairedAt = nowIso;
  if (deviceInfo?.deviceName) {
    config.lastPairedDevice = cleanDeviceName(deviceInfo.deviceName);
  }
  config.updatedAt = nowIso;
  atomicWriteJson(configPath, config);
  return config;
}

export function listLanIPv4Addresses() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const [name, entries] of Object.entries(nets)) {
    if (!Array.isArray(entries)) continue;
    if (/^(lo|utun|llw|awdl|bridge|gif|stf|anpi|vEthernet|wsl|docker|br-|virbr|tailscale|tun|tap)/i.test(name)) continue;
    for (const entry of entries) {
      if (entry && entry.family === 'IPv4' && !entry.internal && entry.address) {
        out.push(entry.address);
      }
    }
  }
  return [...new Set(out)];
}

export function listTailscaleAddresses() {
  const ipv4 = new Set();
  const ipv6 = new Set();
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (!Array.isArray(entries)) continue;
    const isUtun = /^utun\d+$/i.test(name);
    const isNamedTailscale = /^(tailscale\d*|Tailscale.*)$/i.test(name);
    if (!isUtun && !isNamedTailscale) continue;
    const addresses = entries.filter((entry) => entry?.address && !entry.internal);
    const cgnat = addresses.filter(({ family, address }) => {
      if (family !== 'IPv4' || !isIPv4(address)) return false;
      const [first, second] = address.split('.').map(Number);
      return first === 100 && second >= 64 && second <= 127;
    });
    const ula = addresses.filter(({ family, address }) =>
      family === 'IPv6' && isIPv6(address) && address.toLowerCase().startsWith('fd7a:115c:a1e0:'));
    if (isUtun && (!cgnat.length || !ula.length)) continue;
    if (isNamedTailscale && !cgnat.length && !ula.length) continue;
    for (const { address } of cgnat) ipv4.add(address);
    for (const { address } of ula) ipv6.add(address.toLowerCase());
  }
  return [...ipv4, ...ipv6];
}

export function listReachableUrls(port, remoteUrl) {
  return [...new Set([
    ...listLanIPv4Addresses().map((ip) => `http://${ip}:${port}`),
    ...listTailscaleAddresses().map((ip) => `http://${isIPv6(ip) ? `[${ip}]` : ip}:${port}`),
    ...(remoteUrl ? [remoteUrl] : []),
  ])];
}
