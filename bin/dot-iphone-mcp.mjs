#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { isIPv6 } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  listLanIPv4Addresses,
  listTailscaleAddresses,
  loadOrCreateBridgeConfig,
  resolveStateDir,
  rotatePairingPin,
} from '../lib/config.mjs';
import { formatPairingBanner } from '../lib/qr-terminal.mjs';
import { publishPinBootstrapBeacon, publishRendezvousBeacon } from '../lib/rendezvous.mjs';
import { createStandaloneBridgeServer } from '../lib/standalone-server.mjs';
import { ensureCloudflaredBinary, findCloudflaredBinary } from '../lib/tunnel.mjs';
import { runStdioServer } from '../mcp/dot-iphone-mcp-server.mjs';

const __filename = fileURLToPath(import.meta.url);
const LAUNCH_AGENT_LABEL = 'ai.dot.iphone-mcp';
const LAUNCH_AGENT_PLIST = path.join(
  os.homedir(),
  'Library',
  'LaunchAgents',
  `${LAUNCH_AGENT_LABEL}.plist`,
);

function buildPlistXml({ nodeBin, scriptPath, logDir }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${scriptPath}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${path.dirname(path.dirname(scriptPath))}</string>
  <key>StandardOutPath</key>
  <string>${path.join(logDir, 'bridge.out.log')}</string>
  <key>StandardErrorPath</key>
  <string>${path.join(logDir, 'bridge.err.log')}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
`;
}

const args = process.argv.slice(2);
const cmd = args[0] || '';

if (!cmd) {
  runStdioServer();
} else {
  const { version } = createRequire(import.meta.url)('../package.json');
  const stateDir = resolveStateDir();

  if (cmd === '--version' || cmd === '-v') {
    console.log(`dot-iphone-mcp/${version}`);
  } else if (cmd === 'serve') {
    const instance = createStandaloneBridgeServer({ stateDir });
    const started = await instance.start();
    console.log(`[dot-iphone-mcp] listening on 0.0.0.0:${started.port} (${started.config.deviceName})`);
    const shutdown = async () => {
      await instance.stop();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  } else if (cmd === 'pair' || cmd === 'pin') {
    const rotate = args.includes('--rotate') || cmd === 'pin';
    let config = rotate ? rotatePairingPin(stateDir) : loadOrCreateBridgeConfig(stateDir).config;

    // Wait briefly for a freshly started local bridge daemon to allocate its 5G Quick Tunnel URL
    const waitDeadline = Date.now() + 15_000;
    let activeRemoteUrl = null;
    while (Date.now() < waitDeadline) {
      let health = null;
      try {
        const res = await fetch(`http://127.0.0.1:${config.port}/api/health`, {
          signal: AbortSignal.timeout(1200),
        });
        if (res.ok) health = await res.json();
      } catch {
        health = null;
      }
      if (!health?.ok) break;
      if (health.remoteUrl) {
        activeRemoteUrl = health.remoteUrl;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    config = loadOrCreateBridgeConfig(stateDir).config;
    const remoteUrl = activeRemoteUrl || config.remoteUrl || null;
    const lanUrls = listLanIPv4Addresses().map((ip) => `http://${ip}:${config.port}`);
    const tailscaleUrls = listTailscaleAddresses().map((ip) => `http://${isIPv6(ip) ? `[${ip}]` : ip}:${config.port}`);
    await publishPinBootstrapBeacon({
      pin: config.pairingPin,
      expiresAt: config.pinExpiresAt,
      lanUrl: lanUrls[0] || `http://127.0.0.1:${config.port}`,
      tailscaleUrl: tailscaleUrls[0] || null,
      tailscaleUrls,
      remoteUrl,
      deviceName: config.deviceName,
    }).catch(() => {});
    await publishRendezvousBeacon({
      bearerTokenHex: config.bearerToken,
      lanUrl: lanUrls[0] || `http://127.0.0.1:${config.port}`,
      tailscaleUrl: tailscaleUrls[0] || null,
      tailscaleUrls,
      remoteUrl,
      deviceName: config.deviceName,
      port: config.port,
    }).catch(() => {});
    console.log(
      formatPairingBanner({
        deviceName: config.deviceName,
        port: config.port,
        lanUrls,
        tailscaleUrls,
        remoteUrl,
        pin: config.pairingPin,
        expiresAt: config.pinExpiresAt,
      }),
    );
  } else if (cmd === 'doctor') {
    const { config } = loadOrCreateBridgeConfig(stateDir);
    const cloudflared = findCloudflaredBinary(stateDir);
    let health = null;
    try {
      const res = await fetch(`http://127.0.0.1:${config.port}/api/health`, {
        signal: AbortSignal.timeout(2500),
      });
      health = await res.json();
    } catch {
      health = null;
    }
    const report = {
      ok: Boolean(health?.ok),
      serviceLabel: LAUNCH_AGENT_LABEL,
      plistInstalled: fs.existsSync(LAUNCH_AGENT_PLIST),
      port: config.port,
      deviceName: config.deviceName,
      cloudflaredBinary: cloudflared,
      remoteUrl: config.remoteUrl,
      tailscaleUrls: listTailscaleAddresses().map((ip) => `http://${isIPv6(ip) ? `[${ip}]` : ip}:${config.port}`),
      lanUrls: listLanIPv4Addresses().map((ip) => `http://${ip}:${config.port}`),
      daemonHealth: health,
    };
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } else if (cmd === 'install-agent') {
    if (process.platform !== 'darwin') {
      console.error('[dot-iphone-mcp] install-agent supports macOS LaunchAgent only. Run `dot-iphone-mcp serve` directly.');
      process.exitCode = 1;
    } else {
      const { config, stateDir: dir } = loadOrCreateBridgeConfig(stateDir);
      await ensureCloudflaredBinary({ stateDir: dir });
      const logDir = path.join(dir, 'logs');
      fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.dirname(LAUNCH_AGENT_PLIST), { recursive: true });
      const xml = buildPlistXml({
        nodeBin: process.execPath,
        scriptPath: __filename,
        logDir,
      });
      fs.writeFileSync(LAUNCH_AGENT_PLIST, xml, 'utf8');
      const uid = os.userInfo().uid;
      try {
        execFileSync('launchctl', ['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
      } catch {}
      execFileSync('launchctl', ['bootstrap', `gui/${uid}`, LAUNCH_AGENT_PLIST], { stdio: 'inherit' });
      execFileSync('launchctl', ['kickstart', '-k', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], { stdio: 'inherit' });
      const readyDeadline = Date.now() + 3000;
      while (Date.now() < readyDeadline) {
        try {
          const res = await fetch(`http://127.0.0.1:${config.port}/api/health`, {
            signal: AbortSignal.timeout(800),
          });
          if (res.ok) break;
        } catch {}
        await new Promise((r) => setTimeout(r, 250));
      }
      console.log(`[dot-iphone-mcp] LaunchAgent installed and started: ${LAUNCH_AGENT_PLIST}`);
    }
  } else if (cmd === 'uninstall-agent') {
    const uid = os.userInfo().uid;
    try {
      execFileSync('launchctl', ['bootout', `gui/${uid}/${LAUNCH_AGENT_LABEL}`], { stdio: 'ignore' });
    } catch {}
    if (fs.existsSync(LAUNCH_AGENT_PLIST)) {
      fs.rmSync(LAUNCH_AGENT_PLIST, { force: true });
    }
    console.log(`[dot-iphone-mcp] LaunchAgent removed (${LAUNCH_AGENT_LABEL}).`);
  } else if (cmd === 'setup') {
    console.log(
      [
        `dot-iphone-mcp v${version}`,
        '',
        '1) Claude Code / Cursor / Antigravity / OpenClaw:',
        JSON.stringify(
          {
            mcpServers: {
              iphone: {
                command: 'npx',
                args: ['-y', '@oxmumu3/dot-iphone-mcp'],
              },
            },
          },
          null,
          2,
        ),
        '',
        '2) Codex (~/.codex/config.toml):',
        '[mcp_servers.iphone]',
        'command = "npx"',
        'args = ["-y", "@oxmumu3/dot-iphone-mcp"]',
        '',
        '3) Start bridge & pair iPhone (App Store DSH Dot):',
        '   npx @oxmumu3/dot-iphone-mcp install-agent',
        '   npx @oxmumu3/dot-iphone-mcp pair',
      ].join('\n'),
    );
  } else {
    console.log(
      [
        `dot-iphone-mcp v${version} — Stdio MCP Server & Local iPhone Bridge`,
        '',
        'Usage:',
        '  dot-iphone-mcp                   Start stdio JSON-RPC 2.0 MCP server (default)',
        '  dot-iphone-mcp serve             Run background HTTP/SSE iPhone bridge daemon',
        '  dot-iphone-mcp pair [--rotate]   Show/rotate 6-digit pairing PIN for App Store DSH Dot',
        '  dot-iphone-mcp doctor            Check local bridge health, port, and tunnel readiness',
        '  dot-iphone-mcp setup             Print copy-paste config snippets for AI coding tools',
        '  dot-iphone-mcp install-agent     Install macOS LaunchAgent auto-start (ai.dot.iphone-mcp)',
        '  dot-iphone-mcp uninstall-agent   Remove macOS LaunchAgent',
      ].join('\n'),
    );
  }
}
