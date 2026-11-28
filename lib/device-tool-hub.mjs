import { randomUUID } from 'node:crypto';

function stripForbiddenTerms(value) {
  return String(value ?? '');
}

const DEFAULT_TIMEOUT_MS = 12_000;
const SHORTCUT_CALLBACK_TIMEOUT_MS = 45_000;
const PICK_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 90_000;

export const READ_ONLY_BLOCKED_DEVICE_TOOLS = new Set([
  'alarms.create',
  'alarms.timer',
  'alarms.cancel',
  'calendar.create',
  'calendar.update',
  'calendar.delete',
  'reminders.create',
  'reminders.complete',
  'reminders.delete',
  'music.play',
  'music.control',
  'shortcuts.run',
  'combo.execute',
]);

function cleanText(value, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const cleaned = stripForbiddenTerms(value)
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || fallback;
}

const PRESERVED_PAYLOAD_KEYS = new Set([
  'lat', 'lon', 'latitude', 'longitude', 'name', 'address', 'phone', 'email',
  'songTitle', 'artist', 'album', 'query', 'alarmId', 'fireIso', 'durationSeconds',
  'appleMapsUrl', 'amapUrl', 'baiduUrl', 'googleUrl', 'neteaseUrl', 'qqMusicUrl',
  'appleMusicUrl', 'callUrl', 'smsUrl', 'mailUrl', 'kind', 'mode', 'etaLabel',
  'distanceLabel', 'playbackState', 'hasLocalControls', 'privacyMode', 'sleepText', 'stepsText',
  'workoutText', 'heartRateText', 'kcalText', 'insightText', 'org', 'displayName',
  'timeLabel', 'dateLabel', 'statusText', 'sourceNote',
  'shortcutUrl', 'shortcutName', 'shortcutInput', 'recipeId', 'category',
  'callbackStatus', 'comboStepsJson', 'stepCount', 'completedCount', 'spotlightIndexedCount',
]);

export function sanitizeDeviceWidget(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!kind) return null;
  const widget = {
    id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `wdg-dev-${randomUUID()}`,
    kind,
  };
  if (typeof raw.title === 'string' && raw.title.trim()) widget.title = cleanText(raw.title);
  if (typeof raw.subtitle === 'string' && raw.subtitle.trim()) widget.subtitle = cleanText(raw.subtitle);
  if (typeof raw.status === 'string' && raw.status.trim()) widget.status = raw.status.trim();
  if (typeof raw.primaryLabel === 'string' && raw.primaryLabel.trim()) widget.primaryLabel = cleanText(raw.primaryLabel);
  if (typeof raw.receiptText === 'string' && raw.receiptText.trim()) widget.receiptText = cleanText(raw.receiptText);
  if (Array.isArray(raw.fields)) {
    widget.fields = raw.fields
      .filter((f) => f && typeof f === 'object' && typeof f.label === 'string' && typeof f.value === 'string')
      .slice(0, 12)
      .map((f) => ({ label: cleanText(f.label), value: cleanText(f.value) }));
  }
  if (raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)) {
    const payload = {};
    for (const [k, v] of Object.entries(raw.payload)) {
      if (v == null) continue;
      const str = String(v).trim();
      if (!str) continue;
      payload[k] = PRESERVED_PAYLOAD_KEYS.has(k) ? stripForbiddenTerms(str) : cleanText(str);
    }
    if (Object.keys(payload).length > 0) widget.payload = payload;
  }
  if (Array.isArray(raw.options)) {
    widget.options = raw.options
      .filter((o) => o && typeof o === 'object' && typeof o.id === 'string' && typeof o.label === 'string')
      .slice(0, 8)
      .map((o) => ({
        id: o.id.trim(),
        label: cleanText(o.label),
        prompt: typeof o.prompt === 'string' ? stripForbiddenTerms(o.prompt) : '',
      }));
  }
  return widget;
}

export class DeviceToolHub {
  constructor() {
    this.clients = new Map();
    this.capabilities = new Map();
    this.pending = new Map();
    this.seq = 0;
  }

  registerClient({
    clientId,
    res,
    platform = 'ios',
    deviceName = 'iPhone',
    appVersion = '',
    osVersion = '',
  } = {}) {
    const id = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : `client-${randomUUID()}`;
    this.seq += 1;
    const entry = {
      clientId: id,
      res,
      platform: String(platform || 'ios').trim().toLowerCase(),
      deviceName: cleanText(deviceName, 'iPhone'),
      appVersion: String(appVersion || '').trim(),
      osVersion: String(osVersion || '').trim(),
      connectedAt: new Date().toISOString(),
      order: this.seq,
    };
    this.clients.set(id, entry);
    return id;
  }

  unregisterClient(clientId, res = null) {
    if (!clientId) return;
    const existing = this.clients.get(clientId);
    if (!existing) return;
    if (res && existing.res !== res) return;
    this.clients.delete(clientId);
    for (const [requestId, item] of this.pending.entries()) {
      if (item.clientId === clientId) {
        clearTimeout(item.timer);
        this.pending.delete(requestId);
        item.resolve({
          ok: false,
          code: 'device_disconnected',
          error: '手机端连接已断开，请打开手机上的 DSH Dot 后重试',
        });
      }
    }
  }

  updateCapabilities({
    clientId,
    platform = 'ios',
    deviceName = 'iPhone',
    appVersion = '',
    osVersion = '',
    modules = [],
  } = {}) {
    const id = typeof clientId === 'string' && clientId.trim() ? clientId.trim() : null;
    if (!id) throw new Error('缺少 clientId');
    const normalizedModules = Array.isArray(modules)
      ? modules
          .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim())
          .slice(0, 32)
          .map((m) => ({
            id: m.id.trim(),
            title: cleanText(m.title, m.id.trim()),
            enabled: m.enabled === true,
            available: m.available !== false,
            tools: Array.isArray(m.tools) ? m.tools.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim()) : [],
            ...(typeof m.privacyMode === 'string' && m.privacyMode.trim() ? { privacyMode: m.privacyMode.trim() } : {}),
            ...(typeof m.statusText === 'string' && m.statusText.trim() ? { statusText: cleanText(m.statusText) } : {}),
          }))
      : [];
    const cap = {
      clientId: id,
      platform: String(platform || 'ios').trim().toLowerCase(),
      deviceName: cleanText(deviceName, 'iPhone'),
      appVersion: String(appVersion || '').trim(),
      osVersion: String(osVersion || '').trim(),
      modules: normalizedModules,
      updatedAt: new Date().toISOString(),
    };
    this.capabilities.set(id, cap);
    return cap;
  }

  listCapabilities() {
    const onlineClients = [...this.clients.values()].sort((a, b) => b.order - a.order);
    const clients = onlineClients.map((client) => {
      const cap = this.capabilities.get(client.clientId);
      return {
        clientId: client.clientId,
        platform: cap?.platform || client.platform,
        deviceName: cap?.deviceName || client.deviceName,
        appVersion: cap?.appVersion || client.appVersion,
        osVersion: cap?.osVersion || client.osVersion,
        connectedAt: client.connectedAt,
        modules: cap?.modules || [],
      };
    });
    const moduleMap = new Map();
    const toolSet = new Set();
    for (const client of clients) {
      for (const mod of client.modules) {
        if (!moduleMap.has(mod.id)) {
          moduleMap.set(mod.id, mod);
        }
        if (mod.enabled && mod.available) {
          for (const t of mod.tools) toolSet.add(t);
        }
      }
    }
    return {
      onlineCount: clients.length,
      clients,
      activeModules: [...moduleMap.values()],
      activeTools: [...toolSet],
    };
  }

  #findTargetForTool(tool, preferredClientId = null) {
    const candidates = [...this.clients.values()].sort((a, b) => b.order - a.order);
    if (candidates.length === 0) {
      return { error: { ok: false, code: 'device_offline', error: '手机端当前未在线连接，请打开手机上的 DSH Dot 后重试' } };
    }
    const ordered = preferredClientId
      ? [
          ...candidates.filter((c) => c.clientId === preferredClientId),
          ...candidates.filter((c) => c.clientId !== preferredClientId),
        ]
      : candidates;

    let disabledMatch = null;
    for (const client of ordered) {
      const cap = this.capabilities.get(client.clientId);
      const modules = cap?.modules || [];
      const matchingModule = modules.find((m) => m.tools.includes(tool));
      if (!matchingModule) continue;
      if (matchingModule.enabled && matchingModule.available) {
        return { client, module: matchingModule };
      }
      if (!disabledMatch) disabledMatch = { client, module: matchingModule };
    }

    if (disabledMatch) {
      const label = disabledMatch.module.title || disabledMatch.module.id;
      const reason = !disabledMatch.module.available
        ? `当前设备暂不支持「${label}」`
        : `手机端尚未开启「${label}」，请先在「连接」页打开对应权限开关`;
      return {
        error: {
          ok: false,
          code: 'module_disabled',
          moduleId: disabledMatch.module.id,
          error: reason,
        },
      };
    }

    return {
      error: {
        ok: false,
        code: 'tool_unsupported',
        error: `当前在线手机客户端尚未注册工具「${tool}」`,
      },
    };
  }

  async invokeTool({
    tool,
    args = {},
    timeoutMs,
    operationId,
    preferredClientId = null,
  } = {}) {
    const cleanTool = String(tool || '').trim();
    if (!cleanTool) {
      return { ok: false, code: 'invalid_request', error: '缺少设备工具名 --tool' };
    }
    const target = this.#findTargetForTool(cleanTool, preferredClientId);
    if (target.error) return target.error;

    const client = target.client;
    const requestId = `devreq-${randomUUID()}`;
    const opId = typeof operationId === 'string' && operationId.trim()
      ? operationId.trim()
      : (typeof args?.operationId === 'string' && args.operationId.trim() ? args.operationId.trim() : randomUUID());
    const fallbackTimeout = cleanTool === 'photos.pick'
      ? PICK_TIMEOUT_MS
      : (cleanTool === 'shortcuts.run' && args?.waitForCallback === true ? SHORTCUT_CALLBACK_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
    const resolvedTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Math.min(Math.max(Number(timeoutMs), 1000), MAX_TIMEOUT_MS)
      : fallbackTimeout;

    const payload = {
      requestId,
      operationId: opId,
      tool: cleanTool,
      args: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      timeoutMs: resolvedTimeout,
    };

    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pending.has(requestId)) {
          this.pending.delete(requestId);
          resolve({
            ok: false,
            code: 'device_timeout',
            requestId,
            error: '等待手机端响应超时，请确认手机端保持在前台或网络连接正常',
          });
        }
      }, resolvedTimeout);

      this.pending.set(requestId, {
        requestId,
        clientId: client.clientId,
        tool: cleanTool,
        resolve,
        timer,
      });

      try {
        client.res.write(`event: device_tool_request\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        clearTimeout(timer);
        this.pending.delete(requestId);
        this.unregisterClient(client.clientId, client.res);
        resolve({
          ok: false,
          code: 'device_write_failed',
          requestId,
          error: '未能把指令送达手机端，请确认手机端在线后重试',
        });
      }
    });
  }

  resolveResult({
    requestId,
    ok = true,
    result = null,
    widget = null,
    error = null,
    code = null,
  } = {}) {
    const id = typeof requestId === 'string' ? requestId.trim() : '';
    if (!id) return { ok: false, matched: false };
    const entry = this.pending.get(id);
    if (!entry) return { ok: true, matched: false };
    clearTimeout(entry.timer);
    this.pending.delete(id);

    const sanitizedWidget = sanitizeDeviceWidget(widget);
    if (ok === false) {
      entry.resolve({
        ok: false,
        requestId: id,
        tool: entry.tool,
        code: typeof code === 'string' && code.trim() ? code.trim() : 'device_execution_failed',
        error: cleanText(error, '手机端未能完成该操作'),
        ...(sanitizedWidget ? { widget: sanitizedWidget } : {}),
      });
    } else {
      entry.resolve({
        ok: true,
        requestId: id,
        tool: entry.tool,
        result: result && typeof result === 'object' ? result : {},
        ...(sanitizedWidget ? { widget: sanitizedWidget } : {}),
      });
    }
    return { ok: true, matched: true };
  }
}
