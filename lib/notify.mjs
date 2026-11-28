import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
let activePinDialogProc = null;

export function resolveWeChatBinary() {
  const candidates = [
    path.join(os.homedir(), 'bin', 'dsh-wechat.mjs'),
    path.join(os.homedir(), '.local', 'bin', 'dsh-wechat'),
    '/usr/local/bin/dsh-wechat',
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export async function forwardSummaryToWeChat({ title, body, dryRun = false }) {
  if (dryRun || process.env.DOT_MOBILE_DISABLE_WECHAT === '1') {
    return { ok: true, simulated: true };
  }
  const bin = resolveWeChatBinary();
  if (!bin) {
    return { ok: false, error: 'dsh-wechat 未安装或未绑定' };
  }
  try {
    const isJs = bin.endsWith('.mjs') || bin.endsWith('.js');
    const cmd = isJs ? process.execPath : bin;
    const args = isJs ? [bin, 'send', String(title), String(body)] : ['send', String(title), String(body)];
    const { stdout } = await execFileAsync(cmd, args, { timeout: 12_000 });
    return { ok: true, output: String(stdout || '').trim() };
  } catch (err) {
    return { ok: false, error: err?.message || '微信投递失败' };
  }
}

export async function notifyPairingPin({ pin, deviceName = 'Mac', devicePlatform = '', dryRun = false }) {
  if (
    dryRun ||
    process.env.DOT_MOBILE_DISABLE_NOTIFY === '1' ||
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT)
  ) {
    return { ok: true, simulated: true };
  }
  const cleanPin = String(pin || '').replace(/\D/g, '').slice(0, 6);
  const formattedPin =
    cleanPin.length === 6 ? `${cleanPin.slice(0, 3)} · ${cleanPin.slice(3)}` : cleanPin || '------';
  const title = 'DSH Dot · 手机配对码';
  const safeDevice = String(deviceName || 'Mac');
  const normPlatform = String(devicePlatform || '').trim().toLowerCase();
  const phoneLabel = normPlatform === 'android'
    ? 'Android 手机'
    : normPlatform === 'ios'
      ? 'iPhone'
      : '手机';
  const message =
    `${phoneLabel} 正在连接「${safeDevice}」\n\n` +
    `6 位动态配对码：${formattedPin}\n\n` +
    '在手机输入上方 6 位数字即可完成端到端绑定。\n' +
    '（也可在 DeepSeek Harness → DSH Dot 右上角点「连手机」直接扫码）';

  if (fs.existsSync('/usr/bin/osascript')) {
    try {
      if (activePinDialogProc && !activePinDialogProc.killed) {
        try {
          activePinDialogProc.kill('SIGTERM');
        } catch {
          // Ignore stale handle cleanup errors
        }
        activePinDialogProc = null;
      }
      const child = spawn(
        '/usr/bin/osascript',
        [
          '-e',
          'on run argv',
          '-e',
          'activate',
          '-e',
          'set dlgRes to display dialog (item 1 of argv) with title (item 2 of argv) buttons {"复制 6 位码", "好"} default button "好" with icon note giving up after 90',
          '-e',
          'if (gave up of dlgRes) is false and (button returned of dlgRes) is "复制 6 位码" then',
          '-e',
          'set the clipboard to (item 3 of argv)',
          '-e',
          'end if',
          '-e',
          'end run',
          '--',
          message,
          title,
          cleanPin,
        ],
        { detached: true, stdio: 'ignore' }
      );
      activePinDialogProc = child;
      child.on('exit', () => {
        if (activePinDialogProc === child) activePinDialogProc = null;
      });
      child.on('error', () => {
        if (activePinDialogProc === child) activePinDialogProc = null;
      });
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Mac 配对弹窗拉起失败' };
    }
  }

  if (process.platform === 'win32') {
    try {
      const encoded = Buffer.from(
        `$ws = New-Object -ComObject WScript.Shell; $null = $ws.Popup(${JSON.stringify(message)}, 90, ${JSON.stringify(title)}, 64)`,
        'utf16le'
      ).toString('base64');
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Windows 配对弹窗拉起失败' };
    }
  }

  if (process.platform === 'linux' && fs.existsSync('/usr/bin/notify-send')) {
    try {
      const child = spawn('/usr/bin/notify-send', [title, message], { detached: true, stdio: 'ignore' });
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Linux 配对提示拉起失败' };
    }
  }

  return { ok: false, error: '当前系统不支持弹窗提示' };
}
