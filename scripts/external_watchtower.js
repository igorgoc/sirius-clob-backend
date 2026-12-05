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
 * Pausing is performed manually by the guardian using a hardware or mobile wallet.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const bridgeQuorum = require('../dashboard/bsc_bridge_quorum');
const bridgeWatchtower = require('../dashboard/bridge_watchtower');
const bridgeAlerts = require('../dashboard/bridge_alerts');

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

async function runExternalWatchtowerCycle({
  apiBaseUrl = process.env.WATCHTOWER_API_BASE_URL || '',
  stateFile = process.env.WATCHTOWER_STATE_FILE || path.join('/tmp', 'sirius_ext_watchtower_state.json'),
  overrideConfig = null,
  overrideBscProvider = null,
  alertFn = bridgeAlerts.sendBridgeAlert,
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

  // 3. Poll Timelock & Vault governance/security events (uses optional stateFile cursor)
  let savedBlock = null;
  try {
    if (fs.existsSync(stateFile)) {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (Number.isInteger(st.lastBlock)) savedBlock = st.lastBlock;
    }
  } catch (_) {}

  const gov = await bridgeWatchtower.pollGovernanceEvents({
    overrideConfig: cfg,
    overrideBscProvider,
    alertFn,
  });
  if (gov.ok && Number.isInteger(gov.toBlock)) {
    try {
      fs.writeFileSync(stateFile, JSON.stringify({ lastBlock: gov.toBlock, updatedAt: new Date().toISOString() }));
    } catch (_) {}
  }

  return { ok: true, health, reserves, gov, previousBlock: savedBlock };
}

if (require.main === module) {
  runExternalWatchtowerCycle()
    .then((res) => {
      console.log(
        `[ExternalWatchtower] Done: vpsOk=${res.health.ok} solvent=${res.reserves.allSolvent} govAlerts=${res.gov.alerts?.length || 0}`
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('[ExternalWatchtower] Error:', err.message);
      process.exit(1);
    });
}

module.exports = { assertZeroKeys, checkVpsHealth, runExternalWatchtowerCycle };
