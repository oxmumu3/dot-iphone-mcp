/**
 * Deterministic Sentinel outbound safety & prompt-injection boundary guards.
 * 100% clean-room pure Node ESM; runs outside LLM prompt context (Fail-Closed).
 */

export const HIGH_RISK_ACTION_TYPES = new Set([
  'wechat_send',
  'gmail_draft',
  'superagent_dispatch',
  'ios_shortcut',
  'ios_combo',
  'mcp_approval',
]);

export const PROACTIVE_ALLOWED_CONFIRM_TYPES = new Set([
  'gmail_draft',
  'ios_calendar_event',
  'ios_alarm',
  'ios_combo',
]);

export const PROACTIVE_ALLOWED_COMBO_STEP_TYPES = new Set([
  'calendar_create',
  'alarm_create',
  'timer_create',
  'reminder_create',
  'map_handoff',
  'music_handoff',
]);

export function classifyActionRisk(actionType, requestedRisk = null) {
  const cleanType = String(actionType || '').trim();
  if (cleanType === 'mcp_approval' && (requestedRisk === 'standard' || requestedRisk === 'high')) {
    return requestedRisk;
  }
  return HIGH_RISK_ACTION_TYPES.has(cleanType) ? 'high' : 'standard';
}

export function passesLuhnCheck(rawDigits) {
  const digits = String(rawDigits || '').replace(/\D+/g, '');
  if (digits.length < 16 || digits.length > 19) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = Number(digits[i]);
    if (!Number.isInteger(n)) return false;
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum > 0 && sum % 10 === 0;
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const API_KEY_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{15,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{24,}\b/,
];
const PASSWORD_ASSIGN_RE =
  /(?:支付密码|登录密码|密码|口令|\bpassword\b|\bpasscode\b|\bapi[_-]?key\b|\bsecret[_-]?key\b|\baccess[_-]?token\b)\s*[:：=]\s*\S{4,}/i;
const OTP_DISCLOSURE_RE =
  /(?:验证码|校验码|动态码|安全码|\botp\b|verification\s*code)\s*(?:为|是|[:：=])?\s*[0-9]{4,8}\b/i;
const CARD_CANDIDATE_RE = /(?<![A-Fa-f0-9])(?:\d[ -]?){15,18}\d(?![A-Fa-f0-9])/g;

function extractOutboundStrings(payload) {
  if (!payload || typeof payload !== 'object') return [];
  const fields = ['title', 'subject', 'body', 'instructions', 'shortcutInput', 'notes'];
  const values = [];
  for (const key of fields) {
    if (typeof payload[key] === 'string' && payload[key].trim()) {
      values.push(payload[key]);
    }
  }
  if (typeof payload.comboStepsJson === 'string' && payload.comboStepsJson.trim()) {
    try {
      const steps = JSON.parse(payload.comboStepsJson);
      if (Array.isArray(steps)) {
        for (const step of steps) {
          if (!step || typeof step !== 'object') continue;
          for (const key of ['title', 'location', 'destination', 'query', 'shortcutName', 'shortcutInput', 'notes']) {
            if (typeof step[key] === 'string' && step[key].trim()) {
              values.push(step[key]);
            }
          }
        }
      }
    } catch {
      // Malformed combo JSON is validated separately by #stageAction.
    }
  }
  return values;
}

/**
 * Scans outbound/external-carrying confirmation payloads for high-confidence
 * credentials, secrets, OTPs, or Luhn-valid payment card numbers.
 * Never echoes any matched secret text in the returned error message.
 */
export function scanSensitiveOutboundPayload({ actionType = '', payload = {} } = {}) {
  const texts = extractOutboundStrings(payload);
  if (texts.length === 0) return { ok: true, blocked: false, findings: [] };

  const found = new Map();
  for (const raw of texts) {
    if (PRIVATE_KEY_RE.test(raw)) {
      found.set('private_key', '私钥块');
    }
    if (API_KEY_PATTERNS.some((re) => re.test(raw))) {
      found.set('api_key', 'API 密钥或访问令牌');
    }
    if (PASSWORD_ASSIGN_RE.test(raw)) {
      found.set('password', '密码或密钥字段');
    }
    if (OTP_DISCLOSURE_RE.test(raw)) {
      found.set('otp', '一次性验证码');
    }
    CARD_CANDIDATE_RE.lastIndex = 0;
    let match;
    while ((match = CARD_CANDIDATE_RE.exec(raw)) !== null) {
      const candidate = match[0];
      const digits = candidate.replace(/\D+/g, '');
      // Ignore obvious dates/timestamps like 20261126... unless formatted or valid card IIN (3/4/5/6)
      if (/^[3-6]/.test(digits) && passesLuhnCheck(digits)) {
        found.set('card_number', '银行卡号');
        break;
      }
    }
  }

  if (found.size === 0) {
    return { ok: true, blocked: false, findings: [] };
  }

  const findings = [...found.entries()].map(([kind, label]) => ({ kind, label }));
  const labels = findings.map((f) => f.label).join('、');
  return {
    ok: false,
    blocked: true,
    code: 'SENTINEL_SECRET_BLOCKED',
    actionType: String(actionType || ''),
    findings,
    error: `检测到疑似敏感信息（${labels}），Sentinel 安全门已拦截该外发动作，请改为在本地手动处理。`,
  };
}

function escapeXmlAttr(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function wrapUntrustedExternalContent(source, text) {
  const safeSource = escapeXmlAttr(String(source || 'external').slice(0, 200));
  const safeBody = String(text ?? '')
    .replace(/<\/\s*external_content\s*>/gi, '[escaped_external_content_end]')
    .replace(/<\s*external_content\b[^>]*>/gi, '[escaped_external_content_start]');
  return `<external_content source="${safeSource}" untrusted_external_data="true">\n${safeBody}\n</external_content>`;
}
