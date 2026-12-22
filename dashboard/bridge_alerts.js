/**
 * Zero-dependency optional Telegram Bot alerting for BSC <-> Sirius Bridge ($0/month).
 * Activated only when BRIDGE_TELEGRAM_BOT_TOKEN and BRIDGE_TELEGRAM_CHAT_ID are set.
 */
const lastAlertSentByKey = new Map();
const DEFAULT_COOLDOWN_MS = 60_000;

function isTelegramConfigured() {
  return Boolean(
    String(process.env.BRIDGE_TELEGRAM_BOT_TOKEN || '').trim() &&
      String(process.env.BRIDGE_TELEGRAM_CHAT_ID || '').trim()
  );
}

async function sendBridgeAlert(title, message, { key = null, cooldownMs = DEFAULT_COOLDOWN_MS, fetchImpl = null } = {}) {
  const token = String(process.env.BRIDGE_TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.BRIDGE_TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId) {
    return { sent: false, reason: 'not_configured' };
  }

  const dedupKey = key || `${title}:${message.slice(0, 60)}`;
  const now = Date.now();
  const last = lastAlertSentByKey.get(dedupKey) || 0;
  if (cooldownMs > 0 && now - last < cooldownMs) {
    return { sent: false, reason: 'cooldown' };
  }
  lastAlertSentByKey.set(dedupKey, now);
  if (lastAlertSentByKey.size > 500) {
    const oldest = lastAlertSentByKey.keys().next().value;
    if (oldest !== undefined) lastAlertSentByKey.delete(oldest);
  }

  const text = `[Sirius BSC Bridge] ${title}\n${message}`.slice(0, 3900);
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { sent: false, reason: 'no_fetch' };
  }

  try {
    const resp = await doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
    });
    return { sent: Boolean(resp && resp.ok), status: resp ? resp.status : 0 };
  } catch (err) {
    return { sent: false, error: err.message };
  }
}

function maskAddressForAlert(addr) {
  const s = String(addr || '').trim();
  if (!s) return '?';
  if (s.length <= 12) return s;
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function resetAlertCooldownsForTests() {
  lastAlertSentByKey.clear();
}

module.exports = {
  isTelegramConfigured,
  sendBridgeAlert,
  maskAddressForAlert,
  resetAlertCooldownsForTests,
};
