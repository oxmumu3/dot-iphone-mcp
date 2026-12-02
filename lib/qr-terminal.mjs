export function buildPairingUri({ lanUrl, tailscaleUrl, remoteUrl, pin, deviceName }) {
  const url = new URL('dotmobile://pair');
  if (lanUrl) url.searchParams.set('lan', lanUrl);
  if (tailscaleUrl) url.searchParams.set('ts', tailscaleUrl);
  if (remoteUrl) url.searchParams.set('remote', remoteUrl);
  if (pin) url.searchParams.set('pin', String(pin));
  if (deviceName) url.searchParams.set('name', deviceName);
  return url.toString();
}

export function formatPairingBanner({ deviceName, port, lanUrls, tailscaleUrls = [], remoteUrl, pin, expiresAt }) {
  const primaryLan = lanUrls[0] || `http://127.0.0.1:${port}`;
  const primaryTailscale = tailscaleUrls[0] || null;
  const uri = buildPairingUri({
    lanUrl: primaryLan,
    tailscaleUrl: primaryTailscale,
    remoteUrl,
    pin,
    deviceName,
  });
  const minsLeft = Math.max(1, Math.round((expiresAt - Date.now()) / 60000));
  const lines = [
    '┌──────────────────────────────────────────────────────────────┐',
    `│  DSH Dot · 手机连接就绪 (${deviceName})`.padEnd(59) + '│',
    '├──────────────────────────────────────────────────────────────┤',
    `│  6 位动态配对码 :  ${String(pin).split('').join(' ')}   (有效 ${minsLeft} 分钟)`.padEnd(60) + '│',
    `│  同 Wi-Fi 直连  :  ${primaryLan}`.padEnd(61) + '│',
    ...(primaryTailscale ? [`│  Tailscale 直连 :  ${primaryTailscale}`.padEnd(61) + '│'] : []),
    `│  5G 异地隧道    :  ${remoteUrl || '正在建立免配置安全通道…'}`.padEnd(59) + '│',
    '├──────────────────────────────────────────────────────────────┤',
    '│  在 iPhone 打开「DSH Dot」-> 同 Wi-Fi 自动发现点「连上」     │',
    '│  或在 5G 网络下直接输入上方 6 位数字即可完成加密绑定。       │',
    '└──────────────────────────────────────────────────────────────┘',
    `Pairing URI: ${uri}`,
  ];
  return lines.join('\n');
}
