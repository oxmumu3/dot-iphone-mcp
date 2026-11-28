import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  getApnsDeliveryStatus,
  sendApnsNotification,
  sendLiveActivityPush,
  sendWidgetKitPush,
} from './apns-sender.mjs';
import { atomicWriteJson } from './config.mjs';
import { scanSensitiveOutboundPayload } from './sentinel-guard.mjs';

const DEFAULT_RHYTHM = {
  mode: 'normal',
  morningTime: '08:30',
  delayedMorningTime: '09:45',
  calendarAuthorized: false,
  remindersAuthorized: false,
  healthRhythmEnabled: false,
  focusFilterEnabled: false,
  contextMode: 'full_local',
  collectorAddress: '',
  interruptLevel: null,
};

function sanitizeText(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/\r\n/g, '\n').trim();
  return cleaned || fallback;
}

function buildActionWidget(item) {
  return {
    id: item.widgetId || `wdg-${item.actionId}`,
    kind: 'action_confirm',
    title: item.title || '待你拍板',
    subtitle: item.subtitle || '',
    actionId: item.actionId,
    actionType: item.actionType || 'mcp_approval',
    riskLevel: item.riskLevel || 'standard',
    status: item.status || 'pending',
    primaryLabel: item.primaryLabel || '准奏',
    fields: Array.isArray(item.fields) ? item.fields : undefined,
    payload: item.payload && typeof item.payload === 'object' ? item.payload : undefined,
    receiptText: item.receiptText || undefined,
  };
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return out;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function assertNoSecretsInValue(actionType, value) {
  const joined = collectStrings(value).join('\n');
  if (!joined) return;
  const res = scanSensitiveOutboundPayload({
    actionType,
    payload: { body: joined },
  });
  if (!res.ok) {
    const err = new Error(res.error || 'Sentinel 安全门已拦截敏感信息');
    err.code = res.code || 'SENTINEL_SECRET_BLOCKED';
    err.httpStatus = 400;
    throw err;
  }
}

export class StandaloneBridgeStore extends EventEmitter {
  constructor({
    stateDir,
    deviceName = 'Mac',
    execOverrides = {},
    fetchImpl = globalThis.fetch,
    env = process.env,
  } = {}) {
    super();
    this.stateDir = stateDir;
    this.deviceName = deviceName;
    this.execOverrides = execOverrides || {};
    this.fetchImpl = fetchImpl;
    this.env = env;
    this.statePath = path.join(this.stateDir, 'standalone-state.json');
    this.state = this.#loadState();
    this.presenceClients = new Map();
  }

  #loadState() {
    let raw = null;
    try {
      if (fs.existsSync(this.statePath)) {
        raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      }
    } catch {
      raw = null;
    }
    const messages = Array.isArray(raw?.messages) && raw.messages.length > 0
      ? raw.messages
      : [
          {
            id: `msg-welcome-${randomUUID()}`,
            role: 'assistant',
            text: 'iPhone MCP 通道已就绪。请在「连接」页打开希望授权的系统权限；之后在电脑端的任意 Agent（Hermes / Claude Code / Codex / Cursor / OpenClaw）直接下达指令即可，涉及写入或高危操作的确认卡会实时推到这里与锁屏灵动岛。',
            createdAt: new Date().toISOString(),
            tier: 'tier_a',
            source: 'mcp',
          },
        ];
    return {
      pendingActions: Array.isArray(raw?.pendingActions) ? raw.pendingActions : [],
      apnsDevices: Array.isArray(raw?.apnsDevices) ? raw.apnsDevices : [],
      messages,
      reminders: Array.isArray(raw?.reminders) ? raw.reminders : [],
      welcomeDismissed: raw?.welcomeDismissed === true,
      rhythm: { ...DEFAULT_RHYTHM, ...(raw?.rhythm && typeof raw.rhythm === 'object' ? raw.rhythm : {}) },
    };
  }

  #saveState() {
    atomicWriteJson(this.statePath, this.state);
  }

  getPushDeliveryStatus(devices = this.state.apnsDevices) {
    return getApnsDeliveryStatus({ devices, env: this.env });
  }

  registerPushDevice({
    token = null,
    environment = 'production',
    deviceName = 'iPhone',
    platform = 'ios',
    liveActivityPushToStartToken = null,
    widgetPushToken = null,
  } = {}) {
    const cleanToken = typeof token === 'string' && /^[a-f0-9]{64,256}$/i.test(token.trim())
      ? token.trim().toLowerCase()
      : null;
    const cleanWidgetToken = typeof widgetPushToken === 'string' && /^[a-f0-9]{64,256}$/i.test(widgetPushToken.trim())
      ? widgetPushToken.trim().toLowerCase()
      : null;
    const cleanLaToken = typeof liveActivityPushToStartToken === 'string' && /^[a-f0-9]{64,256}$/i.test(liveActivityPushToStartToken.trim())
      ? liveActivityPushToStartToken.trim().toLowerCase()
      : null;

    if (!cleanToken && !cleanWidgetToken && !cleanLaToken) {
      return { ok: false, error: 'Invalid APNs token' };
    }

    const env = environment === 'sandbox' || environment === 'development' ? 'sandbox' : 'production';
    const cleanPlat = platform === 'ios' ? 'ios' : String(platform || 'ios');
    const cleanName = sanitizeText(deviceName, 'iPhone').slice(0, 48);
    const nowIso = new Date().toISOString();

    const list = this.state.apnsDevices;
    let entry = list.find((d) =>
      (cleanToken && d.token === cleanToken)
      || (cleanLaToken && d.liveActivityPushToStartToken === cleanLaToken)
      || (cleanWidgetToken && d.widgetPushToken === cleanWidgetToken)
      || (cleanName && d.deviceName === cleanName && d.platform === cleanPlat)
    );
    if (!entry) {
      entry = {
        token: cleanToken,
        widgetPushToken: cleanWidgetToken,
        liveActivityPushToStartToken: cleanLaToken,
        environment: env,
        deviceName: cleanName,
        platform: cleanPlat,
        registeredAt: nowIso,
      };
      list.unshift(entry);
    } else {
      if (cleanToken) entry.token = cleanToken;
      if (cleanWidgetToken) entry.widgetPushToken = cleanWidgetToken;
      if (cleanLaToken) entry.liveActivityPushToStartToken = cleanLaToken;
      entry.environment = env;
      entry.deviceName = cleanName;
      entry.updatedAt = nowIso;
    }
    this.state.apnsDevices = list.slice(0, 8);
    this.#saveState();
    return {
      ok: true,
      registeredCount: this.state.apnsDevices.length,
      liveActivityOnly: !cleanToken && Boolean(cleanLaToken),
      pushDelivery: this.getPushDeliveryStatus(),
    };
  }

  recordClientPresence({ clientId, platform = 'ios', surface = 'foreground', active = true } = {}) {
    if (!clientId) return { ok: false, error: 'Missing clientId' };
    this.presenceClients.set(String(clientId), {
      clientId: String(clientId),
      platform,
      surface,
      active: active !== false,
      updatedAt: new Date().toISOString(),
    });
    return { ok: true };
  }

  listPendingActions() {
    return this.state.pendingActions
      .filter((item) => item && item.status === 'pending')
      .map((item) => ({
        ...buildActionWidget(item),
        createdAt: item.createdAt || null,
        updatedAt: item.updatedAt || null,
        caller: item.caller || null,
      }));
  }

  getPendingAction(actionId) {
    const id = String(actionId || '').trim();
    const item = this.state.pendingActions.find((a) => a && a.actionId === id);
    if (!item) return null;
    return {
      ...buildActionWidget(item),
      createdAt: item.createdAt || null,
      updatedAt: item.updatedAt || null,
      caller: item.caller || null,
    };
  }

  async #pushApnsAlert(args) {
    const iosDevices = (this.state.apnsDevices || []).filter(
      (d) => (!d?.platform || d.platform === 'ios') && typeof d.token === 'string' && /^[a-f0-9]{64,256}$/i.test(d.token),
    );
    if (!iosDevices.length) return { ok: false, skipped: 'no_devices', sent: 0 };
    const res = await sendApnsNotification({
      devices: iosDevices,
      ...args,
      env: this.env,
      fetchImpl: this.fetchImpl,
      ...(typeof this.execOverrides?.sendApnsImpl === 'function' ? { requestImpl: this.execOverrides.sendApnsImpl } : {}),
    });
    if (res?.staleTokens?.length) {
      const stale = new Set(res.staleTokens);
      this.state.apnsDevices = this.state.apnsDevices
        .map((d) => (d?.token && stale.has(d.token) ? { ...d, token: null } : d))
        .filter((d) => d && (d.token || d.widgetPushToken || d.liveActivityPushToStartToken));
      this.#saveState();
    }
    return res;
  }

  async #pushLiveActivityApproval(widget) {
    const iosDevices = (this.state.apnsDevices || []).filter(
      (d) => (!d?.platform || d.platform === 'ios')
        && typeof d.liveActivityPushToStartToken === 'string'
        && /^[a-f0-9]{64,256}$/i.test(d.liveActivityPushToStartToken),
    );
    if (!iosDevices.length) return { ok: false, skipped: 'no_live_activity_tokens', sent: 0 };
    const appleRefSec = Math.floor(Date.now() / 1000) - 978_307_200;
    const res = await sendLiveActivityPush({
      devices: iosDevices,
      event: 'start',
      attributesType: 'DotApprovalActivityAttributes',
      attributes: {
        actionId: widget.actionId,
        actionType: widget.actionType || 'mcp_approval',
        title: widget.title || '待你拍板',
        summary: widget.subtitle || '',
        deviceName: this.deviceName || 'Mac',
        riskLevel: widget.riskLevel || 'standard',
        primaryLabel: widget.primaryLabel || '准奏',
        ...(widget.payload ? { payloadJson: JSON.stringify(widget.payload) } : {}),
      },
      contentState: {
        status: 'pending',
        receiptText: '',
        updatedAt: appleRefSec,
      },
      title: widget.title || '待你拍板',
      body: widget.subtitle || '等待手机端准奏',
      env: this.env,
      fetchImpl: this.fetchImpl,
      ...(typeof this.execOverrides?.sendLiveActivityPushImpl === 'function'
        ? { requestImpl: this.execOverrides.sendLiveActivityPushImpl }
        : {}),
    });
    if (res?.staleLiveActivityTokens?.length) {
      const stale = new Set(res.staleLiveActivityTokens);
      this.state.apnsDevices = this.state.apnsDevices
        .map((d) => (d?.liveActivityPushToStartToken && stale.has(d.liveActivityPushToStartToken)
          ? { ...d, liveActivityPushToStartToken: null }
          : d))
        .filter((d) => d && (d.token || d.widgetPushToken || d.liveActivityPushToStartToken));
      this.#saveState();
    }
    return res;
  }

  async #pushWidgetKitBestEffort() {
    const iosDevices = (this.state.apnsDevices || []).filter(
      (d) => typeof d?.widgetPushToken === 'string' && /^[a-f0-9]{64,256}$/i.test(d.widgetPushToken),
    );
    if (!iosDevices.length) return { ok: false, skipped: 'no_widget_push_tokens', sent: 0 };
    return sendWidgetKitPush({ devices: iosDevices, env: this.env, fetchImpl: this.fetchImpl });
  }

  async stageMcpApproval({
    actionType = 'mcp_approval',
    title = '外部协作拍板请求',
    summary = '',
    body = '',
    primaryLabel = '准奏',
    riskLevel = 'high',
    caller = '电脑协作工具',
    fields = null,
    payload = {},
  } = {}) {
    const allowedTypes = new Set([
      'mcp_approval',
      'ios_calendar_event',
      'ios_reminder',
      'ios_alarm',
      'ios_shortcut',
      'ios_combo',
    ]);
    const cleanType = allowedTypes.has(actionType) ? actionType : 'mcp_approval';
    const extraPayload = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    const flatPayload = {};
    for (const [k, v] of Object.entries(extraPayload)) {
      if (v === undefined || v === null) continue;
      flatPayload[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }

    assertNoSecretsInValue(cleanType, [title, summary, body, caller, fields, flatPayload]);

    const cleanTitle = sanitizeText(title, '外部协作拍板请求').slice(0, 120);
    const cleanSummary = sanitizeText(summary || body || cleanTitle, cleanTitle).slice(0, 240);
    const cleanBody = sanitizeText(body || summary, '').slice(0, 600);
    const cleanCaller = sanitizeText(caller, '电脑协作工具').slice(0, 32);
    const cleanPrimary = sanitizeText(primaryLabel, '准奏').slice(0, 24);
    const cleanRisk = riskLevel === 'standard' ? 'standard' : 'high';
    const cleanFields = Array.isArray(fields)
      ? fields
          .filter((f) => f && typeof f === 'object' && typeof f.label === 'string' && f.value !== undefined)
          .slice(0, 6)
          .map((f) => ({ label: String(f.label).slice(0, 32), value: String(f.value).slice(0, 160) }))
      : undefined;

    const nowIso = new Date().toISOString();
    const actionId = `act-${randomUUID()}`;
    const item = {
      actionId,
      widgetId: `wdg-${actionId}`,
      actionType: cleanType,
      title: cleanTitle,
      subtitle: cleanSummary,
      body: cleanBody,
      primaryLabel: cleanPrimary,
      riskLevel: cleanRisk,
      caller: cleanCaller,
      fields: cleanFields,
      payload: Object.keys(flatPayload).length ? flatPayload : undefined,
      status: 'pending',
      receiptText: '',
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.state.pendingActions.unshift(item);
    this.state.pendingActions = this.state.pendingActions.slice(0, 100);

    const widget = buildActionWidget(item);
    const lead = cleanType === 'mcp_approval' ? `${cleanCaller} 请求手机端审批` : `${cleanCaller} 请求手机端确认`;
    this.state.messages.push({
      id: `msg-${randomUUID()}`,
      role: 'assistant',
      text: lead,
      createdAt: nowIso,
      tier: 'tier_c',
      source: 'mcp',
      widgets: [widget],
    });
    if (this.state.messages.length > 100) {
      this.state.messages = this.state.messages.slice(-100);
    }

    this.#saveState();
    this.emit('change', this.getSnapshot());
    this.emit('approval_staged', widget);

    const laRes = await this.#pushLiveActivityApproval(widget).catch(() => ({ ok: false, sent: 0 }));
    if (!(laRes?.ok && Number(laRes.sent) > 0)) {
      this.#pushApnsAlert({
        title: widget.title || '待你拍板',
        body: cleanSummary || '有一项操作等待你在手机上确认',
        deepLink: `dotmobile://approval/${widget.actionId}`,
        category: 'DOT_APPROVAL',
        mutableContent: true,
        interruptionLevel: cleanRisk === 'high' ? 'time-sensitive' : 'active',
        threadId: `dot-approval-${widget.actionId}`,
        collapseId: `dot-approval-${widget.actionId}`,
        extra: {
          kind: 'approval',
          actionId: widget.actionId,
          actionType: widget.actionType,
          riskLevel: cleanRisk,
          primaryLabel: cleanPrimary,
          subtitle: cleanSummary.slice(0, 180),
          fields: (cleanFields || []).slice(0, 5),
          bodyPreview: cleanBody.slice(0, 600),
          caller: cleanCaller,
          senderId: 'dot-sentinel',
          senderName: cleanRisk === 'high' ? 'Dot · 高危确认' : 'Dot · 待你准奏',
          senderBadge: cleanRisk === 'high' ? 'warn' : 'approval',
        },
      }).catch(() => {});
    }
    void this.#pushWidgetKitBestEffort().catch(() => {});

    return {
      ok: true,
      actionId,
      action: this.getPendingAction(actionId),
      widget,
      pushDelivery: this.getPushDeliveryStatus(),
    };
  }

  async confirmPendingAction({ actionId, decision = 'approve', clientExecuted = false, receiptText = '' } = {}) {
    const id = String(actionId || '').trim();
    const pending = this.state.pendingActions.find((a) => a && a.actionId === id);
    if (!pending) {
      return { ok: false, error: '未找到该待确认动作' };
    }
    if (decision !== 'approve' && decision !== 'cancel') {
      return { ok: false, error: '未知确认操作' };
    }

    if (pending.status === 'pending') {
      if (decision === 'cancel') {
        pending.status = 'cancelled';
        pending.receiptText = sanitizeText(receiptText, '已取消');
      } else if (pending.actionType === 'mcp_approval') {
        pending.status = 'executed';
        pending.receiptText = sanitizeText(receiptText, '主人已在手机端准奏放行');
      } else {
        if (!clientExecuted) {
          return { ok: false, error: '等待手机系统写入回执', status: 'pending', snapshot: this.getSnapshot() };
        }
        pending.status = 'executed';
        pending.receiptText = sanitizeText(receiptText, '手机已回报写入成功');
      }
      pending.updatedAt = new Date().toISOString();
      for (const msg of this.state.messages) {
        if (!Array.isArray(msg.widgets)) continue;
        for (const w of msg.widgets) {
          if (w && w.actionId === id) {
            w.status = pending.status;
            w.receiptText = pending.receiptText;
          }
        }
      }
      this.#saveState();
      this.emit('change', this.getSnapshot());
      this.emit('approval_resolved', buildActionWidget(pending));
      void this.#pushWidgetKitBestEffort().catch(() => {});
    }

    return {
      ok: true,
      actionId: id,
      status: pending.status,
      receiptText: pending.receiptText,
      snapshot: this.getSnapshot(),
    };
  }

  #connectorsList() {
    return [
      {
        id: 'mac_bridge',
        group: 'mac_base',
        title: 'dot-iphone-mcp',
        subtitle: '本地 MCP 手机守护桥',
        boundaryNote: '仅响应已配对手机与本机 loopback MCP 调用',
        connected: true,
        enabled: true,
        statusText: '已连接',
        canToggle: false,
      },
    ];
  }

  getConnectorsPayload() {
    const connectors = this.#connectorsList();
    return {
      ok: true,
      connectors,
      enabledCount: connectors.filter((c) => c.enabled).length,
      totalCount: connectors.length,
      contextMode: 'curated_only',
      mountedWorkspaces: [],
    };
  }

  handleStandaloneChat({ text = '', clientRequestId = null } = {}) {
    const cleanText = sanitizeText(text, '').slice(0, 1000);
    const nowIso = new Date().toISOString();
    if (cleanText) {
      this.state.messages.push({
        id: `msg-u-${clientRequestId || randomUUID()}`,
        role: 'user',
        text: cleanText,
        createdAt: nowIso,
        tier: 'tier_a',
        source: 'mobile',
      });
    }
    const pendingCount = this.state.pendingActions.filter((a) => a && a.status === 'pending').length;
    let reply;
    if (/支持哪些|能力|工具/.test(cleanText)) {
      reply = [
        '当前通过 dot-iphone-mcp 共提供 13 项 iPhone 原生能力：',
        '1) 直接只读（7 项）：在线状态、日历查询、提醒列表、Apple 健康本机摘要、通讯录搜索、地图搜索/导航链接、快捷指令列表；',
        '2) 必须准奏（6 项）：写日历、写提醒、设闹钟/倒计时、跑快捷指令、多步组合卡、高危操作锁屏灵动岛审批。',
      ].join('\n');
    } else if (/如何连接|怎么连|配对|Hermes|Claude|Codex|OpenClaw|Cursor/i.test(cleanText)) {
      reply = '只需在电脑上给你的 Agent（Hermes / Claude Code / Codex / OpenClaw / Cursor）发一句话：“请全局安装 @oxmumu3/dot-iphone-mcp，启动本地桥常驻并挂成你的 iphone MCP 工具，再跑 dot-iphone-mcp pair 把 6 位配对码发我”，然后在 App「连接 -> 管理连接」输入即可。';
    } else if (pendingCount > 0) {
      reply = `当前有 ${pendingCount} 项待确认操作（已在主对话与灵动岛就绪）。dot-iphone-mcp 是独立 MCP 桥接通道，自由对话与调度请直接在电脑端的 AI Agent（如 Hermes / Claude Code / Codex）中发起。`;
    } else {
      reply = '当前正以独立 MCP 模式连接电脑端 Agent。本通道不内置云端对话模型，请在电脑上的 Hermes / Claude Code / Codex / Cursor 里直接发指令，日历写入、闹钟或高危动作会自动推到这里由你准奏。';
    }
    this.state.messages.push({
      id: `msg-a-${randomUUID()}`,
      role: 'assistant',
      text: reply,
      createdAt: new Date().toISOString(),
      tier: 'tier_a',
      source: 'mcp',
    });
    if (this.state.messages.length > 100) {
      this.state.messages = this.state.messages.slice(-100);
    }
    this.#saveState();
    const snapshot = this.getSnapshot();
    this.emit('change', snapshot);
    return {
      ok: true,
      tier: 'tier_a',
      reply,
      messages: this.state.messages,
      snapshot,
    };
  }

  manageReminder({ action = 'add', id = null, text = '', timeLabel = '', sourceLabel = '手机记事' } = {}) {
    const op = String(action || '').trim();
    if (op === 'add') {
      const cleanText = sanitizeText(text, '').slice(0, 240);
      if (cleanText) {
        this.state.reminders.unshift({
          id: `rem-${randomUUID()}`,
          timeLabel: sanitizeText(timeLabel, '今天').slice(0, 32),
          text: cleanText,
          sourceLabel: sanitizeText(sourceLabel, '手机记事').slice(0, 24),
          done: false,
        });
        this.state.reminders = this.state.reminders.slice(0, 50);
      }
    } else if (op === 'toggle' && id) {
      const target = this.state.reminders.find((r) => r && r.id === id);
      if (target) target.done = !target.done;
    } else if (op === 'delete' && id) {
      this.state.reminders = this.state.reminders.filter((r) => r && r.id !== id);
    }
    this.#saveState();
    const snapshot = this.getSnapshot();
    this.emit('change', snapshot);
    return { ok: true, snapshot };
  }

  handleTodayAct({ cardId = '', action = 'complete' } = {}) {
    if (!cardId || cardId === 'mcp-welcome-card') {
      this.state.welcomeDismissed = action !== 'reopen';
      this.#saveState();
    }
    const snapshot = this.getSnapshot();
    this.emit('change', snapshot);
    return {
      ok: true,
      reply: '已更新欢迎卡片状态。',
      snapshot,
    };
  }

  getSnapshot({ deviceName = this.deviceName } = {}) {
    const nowIso = new Date().toISOString();
    const pendingList = this.state.pendingActions.filter((a) => a && a.status === 'pending');
    const pendingCount = pendingList.length;
    const executedCount = this.state.pendingActions.filter((a) => a && a.status === 'executed').length;
    const newestPending = pendingList[0] || null;
    const guideMarkdown = [
      '### 独立 MCP 模式使用指南',
      '',
      '- 本机桥已就绪，电脑上的 Hermes / Claude Code / Codex / Cursor / OpenClaw 可随时调用 iPhone 能力。',
      '- 请前往「连接」页打开你愿意授权的 iPhone 系统权限（日历、提醒事项、闹钟、健康摘要、通讯录、地图导航、快捷指令）。',
      '- 任何写入操作与高危动作都会受 Sentinel 安全门约束，并推送「准奏 / 取消」卡片到此 App 与锁屏灵动岛。',
    ].join('\n');
    const welcomeDossier = {
      id: 'mcp-welcome-card',
      title: pendingCount > 0 ? `待你拍板：${newestPending?.title || `${pendingCount} 项请求`}` : 'iPhone MCP 通道已就绪',
      kind: 'dossier',
      whyHere: pendingCount > 0 ? '来自电脑端 Agent 的审批或系统写入请求' : '电脑端 AI Agent 已接入你的 iPhone 工具箱',
      workspaceTitle: 'dot-iphone-mcp',
      status: pendingCount > 0 ? 'wait' : 'done',
      statusLabel: pendingCount > 0 ? '待拍板' : '已连通',
      summary: pendingCount > 0
        ? (newestPending?.subtitle || `当前有 ${pendingCount} 项待确认操作，请点开准奏或取消。`)
        : '点开「连接」页开启日历、闹钟、健康或快捷指令权限，即可让电脑端 Agent 直接调用并推送灵动岛准奏。',
      category: 'work',
      source: 'dot',
      updatedAt: nowIso,
      relativeTime: '刚刚',
      timeline: [],
      artifactKind: 'doc',
      artifactMarkdown: guideMarkdown,
      messages: [],
    };
    const todayFocus = {
      id: 'mcp-welcome-card',
      kind: 'dossier',
      eyebrow: pendingCount > 0 ? '待你准奏' : 'MCP · 已连通',
      whyNow: pendingCount > 0 ? `${pendingCount} 项请求等待你的确认` : '已配对独立 MCP 手机桥',
      title: welcomeDossier.title,
      summary: welcomeDossier.summary,
      draftSlip: '',
      primaryActionLabel: '查看指南',
      secondaryActionLabel: '已读知晓',
      dossierId: 'mcp-welcome-card',
      category: 'work',
      status: pendingCount > 0 ? 'pending' : 'done',
      updatedAt: nowIso,
      artifactMarkdown: guideMarkdown,
    };
    const showWelcomeCard = pendingCount > 0 || !this.state.welcomeDismissed;
    return {
      generatedAt: nowIso,
      deviceName: sanitizeText(deviceName, 'Mac'),
      dshDetected: false,
      greetingTitle: pendingCount > 0 ? `有 ${pendingCount} 项待你拍板` : 'iPhone MCP 通道已就绪',
      rhythmBanner: pendingCount > 0 ? `${pendingCount} 件事等待手机端确认` : '当前无待处理审批，电脑 Agent 可随时调用手机工具。',
      spokenBriefingText: pendingCount > 0 ? `当前有 ${pendingCount} 项待你拍板的请求。` : 'iPhone MCP 桥接服务已连接。',
      rhythm: { ...this.state.rhythm },
      counts: {
        wait: pendingCount,
        run: 0,
        done: executedCount,
      },
      firstAha: {
        headline: `已连接「${sanitizeText(deviceName, 'Mac')}」`,
        subheadline: '通过 App Store DSH Dot 为本地 AI 编程助手提供实时只读工具与锁屏灵动岛准奏。',
        workspaceCount: 0,
        workspaceSummary: '',
        activeDossierCount: showWelcomeCard ? (pendingCount > 0 ? pendingCount : 1) : 0,
        pendingDecisionTitle: pendingCount > 0 ? (newestPending?.title || '待你拍板') : 'iPhone MCP 通道已就绪',
        bullets: [
          '支持日历、提醒事项、闹钟、通讯录、健康、地图与快捷指令',
          '所有敏感写入与高危审批均受 Sentinel 安全门与灵动岛二次确认保护',
        ],
      },
      todayFocus: showWelcomeCard ? todayFocus : null,
      secondaryQueue: [],
      scheduleItems: [],
      dossiers: showWelcomeCard ? [welcomeDossier] : [],
      traits: [],
      notes: [],
      messages: this.state.messages,
      routines: [],
      suggestedPrompts: [
        '支持哪些 iPhone 能力与审批？',
        '如何连接 Hermes / Claude Code / Codex？',
      ],
      carouselCards: showWelcomeCard ? [welcomeDossier] : [],
      reminders: this.state.reminders,
      memoryItems: [],
      connectors: this.#connectorsList(),
      proactiveSettings: {
        cadence: 'off',
        autoPrebake: false,
        dailyPrebakeCap: 0,
        dailyPushCap: 0,
        quietHours: { start: '23:00', end: '08:00' },
        preventIdleSleep: true,
        pushWhenActive: false,
        strictRelayPushPrivacy: false,
      },
      pendingInputs: [],
      authorizedWorkspaces: [],
    };
  }
}
