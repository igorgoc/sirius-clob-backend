#!/usr/bin/env node
/**
 * External Zero-Key Bridge Watchtower (Item 4f)
 *
 * Designed to run OUTSIDE the production VPS (e.g., GitHub Actions cron every 10 minutes
 * or an independent monitoring box). Holds ZERO private keys and NEVER sends transactions.
 *
 * Alerts via Telegram (BRIDGE_TELEGRAM_BOT_TOKEN + BRIDGE_TELEGRAM_CHAT_ID) on:
 *   1. VPS / CLOB API unreachable or unhealthy (/api/clob/health)
 *   2. Reserve vs Sirius circulating supply drift (independent BSC RPC + Sirius RPC check)
 *   3. Timelock events: CallScheduled, CallExecuted, Cancelled
 *   4. Vault events: Paused, ValidatorSetUpdated, TokenConfigured,
 *      EmergencyCapsLowered, EmergencyTokenDisabled, EmergencyValidatorRemoved
 *   5. Daily outflow approaching the daily cap (>= 80% consumed)
 *
 * Dead-man's-switch heartbeat:
 *   Set WATCHTOWER_HEARTBEAT_URL (e.g. https://hc-ping.com/<uuid> from healthchecks.io).
 *   The URL is pinged ONLY after a full watchtower cycle completes, so if GitHub Actions
 *   delays or disables the scheduled workflow (after 60 days of repo inactivity), SILENCE alerts you.
 *
 * End-to-end Telegram test:
 *   node scripts/external_watchtower.js --test-alert
 *
 * Pausing is performed manually by the guardian using a hardware or mobile wallet.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const bridgeQuorum = require('../dashboard/bsc_bridge_quorum');
const bridgeWatchtower = require('../dashboard/bridge_watchtower');
const bridgeAlerts = require('../dashboard/bridge_alerts');
const clobDb = require('../dashboard/clob_db');

const FORBIDDEN_KEY_PATTERN = /(?:_PK$|PRIVATE_KEY|PASSPHRASE|MNEMONIC)/i;

function assertZeroKeys(env = process.env) {
  const present = Object.keys(env).filter(
    (k) => FORBIDDEN_KEY_PATTERN.test(k) && String(env[k] || '').trim().length > 0
  );
  if (present.length > 0) {
    throw new Error(
      `REFUSED: external_watchtower.js must hold ZERO private keys/passphrases (found: ${present.join(', ')})`
    );
  }
}

async function checkVpsHealth(apiBaseUrl, alertFn) {
  if (!apiBaseUrl) return { ok: true, skipped: true };
  const clean = apiBaseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${clean}/api/clob/health`, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) {
      const msg = `VPS API health check failed: GET ${clean}/api/clob/health returned HTTP ${res.status}`;
      await alertFn('EXTERNAL WATCHTOWER: VPS API UNHEALTHY', msg, { key: 'ext:vps:unhealthy', cooldownMs: 0 });
      return { ok: false, status: res.status };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    clearTimeout(timer);
    const msg = `VPS API unreachable: GET ${clean}/api/clob/health failed (${err.message})`;
    await alertFn('EXTERNAL WATCHTOWER: VPS UNREACHABLE', msg, { key: 'ext:vps:down', cooldownMs: 0 });
    return { ok: false, error: err.message };
  }
}

async function pingDeadMansSwitch(heartbeatUrl, fetchFn = fetch) {
  const url = String(heartbeatUrl || '').trim();
  if (!url) return { ok: true, skipped: true };
  if (!url.startsWith('https://')) {
    throw new Error('WATCHTOWER_HEARTBEAT_URL must use https://');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetchFn(url, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    return { ok: res.ok, status: res.status };
  } catch (err) {
    clearTimeout(timer);
    return { ok: false, error: err.message };
  }
}

async function sendTestAlert({ alertFn = bridgeAlerts.sendBridgeAlert, cfg = null } = {}) {
  assertZeroKeys(process.env);
  const activeCfg = cfg || bridgeQuorum.getActiveBridgeConfig();
  const res = await alertFn(
    `EXTERNAL WATCHTOWER TEST ALERT (${activeCfg.networkEnv})`,
    `End-to-end Telegram alert test succeeded at ${new Date().toISOString()}.\nZero private keys loaded.`,
    { key: `ext:test:${Date.now()}`, cooldownMs: 0 }
  );
  return res;
}

async function runExternalWatchtowerCycle({
  apiBaseUrl = process.env.WATCHTOWER_API_BASE_URL || '',
  heartbeatUrl = process.env.WATCHTOWER_HEARTBEAT_URL || '',
  stateFile = process.env.WATCHTOWER_STATE_FILE || path.join('/tmp', 'sirius_ext_watchtower_state.json'),
  overrideConfig = null,
  overrideBscProvider = null,
  alertFn = bridgeAlerts.sendBridgeAlert,
  fetchFn = fetch,
} = {}) {
  assertZeroKeys(process.env);
  const cfg = overrideConfig || bridgeQuorum.getActiveBridgeConfig();

  // 1. Check VPS / API liveness
  const health = await checkVpsHealth(apiBaseUrl, alertFn);

  // 2. Independent Proof-of-Reserves & daily-cap-approaching audit (alert-only, never auto-pauses)
  const reserves = await bridgeWatchtower.runReservesAudit({
    overrideConfig: cfg,
    overrideBscProvider,
    autoPauseOnDeficit: false,
  });

  if (reserves.bscVaultReachable && reserves.allSolvent === false) {
    await alertFn(
      `EXTERNAL WATCHTOWER: RESERVE DEFICIT (${cfg.networkEnv})`,
      `Independent PoR audit detected deficit on ${cfg.networkEnv}. Guardian should verify & manually call vault.pause().`,
      { key: `ext:deficit:${cfg.networkEnv}`, cooldownMs: 0 }
    );
  }

  // 3. Poll Timelock & Vault governance/security events (seeds SQLite cursor from optional stateFile)
  let savedBlock = null;
  let savedWithdrawnBlock = null;
  try {
    if (stateFile && fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (Number.isInteger(st.lastBlock)) savedBlock = st.lastBlock;
      if (Number.isInteger(st.lastWithdrawnBlock)) savedWithdrawnBlock = st.lastWithdrawnBlock;
    }
  } catch (_) {}

  if (savedBlock !== null) {
    try {
      clobDb.setBridgeCursor(`watchtower_gov_block_${cfg.networkEnv}`, String(savedBlock));
    } catch (_) {}
  }
  if (savedWithdrawnBlock !== null && cfg.vaultAddress) {
    try {
      clobDb.setBridgeCursor(`wt_withdrawn:${cfg.networkEnv}:${cfg.vaultAddress.toLowerCase()}`, String(savedWithdrawnBlock));
    } catch (_) {}
  }

  const gov = await bridgeWatchtower.pollGovernanceEvents({
    overrideConfig: cfg,
    overrideBscProvider,
    alertFn,
  });

  // 3b. Cross-check EVERY recent BSC Withdrawn(...) release against Sirius L1 burns
  const withdrawalAudit = await bridgeWatchtower.auditRecentBscWithdrawalsAgainstSirius({
    overrideConfig: cfg,
    overrideBscProvider,
    alertFn,
  });

  if ((gov.ok && Number.isInteger(gov.toBlock)) || (withdrawalAudit.ok && Number.isInteger(withdrawalAudit.toBlock))) {
    try {
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          lastBlock: Number.isInteger(gov.toBlock) ? gov.toBlock : savedBlock,
          lastWithdrawnBlock: Number.isInteger(withdrawalAudit.toBlock) ? withdrawalAudit.toBlock : savedWithdrawnBlock,
          updatedAt: new Date().toISOString(),
        })
      );
    } catch (_) {}
  }

  // 4. Hunt #11 M-4: Ping dead-man's-switch heartbeat ONLY when health, reserves, gov, and withdrawal checks succeeded!
  const cycleHealthy =
    Boolean(health && health.ok) &&
    Boolean(reserves && reserves.bscVaultReachable !== false) &&
    Boolean(gov && gov.ok) &&
    Boolean(withdrawalAudit && withdrawalAudit.ok);
  const heartbeat = cycleHealthy
    ? await pingDeadMansSwitch(heartbeatUrl, fetchFn)
    : { pinged: false, reason: 'watchtower_check_failed' };

  return { ok: true, health, reserves, gov, withdrawalAudit, heartbeat, previousBlock: savedBlock };
}

if (require.main === module) {
  if (process.argv.includes('--test-alert')) {
    sendTestAlert()
      .then((res) => {
        if (res && res.sent) {
          console.log('[ExternalWatchtower] ✅ --test-alert delivered to Telegram.');
          process.exit(0);
        }
        console.error('[ExternalWatchtower] ❌ --test-alert NOT sent (check BRIDGE_TELEGRAM_BOT_TOKEN & BRIDGE_TELEGRAM_CHAT_ID):', JSON.stringify(res));
        process.exit(1);
      })
      .catch((err) => {
        console.error('[ExternalWatchtower] ❌ --test-alert error:', err.message);
        process.exit(1);
      });
  } else {
    runExternalWatchtowerCycle()
      .then((res) => {
        console.log(
          `[ExternalWatchtower] Done: vpsOk=${res.health.ok} solvent=${res.reserves.allSolvent} govAlerts=${res.gov.alerts?.length || 0} heartbeatOk=${res.heartbeat?.ok}`
        );
        process.exit(0);
      })
      .catch((err) => {
        console.error('[ExternalWatchtower] Error:', err.message);
        process.exit(1);
      });
  }
}

module.exports = { assertZeroKeys, checkVpsHealth, pingDeadMansSwitch, sendTestAlert, runExternalWatchtowerCycle };
