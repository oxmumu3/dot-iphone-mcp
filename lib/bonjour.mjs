import { spawn } from 'node:child_process';
import fs from 'node:fs';

function resolveMdnsPublisher() {
  if (fs.existsSync('/usr/bin/dns-sd')) {
    return { bin: '/usr/bin/dns-sd', kind: 'dns-sd' };
  }
  if (process.platform === 'win32') {
    const winCandidates = [
      'C:\\Windows\\System32\\dns-sd.exe',
      'C:\\Program Files\\Bonjour\\dns-sd.exe',
    ];
    for (const candidate of winCandidates) {
      if (fs.existsSync(candidate)) return { bin: candidate, kind: 'dns-sd' };
    }
  }
  if (process.platform === 'linux') {
    for (const candidate of ['/usr/bin/avahi-publish-service', '/usr/local/bin/avahi-publish-service']) {
      if (fs.existsSync(candidate)) return { bin: candidate, kind: 'avahi' };
    }
  }
  return null;
}

export function startBonjourPublisher({
  port,
  deviceName,
  serviceType = '_dotmobile._tcp',
  lanUrl = '',
  fingerprint = '',
}) {
  const publisher = resolveMdnsPublisher();
  let currentLanUrl = String(lanUrl || '').trim();

  if (!publisher) {
    return {
      active: false,
      getLanUrl: () => currentLanUrl,
      updateLanUrl(nextLanUrl) {
        const next = String(nextLanUrl || '').trim();
        if (next === currentLanUrl) return false;
        currentLanUrl = next;
        return true;
      },
      stop() {},
    };
  }

  let stopped = false;
  let child = null;
  let relaunchTimer = null;
  let immediateRestart = false;

  const launch = () => {
    if (stopped) return;
    if (relaunchTimer) {
      clearTimeout(relaunchTimer);
      relaunchTimer = null;
    }
    const txtRecords = ['v=1', 'app=dot-mobile', `host=${deviceName}`];
    if (currentLanUrl) txtRecords.push(`lan=${currentLanUrl}`);
    if (fingerprint) txtRecords.push(`fp=${String(fingerprint).trim()}`);
    const args = publisher.kind === 'avahi'
      ? [`Dot · ${deviceName}`, serviceType, String(port), ...txtRecords]
      : ['-R', `Dot · ${deviceName}`, serviceType, 'local', String(port), ...txtRecords];
    const spawned = spawn(
      publisher.bin,
      args,
      { stdio: 'ignore' }
    );
    child = spawned;
    spawned.on('exit', () => {
      if (child !== spawned) return;
      child = null;
      if (stopped) return;
      if (immediateRestart) {
        immediateRestart = false;
        setImmediate(launch);
        return;
      }
      relaunchTimer = setTimeout(() => {
        relaunchTimer = null;
        launch();
      }, 3000);
      relaunchTimer.unref?.();
    });
    spawned.on('error', () => {});
  };

  launch();

  return {
    active: true,
    getLanUrl: () => currentLanUrl,
    updateLanUrl(nextLanUrl) {
      const next = String(nextLanUrl || '').trim();
      if (next === currentLanUrl) return false;
      currentLanUrl = next;
      if (stopped) return true;
      if (relaunchTimer) {
        clearTimeout(relaunchTimer);
        relaunchTimer = null;
      }
      if (child && !child.killed) {
        immediateRestart = true;
        try {
          child.kill('SIGTERM');
        } catch {
          immediateRestart = false;
        }
      } else {
        launch();
      }
      return true;
    },
    stop() {
      stopped = true;
      immediateRestart = false;
      if (relaunchTimer) {
        clearTimeout(relaunchTimer);
        relaunchTimer = null;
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
