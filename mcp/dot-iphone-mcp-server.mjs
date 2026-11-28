/**
 * dot-iphone-mcp-server.mjs — Zero-dependency stdio MCP server exposing App Store DSH Dot iPhone
 * capabilities and Dynamic Island Sentinel approvals to Claude Code, Codex, Cursor, Antigravity,
 * DeepSeek Harness, and OpenClaw via the local dot-mobile-bridge.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const PKG_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const SERVER_INFO = { name: 'dot-iphone-mcp', version: PKG_VERSION };
const PROTOCOL_VERSION = '2025-06-18';
const POLL_MAX_WAIT_SECONDS = 120;

const MCP_EXPOSED_MODULES = new Set([
  'calendar',
  'reminders',
  'alarms',
  'location_maps',
  'contacts',
  'health',
  'shortcuts',
]);

const MCP_EXPOSED_DEVICE_TOOLS = new Set([
  'calendar.query',
  'calendar.create',
  'calendar.update',
  'calendar.delete',
  'reminders.query',
  'reminders.create',
  'reminders.complete',
  'reminders.delete',
  'alarms.list',
  'alarms.create',
  'alarms.timer',
  'alarms.cancel',
  'location.current',
  'maps.search',
  'maps.directions',
  'maps.handoff',
  'contacts.search',
  'health.summary',
  'shortcuts.list',
  'shortcuts.recipes',
  'shortcuts.run',
  'combo.execute',
]);

function normalizeClientCallerName(rawName) {
  const clean = String(rawName || '').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  if (lower.includes('antigravity')) return 'Antigravity';
  if (lower.includes('claude')) return 'Claude Code';
  if (lower.includes('codex')) return 'Codex';
  if (lower.includes('cursor')) return 'Cursor';
  if (lower === 'dsh' || lower.includes('deepseek')) return 'DeepSeek Harness';
  return clean.slice(0, 48);
}

function formatAllDayLabel(startIso) {
  if (typeof startIso !== 'string' || !startIso.trim()) return '全天';
  const d = new Date(startIso);
  if (Number.isNaN(d.getTime())) return '全天';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}/${dd} 全天`;
}

export const MCP_TOOLS = [
  {
    name: 'iphone_status',
    description: 'Check whether the paired iPhone (DSH Dot App Store client) is online and list its enabled system modules and tools.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'iphone_calendar_list',
    description: 'Read upcoming Apple Calendar events on the user\'s iPhone within a date window (read-only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        startIso: { type: 'string', description: 'Optional ISO8601 start timestamp (defaults to start of today)' },
        endIso: { type: 'string', description: 'Optional ISO8601 end timestamp (defaults to +7 days)' },
      },
    },
  },
  {
    name: 'iphone_calendar_create',
    description: 'Stage a Sentinel-guarded Apple Calendar event confirmation card on the iPhone Lock Screen / Dynamic Island / Dot app.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'startIso', 'endIso'],
      properties: {
        title: { type: 'string', description: 'Event title' },
        startIso: { type: 'string', description: 'ISO8601 start timestamp with timezone offset' },
        endIso: { type: 'string', description: 'ISO8601 end timestamp with timezone offset' },
        location: { type: 'string', description: 'Optional event location' },
        notes: { type: 'string', description: 'Optional event notes' },
        waitSeconds: { type: 'number', description: 'Optional seconds (0-120) to wait for the user to approve or cancel on iPhone' },
      },
    },
  },
  {
    name: 'iphone_reminders_list',
    description: 'Read Apple Reminders on the user\'s iPhone (read-only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        includeCompleted: { type: 'boolean', description: 'Include completed reminders (default false)' },
      },
    },
  },
  {
    name: 'iphone_reminder_create',
    description: 'Stage a Sentinel-guarded Apple Reminder confirmation card on the iPhone.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Reminder title' },
        dueIso: { type: 'string', description: 'Optional ISO8601 due date' },
        notes: { type: 'string', description: 'Optional notes' },
        waitSeconds: { type: 'number', description: 'Optional seconds (0-120) to wait for user decision' },
      },
    },
  },
  {
    name: 'iphone_alarm_create',
    description: 'Stage a Sentinel-guarded iPhone system alarm or countdown timer confirmation card.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Alarm or timer label' },
        fireIso: { type: 'string', description: 'ISO8601 fire time (provide either fireIso or durationSeconds)' },
        durationSeconds: { type: 'number', description: 'Countdown timer duration in seconds' },
        waitSeconds: { type: 'number', description: 'Optional seconds (0-120) to wait for user decision' },
      },
    },
  },
  {
    name: 'iphone_health_summary',
    description: 'Request privacy-preserving on-device Apple Health summary card on the user\'s iPhone (raw metrics stay on-device unless explicitly shared).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        days: { type: 'number', description: 'Lookback days (default 7)' },
      },
    },
  },
  {
    name: 'iphone_contacts_search',
    description: 'Search iPhone Contacts by name/email/phone (read-only, returns matched fields only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Contact name or keyword' },
      },
    },
  },
  {
    name: 'iphone_maps_search_or_handoff',
    description: 'Search places via MapKit on iPhone or prepare an Amap/Baidu/Apple Maps handoff card.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Place search query' },
        destination: { type: 'string', description: 'Destination name/address for navigation handoff' },
        mode: { type: 'string', description: 'driving | transit | walking' },
      },
    },
  },
  {
    name: 'iphone_shortcuts_list_and_run',
    description: 'List whitelisted Apple Shortcuts/recipes on iPhone, or stage a Sentinel-guarded Shortcut execution card when shortcutName is provided.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        shortcutName: { type: 'string', description: 'Omit to list shortcuts/recipes; set exact whitelisted name to stage execution confirmation' },
        shortcutInput: { type: 'string', description: 'Optional string/JSON input passed to the Shortcut' },
        waitSeconds: { type: 'number', description: 'Optional seconds (0-120) to wait for user confirmation' },
      },
    },
  },
  {
    name: 'iphone_combo_plan',
    description: 'Stage a single multi-step iPhone action card (up to 8 steps: calendar_create, alarm_create, timer_create, reminder_create, map_handoff, music_handoff, shortcut_run).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'steps'],
      properties: {
        title: { type: 'string', description: 'Combo plan title' },
        subtitle: { type: 'string', description: 'Optional short explanation' },
        steps: {
          type: 'array',
          description: 'Ordered action steps (1-8)',
          items: { type: 'object' },
        },
        waitSeconds: { type: 'number', description: 'Optional seconds (0-120) to wait for user decision' },
      },
    },
  },
  {
    name: 'iphone_request_approval',
    description: 'Push a Sentinel-guarded approval card directly to the user\'s iPhone Lock Screen / Dynamic Island before executing sensitive Mac/cloud actions, optionally blocking until approved or cancelled.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['title', 'summary'],
      properties: {
        title: { type: 'string', description: 'Concise approval headline' },
        summary: { type: 'string', description: 'Clear explanation of what will happen if approved' },
        caller: { type: 'string', description: 'Calling agent name (e.g. Claude Code, Codex, Cursor, DSH)' },
        riskLevel: { type: 'string', description: 'standard | high (default high)' },
        primaryLabel: { type: 'string', description: 'Approve button label (default 准奏)' },
        fields: {
          type: 'array',
          description: 'Optional key-value detail rows ({label, value})',
          items: {
            type: 'object',
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
            },
          },
        },
        waitSeconds: { type: 'number', description: 'Seconds (0-120) to poll for user decision on Dynamic Island/App (default 60)' },
      },
    },
  },
  {
    name: 'iphone_check_action',
    description: 'Check the status of a previously staged iPhone confirmation or approval card by actionId, optionally waiting for settlement or cancelling it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['actionId'],
      properties: {
        actionId: { type: 'string', description: 'The actionId returned by a staging tool or iphone_request_approval' },
        waitSeconds: { type: 'number', description: 'Optional seconds (0-120) to wait for user decision (default 0)' },
        cancel: { type: 'boolean', description: 'Set true to cancel the pending card on iPhone' },
      },
    },
  },
];

export function resolveBridgeConnectionFromEnv(env = process.env) {
  const stateDir = env.DOT_BRIDGE_STATE_DIR?.trim()
    || env.DOT_MOBILE_STATE_DIR?.trim()
    || path.join(os.homedir(), '.dsh', 'dot-mobile-bridge');
  let fileConfig = null;
  try {
    const configPath = path.join(stateDir, 'config.json');
    if (fs.existsSync(configPath)) {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {
    fileConfig = null;
  }
  const port = Number(env.DOT_BRIDGE_PORT || env.DOT_MOBILE_PORT || fileConfig?.port || 58471);
  const bridgeUrl = (env.DOT_BRIDGE_URL?.trim() || `http://127.0.0.1:${port}`).replace(/\/+$/, '');
  const bearerToken = env.DOT_BRIDGE_TOKEN?.trim() || String(fileConfig?.bearerToken || '').trim();
  return { bridgeUrl, bearerToken, stateDir };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createIphoneMcpServer({
  bridgeUrl = null,
  bearerToken = null,
  fetchImpl = globalThis.fetch,
  pollIntervalMs = 1200,
  env = process.env,
} = {}) {
  const resolved = (!bridgeUrl || !bearerToken) ? resolveBridgeConnectionFromEnv(env) : null;
  const targetUrl = (bridgeUrl || resolved?.bridgeUrl || 'http://127.0.0.1:58471').replace(/\/+$/, '');
  const token = bearerToken || resolved?.bearerToken || '';
  let connectedClientName = '';

  async function callBridgeMcp(body) {
    if (!token) {
      return {
        ok: false,
        code: 'bridge_not_configured',
        error: '未找到 dot-mobile-bridge 凭据（请先启动 DSH Dot 守护桥或设置 DOT_BRIDGE_TOKEN）',
      };
    }
    const resp = await fetchImpl(`${targetUrl}/api/mcp/device-call`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await resp.text();
    let json = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { ok: false, error: `Invalid bridge JSON (${resp.status})` };
    }
    if (!resp.ok && json.ok !== false) {
      json.ok = false;
      json.httpStatus = resp.status;
    }
    return json;
  }

  function formatSettlement(actionId, status, receiptText = '') {
    if (status === 'executed') {
      return {
        ok: true,
        settled: true,
        approved: true,
        cancelled: false,
        timedOut: false,
        decision: 'approved',
        status: 'executed',
        actionId,
        receiptText,
      };
    }
    if (status === 'cancelled') {
      return {
        ok: true,
        settled: true,
        approved: false,
        cancelled: true,
        timedOut: false,
        decision: 'cancelled',
        status: 'cancelled',
        actionId,
        receiptText: receiptText || '用户已在手机端取消',
      };
    }
    return {
      ok: true,
      settled: false,
      approved: false,
      cancelled: false,
      timedOut: false,
      decision: 'pending',
      status: status || 'pending',
      actionId,
      receiptText: receiptText || '',
    };
  }

  async function waitForActionSettlement(actionId, waitSeconds) {
    const clamped = Math.min(Math.max(Number(waitSeconds) || 0, 0), POLL_MAX_WAIT_SECONDS);
    if (clamped <= 0) return null;
    const deadline = Date.now() + clamped * 1000;
    while (Date.now() < deadline) {
      const check = await callBridgeMcp({ op: 'get_action', actionId });
      const status = check?.action?.status;
      if (status && status !== 'pending' && status !== 'executing') {
        return formatSettlement(actionId, status, check.action.receiptText || '');
      }
      await sleep(Math.min(pollIntervalMs, Math.max(25, deadline - Date.now())));
    }
    return {
      ok: true,
      settled: false,
      approved: false,
      cancelled: false,
      timedOut: true,
      decision: 'pending',
      status: 'pending',
      actionId,
      receiptText: '等待手机端确认超时，卡片仍保留在 iPhone 上',
      nextStep: 'Use iphone_check_action with this actionId to continue polling or cancel.',
    };
  }

  function buildHonestStagedMessage(pushDelivery) {
    if (pushDelivery?.liveActivityReady) {
      return '已推送至 iPhone 待确认卡片（已同步触发锁屏与灵动岛推送）';
    }
    if (pushDelivery?.apnsReady) {
      return '已推送至 iPhone 待确认卡片（已发送锁屏通知；打开 App 或长按通知即可确认）';
    }
    return '已暂存至 iPhone DSH Dot 待确认卡片（当前未启用 APNs 锁屏推送，请打开手机 DSH Dot 确认；配置 APNs 密钥或中继后可锁屏/灵动岛直达）';
  }

  async function stageWithOptionalWait(stagePayload, waitSeconds = 0) {
    const caller = stagePayload.caller || connectedClientName || '电脑协作工具';
    const staged = await callBridgeMcp({ op: 'stage_approval', ...stagePayload, caller });
    if (!staged?.ok) {
      if (staged?.code === 'SENTINEL_SECRET_BLOCKED') {
        return {
          ...staged,
          ok: false,
          code: 'SENTINEL_SECRET_BLOCKED',
          hint: 'Sensitive credential/secret detected and blocked fail-closed by Sentinel. Never forward secrets to mobile.',
        };
      }
      return staged;
    }
    const waitResult = await waitForActionSettlement(staged.actionId, waitSeconds);
    if (!waitResult) {
      return {
        ok: true,
        staged: true,
        status: 'pending',
        actionId: staged.actionId,
        title: staged.action?.title || stagePayload.title,
        caller,
        pushDelivery: staged.pushDelivery || null,
        message: buildHonestStagedMessage(staged.pushDelivery),
        nextStep: 'Call iphone_check_action with this actionId to check status or cancel.',
      };
    }
    return waitResult;
  }

  function buildStatusHint(raw) {
    if (Number(raw?.onlineCount || 0) > 0) return null;
    if (!raw?.paired) {
      return '尚未配对 iPhone：请先运行 dot-iphone-mcp pair 获取 6 位配对码，并在手机 App Store 安装的 DSH Dot 中输入配对。';
    }
    if (raw?.apns?.liveActivityReady) {
      return 'iPhone 当前退在后台或锁屏（实时只读工具需在前台打开 DSH Dot；但锁屏/灵动岛推送已就绪，可直接发起 iphone_request_approval）。';
    }
    if (raw?.apns?.apnsReady) {
      return 'iPhone 当前未在前台（实时只读工具需打开 DSH Dot；已启用锁屏通知推送，暂未收到灵动岛 Push-to-Start 令牌）。';
    }
    return 'iPhone 已配对但当前未在前台连接。请打开 iPhone 上的 DSH Dot 以使用日历/提醒等实时工具；若需锁屏/灵动岛直达审批，请配置 APNs 密钥或 DOT_APNS_RELAY_URL。';
  }

  async function callTool(name, args = {}) {
    if (name === 'iphone_status') {
      const t0 = Date.now();
      const raw = await callBridgeMcp({ op: 'capabilities' });
      const latencyMs = Date.now() - t0;
      if (!raw?.ok) return { ...raw, latencyMs };
      const clients = (Array.isArray(raw.clients) ? raw.clients : []).map((c) => ({
        clientId: c.clientId,
        platform: c.platform,
        deviceName: c.deviceName,
        appVersion: c.appVersion,
        osVersion: c.osVersion,
        connectedAt: c.connectedAt,
        enabledModules: (Array.isArray(c.modules) ? c.modules : [])
          .filter((m) => m && m.enabled && m.available && MCP_EXPOSED_MODULES.has(m.id))
          .map((m) => m.id),
      }));
      const activeModules = (Array.isArray(raw.activeModules) ? raw.activeModules : [])
        .filter((m) => m && MCP_EXPOSED_MODULES.has(m.id));
      const activeTools = (Array.isArray(raw.activeTools) ? raw.activeTools : [])
        .filter((t) => MCP_EXPOSED_DEVICE_TOOLS.has(t));
      const hint = buildStatusHint(raw);
      return {
        ok: true,
        latencyMs,
        bridgeVersion: raw.bridgeVersion || null,
        deviceName: raw.deviceName || null,
        paired: Boolean(raw.paired),
        pairedCount: Number(raw.pairedCount || 0),
        lastPairedAt: raw.lastPairedAt || null,
        apns: raw.apns || null,
        onlineCount: Number(raw.onlineCount || 0),
        clients,
        activeModules,
        activeTools,
        mcpTools: MCP_TOOLS.map((t) => t.name),
        ...(hint ? { hint } : {}),
      };
    }
    if (name === 'iphone_calendar_list') {
      const out = await callBridgeMcp({
        op: 'invoke',
        tool: 'calendar.query',
        args: {
          ...(args.startIso ? { startIso: args.startIso } : {}),
          ...(args.endIso ? { endIso: args.endIso } : {}),
        },
      });
      if (!out?.ok) return out;
      const rawEvents = Array.isArray(out.result?.events) ? out.result.events : [];
      const events = rawEvents.map((ev) => ({
        ...ev,
        timeLabel: ev.timeLabel === '全天' ? formatAllDayLabel(ev.startIso) : ev.timeLabel,
      }));
      return {
        ok: true,
        count: events.length,
        events,
      };
    }
    if (name === 'iphone_calendar_create') {
      return stageWithOptionalWait({
        actionType: 'ios_calendar_event',
        title: args.title,
        summary: `${args.startIso} → ${args.endIso}`,
        payload: {
          title: args.title,
          startIso: args.startIso,
          endIso: args.endIso,
          ...(args.location ? { location: args.location } : {}),
          ...(args.notes ? { body: args.notes } : {}),
        },
      }, args.waitSeconds);
    }
    if (name === 'iphone_reminders_list') {
      const out = await callBridgeMcp({
        op: 'invoke',
        tool: 'reminders.query',
        args: { includeCompleted: args.includeCompleted === true },
      });
      if (!out?.ok) return out;
      const rawReminders = Array.isArray(out.result?.reminders) ? out.result.reminders : [];
      const reminders = rawReminders.map((r) => ({
        ...r,
        completed: r.completed === true || r.completed === 'true',
      }));
      return {
        ok: true,
        count: reminders.length,
        reminders,
      };
    }
    if (name === 'iphone_reminder_create') {
      return stageWithOptionalWait({
        actionType: 'ios_reminder',
        title: args.title,
        summary: args.dueIso ? `到期：${args.dueIso}` : '新建系统提醒事项',
        payload: {
          title: args.title,
          ...(args.dueIso ? { dueIso: args.dueIso } : {}),
          ...(args.notes ? { body: args.notes } : {}),
        },
      }, args.waitSeconds);
    }
    if (name === 'iphone_alarm_create') {
      return stageWithOptionalWait({
        actionType: 'ios_alarm',
        title: args.title,
        summary: args.fireIso ? `闹钟：${args.fireIso}` : `倒计时 ${args.durationSeconds || ''} 秒`,
        payload: {
          title: args.title,
          ...(args.fireIso ? { fireIso: args.fireIso } : {}),
          ...(args.durationSeconds != null ? { durationSeconds: args.durationSeconds } : {}),
        },
      }, args.waitSeconds);
    }
    if (name === 'iphone_health_summary') {
      const out = await callBridgeMcp({
        op: 'invoke',
        tool: 'health.summary',
        args: { days: Number(args.days) || 7 },
      });
      if (!out?.ok) return out;
      return { ok: true, ...(out.result || {}) };
    }
    if (name === 'iphone_contacts_search') {
      const out = await callBridgeMcp({
        op: 'invoke',
        tool: 'contacts.search',
        args: { query: args.query },
      });
      if (!out?.ok) return out;
      return { ok: true, ...(out.result || {}) };
    }
    if (name === 'iphone_maps_search_or_handoff') {
      if (args.destination) {
        const out = await callBridgeMcp({
          op: 'invoke',
          tool: 'maps.directions',
          args: { destination: args.destination, mode: args.mode || 'driving' },
        });
        if (!out?.ok) return out;
        const payload = out.widget?.payload;
        const links = payload ? {
          ...(payload.appleMapsUrl ? { appleMapsUrl: payload.appleMapsUrl } : {}),
          ...(payload.amapUrl ? { amapUrl: payload.amapUrl } : {}),
          ...(payload.baiduUrl ? { baiduUrl: payload.baiduUrl } : {}),
          ...(payload.googleUrl ? { googleUrl: payload.googleUrl } : {}),
        } : null;
        return {
          ok: true,
          ...(out.result || {}),
          ...(links && Object.keys(links).length > 0 ? { links } : {}),
        };
      }
      const out = await callBridgeMcp({
        op: 'invoke',
        tool: 'maps.search',
        args: { query: args.query || '' },
      });
      if (!out?.ok) return out;
      return {
        ok: true,
        ...(out.result || {}),
      };
    }
    if (name === 'iphone_shortcuts_list_and_run') {
      if (!args.shortcutName) {
        const [listed, recipes] = await Promise.all([
          callBridgeMcp({ op: 'invoke', tool: 'shortcuts.list', args: {} }),
          callBridgeMcp({ op: 'invoke', tool: 'shortcuts.recipes', args: {} }),
        ]);
        return {
          ok: listed?.ok !== false || recipes?.ok !== false,
          shortcuts: listed?.result ?? listed,
          recipes: recipes?.result ?? recipes,
        };
      }
      return stageWithOptionalWait({
        actionType: 'ios_shortcut',
        title: `运行捷径「${args.shortcutName}」`,
        summary: args.shortcutInput ? `传入参数：${String(args.shortcutInput).slice(0, 80)}` : '确认后拉起手机快捷指令',
        payload: {
          shortcutName: args.shortcutName,
          ...(args.shortcutInput ? { shortcutInput: args.shortcutInput } : {}),
        },
      }, args.waitSeconds);
    }
    if (name === 'iphone_combo_plan') {
      return stageWithOptionalWait({
        actionType: 'ios_combo',
        title: args.title,
        summary: args.subtitle || '',
        payload: {
          steps: Array.isArray(args.steps) ? args.steps : [],
        },
      }, args.waitSeconds);
    }
    if (name === 'iphone_request_approval') {
      const waitSec = args.waitSeconds === undefined ? 60 : Number(args.waitSeconds);
      return stageWithOptionalWait({
        actionType: 'mcp_approval',
        title: args.title,
        summary: args.summary,
        body: args.summary,
        caller: args.caller || connectedClientName || '电脑协作工具',
        riskLevel: args.riskLevel === 'standard' ? 'standard' : 'high',
        primaryLabel: args.primaryLabel || '准奏',
        fields: Array.isArray(args.fields) ? args.fields : null,
      }, waitSec);
    }
    if (name === 'iphone_check_action') {
      const actionId = String(args.actionId || '').trim();
      if (!actionId) {
        return { ok: false, code: 'invalid_request', error: '缺少 actionId' };
      }
      if (args.cancel === true) {
        const out = await callBridgeMcp({ op: 'cancel_action', actionId });
        if (!out?.ok) return out;
        return {
          ok: true,
          actionId,
          settled: true,
          approved: false,
          cancelled: true,
          timedOut: false,
          decision: 'cancelled',
          status: out.status || 'cancelled',
          receiptText: out.receiptText || '已取消',
        };
      }
      if (Number(args.waitSeconds) > 0) {
        return waitForActionSettlement(actionId, args.waitSeconds);
      }
      const check = await callBridgeMcp({ op: 'get_action', actionId });
      if (!check?.ok || !check?.action) return check;
      const base = formatSettlement(actionId, check.action.status, check.action.receiptText || '');
      return {
        ...base,
        title: check.action.title || '',
        createdAt: check.action.createdAt || null,
        updatedAt: check.action.updatedAt || null,
      };
    }
    throw new Error(`Unknown MCP tool: ${name}`);
  }

  async function handleRpc(req) {
    if (!req || typeof req !== 'object') return null;
    const { id, method, params } = req;
    if (id === undefined) return null; // notification
    try {
      if (method === 'initialize') {
        const clientName = normalizeClientCallerName(params?.clientInfo?.name);
        if (clientName) connectedClientName = clientName;
        return {
          jsonrpc: '2.0',
          id,
          result: { protocolVersion: PROTOCOL_VERSION, serverInfo: SERVER_INFO, capabilities: { tools: {} } },
        };
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
      if (method === 'tools/call') {
        const result = await callTool(params?.name, params?.arguments || {});
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            isError: result?.ok === false,
          },
        };
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
    } catch (err) {
      return { jsonrpc: '2.0', id, error: { code: -32000, message: err?.message || String(err) } };
    }
  }

  return {
    tools: MCP_TOOLS,
    callTool,
    handleRpc,
  };
}

export function runStdioServer(options = {}) {
  const mcp = createIphoneMcpServer(options);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return;
    }
    const resp = await mcp.handleRpc(req);
    if (resp) {
      process.stdout.write(`${JSON.stringify(resp)}\n`);
    }
  });
  return rl;
}
