/**
 * World-Class Two-Way BSC <-> Sirius L1 Bridge Engine (BNB & USDT)
 *
 * Supports seamless 1-switch operation between:
 *  - Testnet: BSC Testnet (chainId 97) <-> Sirius Testnet 2 (networkType 168, V... addresses)
 *  - Mainnet: BSC Mainnet (chainId 56) <-> Sirius Mainnet   (networkType 184, X... addresses)
 *
 * Security invariants:
 *  1. Strict network isolation & Mainnet fail-closed guard (never falls back to Testnet contracts/keys).
 *  2. Exact BigInt 18 <-> 6 decimal quantization (1e12 wei = 1 Sirius atomic unit).
 *  3. Keyless CREATE2 personal deposit address derivation matching DepositForwarderFactory.sol bit-for-bit.
 *  4. 2-of-3 (or M-of-N) independent EVM validator EIP-712 signature quorum sorted strictly ascending.
 *  5. Crash-safe SQLite forward-only state machine (`bridge_transfers`) preventing double-mint or double-release.
 *  6. Censorship-resistant withdrawal self-claim proof export (user can submit proof directly on BSC).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ethers } = require('ethers');
const config = require('./testnet2_config');
const l1Client = require('./testnet2_client');
const clobDb = require('./clob_db');

const BRIDGE_ABI_PATH = path.join(__dirname, 'bridge_abi.json');
let BRIDGE_ABI = { vaultAbi: [], factoryAbi: [], forwarderAbi: [], forwarderCreationBytecode: '' };
try {
  BRIDGE_ABI = JSON.parse(fs.readFileSync(BRIDGE_ABI_PATH, 'utf8'));
} catch (err) {
  console.warn('[BridgeQuorum] bridge_abi.json not found:', err.message);
}

const BSC_TO_SIRIUS_SCALE = 1_000_000_000_000n; // 10^(18 - 6)
const MAX_FEE_BPS = 500;
const WITHDRAW_PROOF_TTL_SEC = 3600; // 1 hour EIP-712 validity window (re-signable if expired)

const WITHDRAW_EIP712_TYPES = {
  Withdraw: [
    { name: 'siriusTxHash', type: 'bytes32' },
    { name: 'token', type: 'address' },
    { name: 'recipient', type: 'address' },
    { name: 'amountWei', type: 'uint256' },
    { name: 'feeWei', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

const EXPECTED_BRIDGE_ABI_VERSION = 4;

function readSecretEnv(envName) {
  const filePath = String(process.env[`${envName}_FILE`] || '').trim();
  if (filePath) {
    try {
      return fs.readFileSync(filePath, 'utf8').trim();
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Secret file for ${envName} not found at ${filePath} (ENOENT)`);
      }
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        throw new Error(
          `Permission denied reading secret file for ${envName} at ${filePath} (${err.code}) — verify file UID/mode`
        );
      }
      throw new Error(`Failed reading secret file for ${envName} at ${filePath}: ${err?.message || err}`);
    }
  }
  return String(process.env[envName] || '').trim();
}

function loadDeploymentManifest(networkKey) {
  const file = path.join(__dirname, '..', 'contracts', 'bsc-bridge', 'deployments', `${networkKey}.json`);
  try {
    if (fs.existsSync(file)) {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const manifestAbiVersion = Number(parsed?.abiVersion || 0);
      const hasTimelock = ethers.isAddress(parsed?.timelockAddress || '');
      if (manifestAbiVersion !== EXPECTED_BRIDGE_ABI_VERSION || !hasTimelock) {
        console.warn(
          `[BridgeQuorum] Ignoring incompatible deployment manifest ${networkKey}.json ` +
            `(abiVersion=${manifestAbiVersion}, expected=${EXPECTED_BRIDGE_ABI_VERSION}, hasTimelock=${hasTimelock}). ` +
            `Redeploy with updated TimelockController/SiriusBridgeVault ABI.`
        );
        return null;
      }
      if (networkKey === 'bscMainnet' && parsed?.isTestMultisig === true) {
        console.warn('[BridgeQuorum] REFUSED: bscMainnet.json references TestSafeMultisig, which is forbidden on Mainnet.');
        return null;
      }
      return parsed;
    }
  } catch (_) {}
  return null;
}

const MAINNET_MIN_BSC_CONFIRMATIONS = 15;
const MAINNET_MIN_SIRIUS_CONFIRMATIONS = 2;

function isPrivateOrLoopbackHost(hostname) {
  const raw = String(hostname || '').trim().toLowerCase();
  const h = raw.replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!h) return true;
  // rc-11 (Hunt #22 L-1): Reject ALL raw IPv6 literals (covers [::1], [::ffff:127.0.0.1] -> [::ffff:7f00:1], ULA fd00::/fc00::, fe80::)
  if (raw.startsWith('[') || h.includes(':')) return true;
  if (h === 'localhost' || h === '0.0.0.0' || h.endsWith('.localhost')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d{1,3})\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  return false;
}

function isAllowedMainnetBscRpcUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  try {
    const parsed = new URL(s);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    if (!parsed.hostname || isPrivateOrLoopbackHost(parsed.hostname)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * rc-10 / rc-11 (Hunt #20 B-2 / Hunt #21 M-1 / Hunt #22 L-1): Deduplicate BSC RPC endpoints strictly by
 * lowercase hostname with trailing DNS root dots stripped (`rpc.example.com.` === `rpc.example.com`).
 */
function canonicalRpcUrlKey(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    return parsed.hostname.toLowerCase().replace(/\.+$/, '');
  } catch (_) {
    return String(rawUrl || '').trim().toLowerCase().replace(/\/+$/, '').replace(/\.+$/, '');
  }
}

function parseStrictCanonicalPositiveInt(rawVal) {
  if (rawVal === undefined || rawVal === null || rawVal === '') {
    return { present: false, ok: true, value: null };
  }
  const s = String(rawVal);
  if (!/^[1-9]\d*$/.test(s)) {
    return { present: true, ok: false, value: null };
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) {
    return { present: true, ok: false, value: null };
  }
  return { present: true, ok: true, value: n };
}

function getActiveBridgeConfig() {
  const isMainnet =
    config.NETWORK_TYPE === 184 ||
    String(config.NETWORK_ENV || '').toLowerCase() === 'mainnet' ||
    String(process.env.SIRIUS_NETWORK || '').toLowerCase() === 'mainnet';

  const manifest = loadDeploymentManifest(isMainnet ? 'bscMainnet' : 'bscTestnet') || {};

  const bscChainId = isMainnet ? 56 : 97;
  const bscNetworkName = isMainnet ? 'BSC Mainnet' : 'BSC Testnet';
  const bscExplorerBase = isMainnet ? 'https://bscscan.com' : 'https://testnet.bscscan.com';
  const siriusPrefix = isMainnet ? 'X' : 'V';

  const rpcEnv = isMainnet
    ? String(process.env.BSC_MAINNET_RPC_URLS || process.env.BSC_MAINNET_RPC_URL || '')
    : String(process.env.BSC_TESTNET_RPC_URLS || process.env.BSC_TESTNET_RPC_URL || '');
  const rawRpcEntries = rpcEnv
    ? rpcEnv.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const invalidMainnetBscRpcUrls = [];
  const dedupedRpcUrls = [];
  const seenRpcKeys = new Set();
  const candidateRpcList = rawRpcEntries.length > 0
    ? rawRpcEntries
    : isMainnet
      ? [] // Mainnet MUST explicitly provide >= 2 distinct independent HTTPS RPC URLs
      : [
          'https://bsc-testnet-rpc.publicnode.com',
          'https://data-seed-prebsc-1-s1.binance.org:8545/',
          'https://data-seed-prebsc-2-s1.binance.org:8545/',
          'https://data-seed-prebsc-1-s2.binance.org:8545/',
        ];
  for (const u of candidateRpcList) {
    if (isMainnet) {
      if (!isAllowedMainnetBscRpcUrl(u)) {
        invalidMainnetBscRpcUrls.push(u);
        continue;
      }
    } else if (!/^https?:\/\//i.test(u)) {
      continue;
    }
    const key = canonicalRpcUrlKey(u);
    if (!seenRpcKeys.has(key)) {
      seenRpcKeys.add(key);
      dedupedRpcUrls.push(u);
    }
  }
  const bscRpcUrls = dedupedRpcUrls;

  const vaultAddress = String(
    (isMainnet ? process.env.BSC_MAINNET_VAULT_ADDRESS : process.env.BSC_TESTNET_VAULT_ADDRESS) ||
      manifest.vaultAddress ||
      ''
  ).trim();

  const factoryAddress = String(
    (isMainnet ? process.env.BSC_MAINNET_FACTORY_ADDRESS : process.env.BSC_TESTNET_FACTORY_ADDRESS) ||
      manifest.factoryAddress ||
      ''
  ).trim();

  const timelockAddress = String(
    (isMainnet ? process.env.BSC_MAINNET_TIMELOCK_ADDRESS : process.env.BSC_TESTNET_TIMELOCK_ADDRESS) ||
      manifest.timelockAddress ||
      ''
  ).trim();

  const usdtContract = String(
    (isMainnet ? process.env.BSC_MAINNET_USDT_CONTRACT : process.env.BSC_TESTNET_USDT_CONTRACT) ||
      manifest.usdtAddress ||
      (isMainnet ? '0x55d398326f99059fF775485246999027B3197955' : '0x337610d27c682E347C9cD60BD4b3b107C9d34dDd')
  ).trim();

  const siriusBridgeAddress = String(
    (isMainnet ? process.env.SIRIUS_MAINNET_BRIDGE_ADDRESS : process.env.SIRIUS_TESTNET_BRIDGE_ADDRESS) ||
      config.TREASURY_ADDRESS ||
      ''
  )
    .replace(/[- ]/g, '')
    .trim()
    .toUpperCase();

  let siriusHotFloatAddress = String(
    (isMainnet ? process.env.SIRIUS_MAINNET_HOT_FLOAT_ADDRESS : process.env.SIRIUS_TESTNET_HOT_FLOAT_ADDRESS) ||
      process.env.SIRIUS_BRIDGE_HOT_FLOAT_ADDRESS ||
      process.env.SIRIUS_HOT_FLOAT_ADDRESS ||
      ''
  )
    .replace(/[- ]/g, '')
    .trim()
    .toUpperCase();
  if (!siriusHotFloatAddress) {
    const hotPk = readSecretEnv('SIRIUS_BRIDGE_HOT_FLOAT_PK');
    if (/^[0-9a-fA-F]{64}$/.test(hotPk)) {
      try {
        const sdk = require('tsjs-xpx-chain-sdk');
        siriusHotFloatAddress = sdk.Account.createFromPrivateKey(hotPk, config.NETWORK_TYPE, 1).address.plain().toUpperCase();
      } catch (_) {}
    }
  }
  if (siriusHotFloatAddress && !siriusHotFloatAddress.startsWith(siriusPrefix)) {
    siriusHotFloatAddress = '';
  }

  let siriusColdIssuerAddress = String(
    (isMainnet ? process.env.SIRIUS_MAINNET_COLD_ISSUER_ADDRESS : process.env.SIRIUS_TESTNET_COLD_ISSUER_ADDRESS) ||
      process.env.SIRIUS_BRIDGE_COLD_ISSUER_ADDRESS ||
      process.env.SIRIUS_COLD_ISSUER_ADDRESS ||
      ''
  )
    .replace(/[- ]/g, '')
    .trim()
    .toUpperCase();
  if (siriusColdIssuerAddress && !siriusColdIssuerAddress.startsWith(siriusPrefix)) {
    siriusColdIssuerAddress = '';
  }

  // Optional extra bridge-controlled inventory addresses (e.g. cold issuer wallet holding unissued float during top-ups)
  const extraInvRaw = [
    siriusColdIssuerAddress,
    process.env.SIRIUS_BRIDGE_INVENTORY_ADDRESSES,
  ]
    .filter(Boolean)
    .join(',');
  const siriusInventoryAddresses = Array.from(
    new Set(
      [siriusBridgeAddress, siriusHotFloatAddress, ...extraInvRaw.split(',')]
        .map((a) => String(a || '').replace(/[- ]/g, '').trim().toUpperCase())
        .filter((a) => a.startsWith(siriusPrefix) && /^[VX][A-Z2-7]{39}$/.test(a))
    )
  );

  const usdtSiriusMosaicId = String(
    (isMainnet ? (process.env.SIRIUS_USDT_MOSAIC_ID || manifest.siriusUsdtMosaicId) : '') ||
      config.USDT_MOSAIC_ID ||
      ''
  )
    .replace(/^0x/i, '')
    .trim()
    .toUpperCase();
  const bnbSiriusMosaicId = String(
    (isMainnet ? (process.env.SIRIUS_BNB_MOSAIC_ID || manifest.siriusBnbMosaicId) : '') ||
      config.BNB_MOSAIC_ID ||
      ''
  )
    .replace(/^0x/i, '')
    .trim()
    .toUpperCase();

  // Known unconfigured Mainnet placeholders & Testnet 2 mosaic IDs that must NEVER be accepted as live Mainnet bridge mosaics
  const FORBIDDEN_MAINNET_MOSAICS = new Set([
    '7525381A171D1E44', // placeholder (HTTP 404 on Sirius Mainnet)
    '1E5C5FADEC7B34DD', // placeholder (HTTP 404 on Sirius Mainnet)
    '4430AEFEF7E15D0C', // Testnet 2 USDT
    '3CC1D3CE7447B6F9', // Testnet 2 BNB
    '13BFC518E40549D7', // Testnet 2 XPX
    String(config.XPX_MOSAIC_ID || '').toUpperCase(),
  ]);
  const mainnetMosaicsConfigured =
    /^[0-9A-F]{16}$/.test(usdtSiriusMosaicId) &&
    /^[0-9A-F]{16}$/.test(bnbSiriusMosaicId) &&
    usdtSiriusMosaicId !== bnbSiriusMosaicId &&
    !FORBIDDEN_MAINNET_MOSAICS.has(usdtSiriusMosaicId) &&
    !FORBIDDEN_MAINNET_MOSAICS.has(bnbSiriusMosaicId);

  const hasSingleSignerEnv = Boolean(readSecretEnv('BSC_BRIDGE_SIGNER_PK'));
  const defaultThreshold = isMainnet
    ? Math.max(2, Number(manifest.threshold) || 2)
    : (hasSingleSignerEnv ? 1 : (manifest.threshold || 2));
  const rawThresholdStr = String(process.env.BSC_BRIDGE_THRESHOLD ?? '').trim();
  const parsedThreshold = rawThresholdStr ? Number(rawThresholdStr) : defaultThreshold;
  const minAllowedThreshold = isMainnet ? 2 : 1;
  const thresholdValid =
    (!rawThresholdStr || /^\d+$/.test(rawThresholdStr)) &&
    Number.isInteger(parsedThreshold) &&
    parsedThreshold >= minAllowedThreshold;
  // rc-8 (Hunt #17 L-1): On Mainnet, invalid/sub-2 BSC_BRIDGE_THRESHOLD fails closed (0) instead of falling back to 1!
  const threshold = thresholdValid ? parsedThreshold : (isMainnet ? 0 : 1);

  // rc-8 (Hunt #17 M-1): Never silently replace a malformed explicit Mainnet cap env var (e.g. ".25", "1e0", "0,5")
  // with a larger launch default via `|| FALLBACK`. Explicit malformed values parse to 0n (fail-closed) and are rejected at boot!
  const parseMainnetCapOrDefault = (envVal, defaultStr) => {
    const raw = String(envVal ?? '').trim();
    if (!raw) return parseDecimalToSiriusAtomic(defaultStr);
    const strict = parseStrictCanonicalPositiveSiriusAtomic(raw);
    return strict.ok ? strict.atomic : 0n;
  };

  const tokens = {
    USDT: {
      symbol: 'USDT',
      name: 'Tether USD (BEP-20)',
      bscTokenAddress: usdtContract,
      siriusMosaicId: usdtSiriusMosaicId,
      bscDecimals: 18,
      siriusDecimals: 6,
      minDepositFloat: 10,
      minDepositAtomic: 10_000_000n,
      minWithdrawFloat: 5,
      minWithdrawAtomic: 5_000_000n,
      maxSingleWithdrawAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.BSC_MAINNET_USDT_MAX_SINGLE, '100')
        : 1_000_000_000n,
      maxDailyWithdrawAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.BSC_MAINNET_USDT_MAX_DAILY, '500')
        : 5_000_000_000n,
      maxTotalDepositAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT, '0')
        : parseDecimalToSiriusAtomic(process.env.BSC_TESTNET_USDT_MAX_TOTAL_DEPOSIT || '100000') || 100_000_000_000n,
      siriusHotFloatLimitAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT, '0')
        : parseDecimalToSiriusAtomic(process.env.SIRIUS_TESTNET_USDT_HOT_FLOAT_LIMIT || '100000') || 100_000_000_000n,
      minFeeAtomic: 1_000_000n, // $1.00 USDT
      feeBps: 15, // 0.15%
    },
    BNB: {
      symbol: 'BNB',
      name: isMainnet ? 'BNB (Native BSC)' : 'tBNB (BSC Testnet)',
      bscTokenAddress: ethers.ZeroAddress,
      siriusMosaicId: bnbSiriusMosaicId,
      bscDecimals: 18,
      siriusDecimals: 6,
      minDepositFloat: 0.01,
      minDepositAtomic: 10_000n,
      minWithdrawFloat: 0.01,
      minWithdrawAtomic: 10_000n,
      maxSingleWithdrawAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.BSC_MAINNET_BNB_MAX_SINGLE, '0.25')
        : 10_000_000n,
      maxDailyWithdrawAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.BSC_MAINNET_BNB_MAX_DAILY, '1')
        : 50_000_000n,
      maxTotalDepositAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT, '0')
        : parseDecimalToSiriusAtomic(process.env.BSC_TESTNET_BNB_MAX_TOTAL_DEPOSIT || '500') || 500_000_000n,
      siriusHotFloatLimitAtomic: isMainnet
        ? parseMainnetCapOrDefault(process.env.SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT, '0')
        : parseDecimalToSiriusAtomic(process.env.SIRIUS_TESTNET_BNB_HOT_FLOAT_LIMIT || '500') || 500_000_000n,
      minFeeAtomic: 2_000n, // 0.002 BNB
      feeBps: 15, // 0.15%
    },
  };

  const mainnetExplicitEnabled = process.env.BSC_MAINNET_BRIDGE_ENABLED === 'true';
  const contractsDeployed = ethers.isAddress(vaultAddress) && ethers.isAddress(factoryAddress);
  const mainnetCapsValid =
    tokens.USDT.maxSingleWithdrawAtomic > 0n &&
    tokens.USDT.maxDailyWithdrawAtomic > 0n &&
    tokens.BNB.maxSingleWithdrawAtomic > 0n &&
    tokens.BNB.maxDailyWithdrawAtomic > 0n &&
    (!String(process.env.BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT ?? '').trim() || tokens.USDT.maxTotalDepositAtomic > 0n) &&
    (!String(process.env.BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT ?? '').trim() || tokens.BNB.maxTotalDepositAtomic > 0n) &&
    (!String(process.env.SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT ?? '').trim() || tokens.USDT.siriusHotFloatLimitAtomic > 0n) &&
    (!String(process.env.SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT ?? '').trim() || tokens.BNB.siriusHotFloatLimitAtomic > 0n);
  // rc-9 (Hunt #18 M-1): Strictly parse confirmation thresholds — never accept 0, whitespace, negative, or NaN!
  // On invalid input, fail closed to Number.MAX_SAFE_INTEGER (finite, never NaN: 1>=MAX is false, 0<MAX is true) & ready=false.
  const bscConfParsed = parseStrictCanonicalPositiveInt(process.env.BSC_BRIDGE_MIN_CONFIRMATIONS);
  const siriusConfParsed = parseStrictCanonicalPositiveInt(process.env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS);
  const minAllowedBscConf = isMainnet ? MAINNET_MIN_BSC_CONFIRMATIONS : 1;
  const minAllowedSiriusConf = isMainnet ? MAINNET_MIN_SIRIUS_CONFIRMATIONS : 1;
  const bscConfirmationsValid =
    bscConfParsed.ok && (!bscConfParsed.present || bscConfParsed.value >= minAllowedBscConf);
  const siriusConfirmationsValid =
    siriusConfParsed.ok && (!siriusConfParsed.present || siriusConfParsed.value >= minAllowedSiriusConf);
  const minBscConfirmations = bscConfirmationsValid
    ? (bscConfParsed.present ? bscConfParsed.value : (isMainnet ? 20 : 15))
    : Number.MAX_SAFE_INTEGER;
  const minSiriusConfirmations = siriusConfirmationsValid
    ? (siriusConfParsed.present ? siriusConfParsed.value : (isMainnet ? 4 : 2))
    : Number.MAX_SAFE_INTEGER;

  const mainnetBscRpcsValid = bscRpcUrls.length >= 2 && invalidMainnetBscRpcUrls.length === 0;
  const ready = isMainnet
    ? Boolean(
        mainnetExplicitEnabled &&
          mainnetCapsValid &&
          bscConfirmationsValid &&
          siriusConfirmationsValid &&
          mainnetBscRpcsValid &&
          threshold >= 2 &&
          contractsDeployed &&
          ethers.isAddress(usdtContract) &&
          siriusBridgeAddress.startsWith('X') &&
          mainnetMosaicsConfigured
      )
    : Boolean(
        contractsDeployed &&
          siriusBridgeAddress.startsWith('V') &&
          bscRpcUrls.length >= 1 &&
          bscConfirmationsValid &&
          siriusConfirmationsValid
      );

  return {
    isMainnet,
    networkEnv: isMainnet ? 'mainnet' : 'testnet2',
    bscChainId,
    bscNetworkName,
    bscExplorerBase,
    siriusNetworkType: config.NETWORK_TYPE,
    siriusPrefix,
    siriusExplorerBase: config.EXPLORER_BASE_URL,
    siriusBridgeAddress,
    siriusHotFloatAddress,
    siriusColdIssuerAddress,
    siriusInventoryAddresses,
    mainnetMosaicsConfigured: isMainnet ? mainnetMosaicsConfigured : true,
    vaultAddress: ethers.isAddress(vaultAddress) ? ethers.getAddress(vaultAddress) : '',
    factoryAddress: ethers.isAddress(factoryAddress) ? ethers.getAddress(factoryAddress) : '',
    timelockAddress: ethers.isAddress(timelockAddress) ? ethers.getAddress(timelockAddress) : '',
    usdtContract: ethers.isAddress(usdtContract) ? ethers.getAddress(usdtContract) : '',
    bscRpcUrls,
    invalidMainnetBscRpcUrls,
    minBscRpcAgreement: isMainnet ? 2 : 1,
    minBscConfirmations,
    minSiriusConfirmations,
    bscConfirmationsValid,
    siriusConfirmationsValid,
    threshold,
    bridgeMode: String(process.env.BRIDGE_MODE || '').trim(),
    contractsDeployed,
    ready,
    tokens,
  };
}

/**
 * Mainnet isolated-signer boot guard for `clob-api`:
 * On Mainnet, refuses to boot `clob-api` unless:
 *  1. `BSC_SIGNER_ENDPOINTS` lists at least `threshold` (min 2) DISTINCT valid http(s) endpoints.
 *  2. NO validator signing key env var (`BSC_BRIDGE_VALIDATOR_*_PK(_FILE)`, `BSC_BRIDGE_SIGNER_PK(_FILE)`,
 *     or `BSC_SIGNER_PK(_FILE)`) is present in `clob-api`'s environment.
 *  3. NO validator signing key file (`bsc_bridge_validator_*_pk`, `bsc_bridge_signer_pk`, `bsc_signer_pk`)
 *     is mounted inside `clob-api`'s secrets directory (`/run/secrets`).
 * In-process validator signing remains available ONLY on Testnet.
 */
function assertMainnetIsolatedSignersBoot(overrideCfg = null, env = process.env, options = {}) {
  const cfg = overrideCfg || getActiveBridgeConfig();
  if (!cfg.isMainnet) {
    return { ok: true, mode: 'testnet', distinctEndpoints: 0 };
  }

  // rc-8 (Hunt #17 L-1): Reject invalid/sub-2 BSC_BRIDGE_THRESHOLD explicitly on Mainnet!
  const rawThresholdEnv = String(env.BSC_BRIDGE_THRESHOLD ?? '').trim();
  if (rawThresholdEnv) {
    const parsedEnvThresh = Number(rawThresholdEnv);
    if (!/^\d+$/.test(rawThresholdEnv) || !Number.isInteger(parsedEnvThresh) || parsedEnvThresh < 2) {
      throw new Error(
        `FAIL-CLOSED ON MAINNET: BSC_BRIDGE_THRESHOLD must be an integer >= 2 (got "${rawThresholdEnv}").`
      );
    }
  }
  const cfgThreshold = Number(cfg.threshold);
  if (!Number.isInteger(cfgThreshold) || cfgThreshold < 2) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: Bridge quorum threshold must be an integer >= 2 (got ${String(cfg.threshold)}).`
    );
  }
  const requiredThreshold = rawThresholdEnv ? Math.max(cfgThreshold, Number(rawThresholdEnv)) : cfgThreshold;
  const rawEndpoints = String(env.BSC_SIGNER_ENDPOINTS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => /^https?:\/\/[^/\s]+/i.test(s));
  const distinctEndpoints = Array.from(new Set(rawEndpoints.map((u) => u.toLowerCase())));

  if (distinctEndpoints.length < requiredThreshold) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: clob-api requires at least ${requiredThreshold} distinct BSC_SIGNER_ENDPOINTS ` +
        `(got ${distinctEndpoints.length}). In-process validator signing is disabled on Mainnet.`
    );
  }

  const forbiddenValidatorEnvPattern =
    /^(BSC_BRIDGE_VALIDATOR_[0-9]+_PK(_FILE)?|BSC_BRIDGE_SIGNER_PK(_FILE)?|BSC_SIGNER_PK(_FILE)?)$/;
  const presentValidatorEnv = Object.keys(env).filter(
    (k) => forbiddenValidatorEnvPattern.test(k) && Boolean(String(env[k] || '').trim())
  );
  if (presentValidatorEnv.length > 0) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: clob-api MUST NOT hold validator signing key env var(s): ${presentValidatorEnv.join(', ')}. ` +
        `Validator keys belong exclusively in isolated bsc-signer-* containers.`
    );
  }

  const secretsDir = options.secretsDir !== undefined ? options.secretsDir : '/run/secrets';
  if (secretsDir && fs.existsSync(secretsDir)) {
    const forbiddenSecretFilePattern = /^(bsc_bridge_validator_[0-9]+_pk|bsc_bridge_signer_pk|bsc_signer_pk)$/i;
    let mountedEntries = [];
    try {
      mountedEntries = fs.readdirSync(secretsDir);
    } catch (_) {}
    const presentSecretFiles = mountedEntries.filter((name) => forbiddenSecretFilePattern.test(name));
    if (presentSecretFiles.length > 0) {
      throw new Error(
        `FAIL-CLOSED ON MAINNET: clob-api MUST NOT have validator secret file(s) mounted in ${secretsDir}: ${presentSecretFiles.join(', ')}.`
      );
    }
  }

  return { ok: true, mode: 'isolated_local_signers', distinctEndpoints: distinctEndpoints.length };
}

/**
 * Mainnet single-host capped beta boot guard (Item 4a & 4c + Isolated Signer enforcement).
 * Refuses to boot on Mainnet unless:
 *  1. BRIDGE_MODE=single_host_capped is explicitly set.
 *  2. Daily outflow cap, total deposit cap per token, and Sirius hot-float limit are all explicitly configured.
 *  3. Admin, unpauser, and guardian private keys are NEVER present in env on the server.
 *  4. Isolated BSC signers are enforced (BSC_SIGNER_ENDPOINTS >= threshold distinct endpoints, ZERO validator keys in clob-api).
 * Logs a loud warning on every Mainnet start stating that all validator keys reside on one host.
 */
function assertMainnetSingleHostCappedBoot(overrideCfg = null, env = process.env, options = {}) {
  const cfg = overrideCfg || getActiveBridgeConfig();
  if (!cfg.isMainnet) {
    return { ok: true, mode: 'testnet', warning: null };
  }

  // 4c: Admin, unpauser, and guardian private keys must NEVER be on the VPS
  const forbiddenKeyVars = ['BSC_BRIDGE_ADMIN_PK', 'BSC_BRIDGE_UNPAUSER_PK', 'BSC_BRIDGE_GUARDIAN_PK'];
  const presentForbidden = forbiddenKeyVars.filter((k) => Boolean(String(env[k] || '').trim()));
  if (presentForbidden.length > 0) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: Forbidden offline key env var(s) present on server: ${presentForbidden.join(', ')}. ` +
        `Admin, unpauser, and guardian keys must NEVER reside on the VPS.`
    );
  }

  // 4a: Explicit BRIDGE_MODE=single_host_capped required
  const mode = String(env.BRIDGE_MODE || '').trim();
  if (mode !== 'single_host_capped') {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: BRIDGE_MODE must be explicitly set to "single_host_capped" (got "${mode || '(unset)'}").`
    );
  }

  // 4a + Hunt #11 H-5: All required caps (including single-withdrawal caps matching deploy.js!) must be explicitly configured and > 0
  const requiredCapVars = [
    'BSC_MAINNET_BNB_MAX_SINGLE',
    'BSC_MAINNET_USDT_MAX_SINGLE',
    'BSC_MAINNET_BNB_MAX_DAILY',
    'BSC_MAINNET_USDT_MAX_DAILY',
    'BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT',
    'BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT',
    'SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT',
    'SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT',
  ];
  const missingOrInvalid = [];
  const parsedCaps = {};
  for (const k of requiredCapVars) {
    const raw = String(env[k] || '').trim();
    const parsed = parseStrictCanonicalPositiveSiriusAtomic(raw);
    if (!parsed.ok) {
      missingOrInvalid.push(`${k}="${raw || '(unset)'}"`);
    } else {
      parsedCaps[k] = parsed.atomic;
    }
  }
  if (missingOrInvalid.length > 0) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: BRIDGE_MODE=single_host_capped requires explicit positive caps (canonical decimal up to 6 decimals, e.g. "0.25", no leading dot/exponent/comma) for: ${missingOrInvalid.join(', ')}`
    );
  }
  if (parsedCaps.BSC_MAINNET_BNB_MAX_SINGLE > parsedCaps.BSC_MAINNET_BNB_MAX_DAILY) {
    throw new Error('FAIL-CLOSED ON MAINNET: BSC_MAINNET_BNB_MAX_SINGLE cannot exceed BSC_MAINNET_BNB_MAX_DAILY');
  }
  if (parsedCaps.BSC_MAINNET_USDT_MAX_SINGLE > parsedCaps.BSC_MAINNET_USDT_MAX_DAILY) {
    throw new Error('FAIL-CLOSED ON MAINNET: BSC_MAINNET_USDT_MAX_SINGLE cannot exceed BSC_MAINNET_USDT_MAX_DAILY');
  }

  // rc-9 (Hunt #19 M-1 / Review H-1): Mainnet requires >= 2 distinct HTTPS-only BSC RPC URLs (no plaintext http:// or userinfo)
  const rawMainnetBscRpcs = String(env.BSC_MAINNET_RPC_URLS || env.BSC_MAINNET_RPC_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const rpcListToCheck = rawMainnetBscRpcs.length > 0 ? rawMainnetBscRpcs : (Array.isArray(cfg.bscRpcUrls) ? cfg.bscRpcUrls : []);
  const invalidRpcs = [
    ...(Array.isArray(cfg.invalidMainnetBscRpcUrls) ? cfg.invalidMainnetBscRpcUrls : []),
    ...rpcListToCheck.filter((u) => !isAllowedMainnetBscRpcUrl(u)),
  ];
  if (invalidRpcs.length > 0) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: BSC_MAINNET_RPC_URLS contains insecure or invalid non-HTTPS URL(s): ${Array.from(new Set(invalidRpcs)).join(', ')}. Only HTTPS URLs without userinfo are allowed.`
    );
  }
  const distinctMainnetRpcs = Array.from(new Set(rpcListToCheck.map(canonicalRpcUrlKey)));
  if (distinctMainnetRpcs.length < 2) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: BSC_MAINNET_RPC_URLS must configure at least 2 distinct HTTPS BSC RPC endpoints for multi-RPC deposit agreement (got ${distinctMainnetRpcs.length}).`
    );
  }

  // rc-9 (Hunt #18 M-1 / Review M-2): Strictly validate confirmation thresholds at Mainnet boot (never accept 0, whitespace, negative, NaN, or sub-floor values)
  const bscConfCheck = parseStrictCanonicalPositiveInt(env.BSC_BRIDGE_MIN_CONFIRMATIONS);
  if (!bscConfCheck.ok || (bscConfCheck.present && bscConfCheck.value < MAINNET_MIN_BSC_CONFIRMATIONS)) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: BSC_BRIDGE_MIN_CONFIRMATIONS must be a canonical integer >= ${MAINNET_MIN_BSC_CONFIRMATIONS} (got ${JSON.stringify(env.BSC_BRIDGE_MIN_CONFIRMATIONS)}).`
    );
  }
  if (
    cfg.bscConfirmationsValid === false ||
    !Number.isInteger(cfg.minBscConfirmations) ||
    cfg.minBscConfirmations < MAINNET_MIN_BSC_CONFIRMATIONS ||
    cfg.minBscConfirmations >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: Resolved minBscConfirmations (${String(cfg.minBscConfirmations)}) is invalid or below ${MAINNET_MIN_BSC_CONFIRMATIONS}.`
    );
  }
  const siriusConfCheck = parseStrictCanonicalPositiveInt(env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS);
  if (!siriusConfCheck.ok || (siriusConfCheck.present && siriusConfCheck.value < MAINNET_MIN_SIRIUS_CONFIRMATIONS)) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: SIRIUS_BRIDGE_MIN_CONFIRMATIONS must be a canonical integer >= ${MAINNET_MIN_SIRIUS_CONFIRMATIONS} (got ${JSON.stringify(env.SIRIUS_BRIDGE_MIN_CONFIRMATIONS)}).`
    );
  }
  if (
    cfg.siriusConfirmationsValid === false ||
    !Number.isInteger(cfg.minSiriusConfirmations) ||
    cfg.minSiriusConfirmations < MAINNET_MIN_SIRIUS_CONFIRMATIONS ||
    cfg.minSiriusConfirmations >= Number.MAX_SAFE_INTEGER
  ) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: Resolved minSiriusConfirmations (${String(cfg.minSiriusConfirmations)}) is invalid or below ${MAINNET_MIN_SIRIUS_CONFIRMATIONS}.`
    );
  }

  // Enforce isolated BSC signers on Mainnet (no in-process validator signing inside clob-api)
  assertMainnetIsolatedSignersBoot(cfg, env, options);

  // rc-7 C-1: Never allow an asymmetric Day-0 Mainnet boot where Vault+Factory are configured
  // (deposits active) while BSC_MAINNET_BRIDGE_ENABLED !== 'true' (100% of withdrawals rejected)!
  if (cfg.contractsDeployed && String(env.BSC_MAINNET_BRIDGE_ENABLED || '').trim() !== 'true') {
    throw new Error(
      'FAIL-CLOSED ON MAINNET: Vault & Factory addresses are configured, but BSC_MAINNET_BRIDGE_ENABLED is not "true". ' +
        'Set BSC_MAINNET_BRIDGE_ENABLED=true in /etc/sirius-clob/api.env once ready to open both deposits & withdrawals.'
    );
  }

  const warning =
    '⚠️  [BRIDGE_MODE=single_host_capped] ALL VALIDATOR SIGNING KEYS RESIDE ON ONE HOST. ' +
    'This deployment is an operator-run capped beta — safety relies on configured caps, offline admin/unpauser/guardian keys, and external monitoring.';
  console.warn('\n' + '='.repeat(100));
  console.warn(warning);
  console.warn(
    `   Caps: BNB daily=${env.BSC_MAINNET_BNB_MAX_DAILY}, totalDeposit=${env.BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT}, hotFloat=${env.SIRIUS_MAINNET_BNB_HOT_FLOAT_LIMIT} | ` +
      `USDT daily=${env.BSC_MAINNET_USDT_MAX_DAILY}, totalDeposit=${env.BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT}, hotFloat=${env.SIRIUS_MAINNET_USDT_HOT_FLOAT_LIMIT}`
  );
  console.warn('='.repeat(100) + '\n');

  return { ok: true, mode, warning };
}

// ============================================================================
// Address & Memo Validation (Strict Checksum + Network Isolation)
// ============================================================================

function validateSiriusAddress(rawAddr, expectedNetworkType = config.NETWORK_TYPE) {
  const clean = String(rawAddr || '').replace(/[- ]/g, '').trim().toUpperCase();
  const expectedPrefix = Number(expectedNetworkType) === 184 ? 'X' : 'V';
  if (!clean.startsWith(expectedPrefix) || !/^[VX][A-Z2-7]{39}$/.test(clean)) {
    return { valid: false, address: null, error: `Expected 40-char Sirius ${expectedPrefix}... address` };
  }
  try {
    const { Address, RawAddress } = require('tsjs-xpx-chain-sdk');
    if (RawAddress && typeof RawAddress.isValidAddress === 'function') {
      if (!RawAddress.isValidAddress(RawAddress.stringToAddress(clean))) {
        return { valid: false, address: null, error: 'Sirius address checksum failed' };
      }
    }
    const parsed = Address.createFromRawAddress(clean);
    if (parsed.networkType !== Number(expectedNetworkType)) {
      return { valid: false, address: null, error: `Sirius address belongs to wrong network (${parsed.networkType})` };
    }
    return { valid: true, address: parsed.plain(), error: null };
  } catch (err) {
    return { valid: false, address: null, error: err.message || 'Invalid Sirius address' };
  }
}

function validateEvmAddress(rawAddr) {
  const s = String(rawAddr || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) {
    return { valid: false, address: null, error: 'Expected 42-char 0x BSC address' };
  }
  try {
    const checksummed = ethers.getAddress(s);
    if (checksummed === ethers.ZeroAddress) {
      return { valid: false, address: null, error: 'Zero address not allowed' };
    }
    return { valid: true, address: checksummed, error: null };
  } catch (_) {
    return { valid: false, address: null, error: 'Invalid EVM address checksum' };
  }
}

function parseBscWithdrawMemo(memo) {
  const txt = String(memo || '').trim();
  const m = txt.match(/^(?:BSC:|WITHDRAW:)?\s*(0x[0-9a-fA-F]{40})\s*$/i);
  if (!m) return { valid: false, address: null, error: 'Expected memo format BSC:0x<40-hex>' };
  return validateEvmAddress(m[1]);
}

function formatBscWithdrawMemo(bscAddress) {
  const v = validateEvmAddress(bscAddress);
  if (!v.valid) throw new Error(v.error);
  return `BSC:${v.address}`;
}

// ============================================================================
// Exact Off-Chain CREATE2 Personal Deposit Address Computation
// ============================================================================

function computePersonalDepositAddress(siriusAddress, overrideConfig = null) {
  const cfg = overrideConfig || getActiveBridgeConfig();
  const v = validateSiriusAddress(siriusAddress, cfg.siriusNetworkType);
  if (!v.valid) {
    throw new Error(`Invalid Sirius address: ${v.error}`);
  }
  if (!ethers.isAddress(cfg.factoryAddress) || !ethers.isAddress(cfg.vaultAddress)) {
    return {
      mode: 'pending_contract_deployment',
      siriusAddress: v.address,
      depositAddress: null,
      salt: ethers.keccak256(ethers.toUtf8Bytes(v.address)),
      factoryAddress: cfg.factoryAddress || null,
      vaultAddress: cfg.vaultAddress || null,
    };
  }
  const legacyFactory = String(BRIDGE_ABI.legacyTestnet2FactoryAddress || '').toLowerCase();
  const activeForwarderBytecode =
    legacyFactory &&
    String(cfg.factoryAddress || '').toLowerCase() === legacyFactory &&
    BRIDGE_ABI.legacyTestnet2ForwarderCreationBytecode
      ? BRIDGE_ABI.legacyTestnet2ForwarderCreationBytecode
      : BRIDGE_ABI.forwarderCreationBytecode;

  if (!activeForwarderBytecode || !activeForwarderBytecode.startsWith('0x')) {
    throw new Error('Compiled SiriusDepositForwarder bytecode unavailable in bridge_abi.json');
  }

  const coder = ethers.AbiCoder.defaultAbiCoder();
  const constructorArgs = coder.encode(['address', 'string'], [cfg.vaultAddress, v.address]);
  const initCode = ethers.concat([activeForwarderBytecode, constructorArgs]);
  const initCodeHash = ethers.keccak256(initCode);
  const salt = ethers.keccak256(ethers.toUtf8Bytes(v.address));
  const depositAddress = ethers.getCreate2Address(cfg.factoryAddress, salt, initCodeHash);

  return {
    mode: 'create2_keyless_forwarder',
    siriusAddress: v.address,
    depositAddress,
    salt,
    initCodeHash,
    factoryAddress: cfg.factoryAddress,
    vaultAddress: cfg.vaultAddress,
    bscChainId: cfg.bscChainId,
    bscNetworkName: cfg.bscNetworkName,
  };
}

// ============================================================================
// Exact BigInt Quantization & Withdrawal Fee Quoting
// ============================================================================

function parseDecimalToSiriusAtomic(amountInput) {
  const s = String(amountInput ?? '').trim();
  if (!/^\d+(?:\.\d+)?$/.test(s)) return 0n;
  const [intPart, fracPart = ''] = s.split('.');
  const paddedFrac = (fracPart + '000000').slice(0, 6);
  return BigInt(intPart) * 1_000_000n + BigInt(paddedFrac);
}

/**
 * Strict canonical decimal parser for Mainnet bridge caps (rc-8 / Hunt #17 M-1).
 * Accepts ONLY non-empty canonical decimals with at most 6 fractional digits (e.g. "0.25", "100")
 * that convert to a strictly positive Sirius atomic BigInt (> 0n).
 * Rejects leading-dot (".25"), scientific notation ("1e0"), commas ("0,5"), and sub-atomic ("0.0000001").
 */
function parseStrictCanonicalPositiveSiriusAtomic(amountInput) {
  const s = String(amountInput ?? '').trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(s)) {
    return { ok: false, atomic: 0n };
  }
  const atomic = parseDecimalToSiriusAtomic(s);
  if (atomic <= 0n) {
    return { ok: false, atomic: 0n };
  }
  return { ok: true, atomic };
}

function quoteWithdrawal({ token, amount, overrideConfig = null }) {
  const cfg = overrideConfig || getActiveBridgeConfig();
  const sym = String(token || '').trim().toUpperCase();
  const tok = cfg.tokens[sym];
  if (!tok) {
    return { ok: false, error: `Unsupported bridge token: ${token}` };
  }

  if (typeof amount !== 'bigint') {
    const rawStr = String(amount ?? '').trim();
    if (/^\d+\.\d{7,}$/.test(rawStr)) {
      return {
        ok: false,
        code: 'TOO_MANY_DECIMALS',
        error: `Amount supports at most 6 decimal places (got "${rawStr}")`,
      };
    }
  }
  const grossAtomic = typeof amount === 'bigint' ? amount : parseDecimalToSiriusAtomic(amount);
  if (grossAtomic <= 0n) {
    return { ok: false, error: 'Withdrawal amount must be greater than zero' };
  }

  const pctFeeAtomic = (grossAtomic * BigInt(tok.feeBps) + 9999n) / 10_000n; // ceil to atomic unit
  const feeAtomic = pctFeeAtomic > tok.minFeeAtomic ? pctFeeAtomic : tok.minFeeAtomic;
  const netAtomic = grossAtomic > feeAtomic ? grossAtomic - feeAtomic : 0n;

  const grossWei = grossAtomic * BSC_TO_SIRIUS_SCALE;
  const feeWei = feeAtomic * BSC_TO_SIRIUS_SCALE;
  const netWei = netAtomic * BSC_TO_SIRIUS_SCALE;

  if (grossAtomic < tok.minWithdrawAtomic) {
    return {
      ok: false,
      code: 'BELOW_MIN_WITHDRAW',
      error: `Minimum withdrawal is ${tok.minWithdrawFloat} ${sym}`,
      minWithdrawFloat: tok.minWithdrawFloat,
    };
  }
  if (netAtomic <= 0n) {
    return {
      ok: false,
      code: 'AMOUNT_BELOW_FEE',
      error: `Amount must exceed bridge withdrawal fee (${Number(feeAtomic) / 1e6} ${sym})`,
    };
  }
  if (grossAtomic > tok.maxSingleWithdrawAtomic) {
    return {
      ok: false,
      code: 'EXCEEDS_SINGLE_CAP',
      error: `Maximum single withdrawal is ${Number(tok.maxSingleWithdrawAtomic) / 1e6} ${sym}`,
      maxSingleWithdrawFloat: Number(tok.maxSingleWithdrawAtomic) / 1e6,
    };
  }

  return {
    ok: true,
    token: sym,
    bscTokenAddress: tok.bscTokenAddress,
    siriusMosaicId: tok.siriusMosaicId,
    grossAtomic: grossAtomic.toString(),
    feeAtomic: feeAtomic.toString(),
    netAtomic: netAtomic.toString(),
    grossWei: grossWei.toString(),
    feeWei: feeWei.toString(),
    netWei: netWei.toString(),
    grossFloat: Number(grossAtomic) / 1e6,
    feeFloat: Number(feeAtomic) / 1e6,
    netFloat: Number(netAtomic) / 1e6,
    feeBps: tok.feeBps,
    minFeeFloat: Number(tok.minFeeAtomic) / 1e6,
    siriusBridgeAddress: cfg.siriusBridgeAddress,
    bscChainId: cfg.bscChainId,
    vaultAddress: cfg.vaultAddress,
  };
}

/**
 * Builds the exact unsigned Sirius L1 transfer instruction for 1-click withdrawal from Web Wallet.
 */
function buildSiriusWithdrawInstruction({ token, amount, bscRecipient, overrideConfig = null }) {
  const cfg = overrideConfig || getActiveBridgeConfig();
  if (cfg.isMainnet && !cfg.ready) {
    return { ok: false, code: 'MAINNET_BRIDGE_DISABLED', error: 'BSC Mainnet bridge is not enabled yet.' };
  }
  const evmCheck = validateEvmAddress(bscRecipient);
  if (!evmCheck.valid) {
    return { ok: false, code: 'INVALID_BSC_ADDRESS', error: evmCheck.error };
  }
  const quote = quoteWithdrawal({ token, amount, overrideConfig: cfg });
  if (!quote.ok) return quote;

  if (!cfg.siriusBridgeAddress) {
    return { ok: false, code: 'BRIDGE_ADDRESS_MISSING', error: 'Sirius bridge burn address is not configured' };
  }

  return {
    ok: true,
    quote,
    siriusTransfer: {
      recipientAddress: cfg.siriusBridgeAddress,
      mosaicId: quote.siriusMosaicId,
      amountAtomic: quote.grossAtomic,
      message: formatBscWithdrawMemo(evmCheck.address),
      networkType: cfg.siriusNetworkType,
      generationHash: config.GENERATION_HASH,
    },
    bscRecipient: evmCheck.address,
    estimatedTimeSec: 90,
  };
}

// ============================================================================
// 2-of-3 EVM Validator EIP-712 Quorum Signing & Verification
// ============================================================================

let bridgeCircuitBreaker = { tripped: false, reason: null, trippedAt: null };
let bridgeCircuitBreakerLoadedEnv = null;
let cachedEvmValidators = null;
let cachedEvmValidatorsKey = '';

function resolveBreakerNetworkEnv(overrideNetworkEnv = null) {
  if (overrideNetworkEnv) return String(overrideNetworkEnv).trim();
  try {
    return getActiveBridgeConfig().networkEnv;
  } catch (_) {
    return String(l1Config.NETWORK_ENV || (l1Config.NETWORK_TYPE === 184 ? 'mainnet' : 'testnet2'));
  }
}

function loadBridgeCircuitBreakerState(overrideNetworkEnv = null, customDb = null) {
  const env = resolveBreakerNetworkEnv(overrideNetworkEnv);
  try {
    if (typeof clobDb.getBridgeCircuitBreakerState === 'function') {
      const persisted = clobDb.getBridgeCircuitBreakerState(env, customDb);
      if (persisted) {
        bridgeCircuitBreaker = {
          tripped: Boolean(persisted.tripped),
          reason: persisted.reason || null,
          trippedAt: persisted.trippedAt || null,
        };
      }
    }
    bridgeCircuitBreakerLoadedEnv = env;
  } catch (err) {
    // Fail closed if SQLite breaker state cannot be read
    bridgeCircuitBreaker = {
      tripped: true,
      reason: `Failed to load persisted bridge circuit-breaker state (${err.message}) — fail-closed halt`,
      trippedAt: Date.now(),
    };
    bridgeCircuitBreakerLoadedEnv = env;
  }
  return { ...bridgeCircuitBreaker };
}

function setBridgeCircuitBreaker(tripped, reason = null, { networkEnv = null, customDb = null } = {}) {
  const env = resolveBreakerNetworkEnv(networkEnv);
  bridgeCircuitBreaker = {
    tripped: Boolean(tripped),
    reason: tripped ? String(reason || 'Watchtower solvency guard tripped') : null,
    trippedAt: tripped ? Date.now() : null,
  };
  bridgeCircuitBreakerLoadedEnv = env;
  try {
    if (typeof clobDb.saveBridgeCircuitBreakerState === 'function') {
      clobDb.saveBridgeCircuitBreakerState(env, bridgeCircuitBreaker, customDb);
    }
  } catch (err) {
    console.error(`[BridgeQuorum] ⚠️ Failed to persist bridge circuit-breaker state: ${err.message}`);
  }
  return { ...bridgeCircuitBreaker };
}

function getBridgeCircuitBreakerStatus(overrideNetworkEnv = null, customDb = null) {
  const env = resolveBreakerNetworkEnv(overrideNetworkEnv);
  if (customDb || bridgeCircuitBreakerLoadedEnv !== env) {
    loadBridgeCircuitBreakerState(env, customDb);
  }
  return { ...bridgeCircuitBreaker };
}

function getEvmValidatorWallets(overrideWallets = null, overrideConfig = null) {
  if (Array.isArray(overrideWallets) && overrideWallets.length > 0) {
    return overrideWallets;
  }

  const cfg = overrideConfig || getActiveBridgeConfig();
  const singleSignerPk = readSecretEnv('BSC_BRIDGE_SIGNER_PK');
  const envKeys = [
    singleSignerPk,
    readSecretEnv('BSC_BRIDGE_VALIDATOR_1_PK'),
    readSecretEnv('BSC_BRIDGE_VALIDATOR_2_PK'),
    readSecretEnv('BSC_BRIDGE_VALIDATOR_3_PK'),
  ]
    .map((k) => String(k || '').trim())
    .filter(Boolean);

  // Deduplicate identical private keys if someone sets both BSC_BRIDGE_SIGNER_PK and VALIDATOR_1_PK
  const uniqueEnvKeys = Array.from(new Set(envKeys));
  const keyFingerprint = uniqueEnvKeys.length > 0
    ? crypto.createHash('sha256').update(uniqueEnvKeys.join('|')).digest('hex').slice(0, 16)
    : 'none';
  const cacheKey = `${cfg.bscChainId}:${cfg.isMainnet ? 'main' : 'test'}:${uniqueEnvKeys.length}:${keyFingerprint}:${String(process.env.NODE_ENV || '').toLowerCase()}:${String(process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS || '').toLowerCase()}`;
  if (cachedEvmValidators && cachedEvmValidatorsKey === cacheKey) return cachedEvmValidators;

  if (uniqueEnvKeys.length > 0) {
    cachedEvmValidators = uniqueEnvKeys.map((pk, idx) => {
      const normalized = pk.startsWith('0x') ? pk : `0x${pk}`;
      const w = new ethers.Wallet(normalized);
      return {
        nodeName: uniqueEnvKeys.length === 1 ? 'bridge-signer' : `node${idx + 1}`,
        address: w.address,
        wallet: w,
      };
    });
    cachedEvmValidatorsKey = cacheKey;
    return cachedEvmValidators;
  }

  if (cfg.isMainnet) {
    throw new Error('FAIL-CLOSED ON MAINNET: set BSC_BRIDGE_SIGNER_PK (1-server capped mode) or BSC_BRIDGE_VALIDATOR_*_PK');
  }
  if (
    String(process.env.NODE_ENV || '').toLowerCase() === 'production' &&
    String(process.env.ALLOW_DETERMINISTIC_TEST_VALIDATORS || '').toLowerCase() !== 'true'
  ) {
    throw new Error(
      'FAIL-CLOSED IN PRODUCTION: set BSC_BRIDGE_SIGNER_PK or BSC_BRIDGE_VALIDATOR_*_PK (deterministic test keys require NODE_ENV!=production or ALLOW_DETERMINISTIC_TEST_VALIDATORS=true)'
    );
  }

  // Deterministic Testnet-only EVM validator keys (NEVER used on Mainnet!)
  cachedEvmValidators = ['node1', 'node2', 'node3'].map((name) => {
    const seed = crypto
      .createHash('sha256')
      .update(`sirius-bsc-bridge-testnet-evm-validator:${cfg.bscChainId}:${name}`)
      .digest('hex');
    const w = new ethers.Wallet(`0x${seed}`);
    return { nodeName: name, address: w.address, wallet: w };
  });
  cachedEvmValidatorsKey = cacheKey;
  return cachedEvmValidators;
}

let cachedRemoteSignerList = [];

function getRemoteBscSignerEndpoints(env = process.env) {
  const raw = String(env.BSC_SIGNER_ENDPOINTS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => /^https?:\/\/[^/\s]+/i.test(s));
  const seen = new Set();
  const distinct = [];
  for (const u of raw) {
    const k = u.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      distinct.push(u);
    }
  }
  return distinct;
}

async function refreshRemoteSignerMetadata() {
  const endpoints = getRemoteBscSignerEndpoints();
  if (endpoints.length === 0) return [];
  const results = await Promise.allSettled(
    endpoints.map(async (ep) => {
      const r = await fetch(`${ep}/health`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (!d?.ok || !ethers.isAddress(d.signerAddress)) throw new Error('Invalid /health response');
      return { nodeName: d.nodeName || ep, address: ethers.getAddress(d.signerAddress), endpoint: ep };
    })
  );
  const loaded = [];
  const seen = new Set();
  for (const res of results) {
    if (res.status === 'fulfilled') {
      const k = res.value.address.toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        loaded.push(res.value);
      }
    }
  }
  loaded.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  if (loaded.length > 0) cachedRemoteSignerList = loaded;
  return loaded;
}

const VAULT_VALIDATOR_CACHE_TTL_MS = 60_000;
const vaultValidatorWhitelistCache = new Map(); // `${vaultLower}:${signerLower}` -> { valid, checkedAtMs }
const VAULT_IS_VALIDATOR_ABI = ['function isValidator(address) view returns (bool)'];

/**
 * rc-10 (Hunt #21 L-3): Filter collected remote signer signatures against the on-chain Vault's
 * active `isValidator(address)` whitelist so a stale/rotated-out or spare signer container
 * can NEVER cause SiriusBridgeVault._verifyValidatorSignatures() to revert with InvalidOrDuplicateSigner!
 */
async function filterEntriesByVaultValidators(
  entries,
  cfg,
  { overrideProvider = null, overrideValidatorWhitelist = null } = {}
) {
  if (!Array.isArray(entries) || entries.length === 0) {
    return { filtered: [], rejectedErrors: [], whitelistChecked: false };
  }
  if (overrideValidatorWhitelist) {
    const allow = new Set(
      Array.from(overrideValidatorWhitelist).map((a) => String(a || '').trim().toLowerCase())
    );
    const filtered = [];
    const rejectedErrors = [];
    for (const e of entries) {
      if (allow.has(e.address.toLowerCase())) {
        filtered.push(e);
      } else {
        rejectedErrors.push(`${e.nodeName}: NOT_IN_VAULT_VALIDATOR_SET (${e.address})`);
      }
    }
    return { filtered, rejectedErrors, whitelistChecked: true };
  }

  const vaultLower = String(cfg.vaultAddress || '').toLowerCase();
  const nowMs = Date.now();
  const candidateProviders = overrideProvider
    ? [overrideProvider]
    : (cfg.bscRpcUrls || []).map((u) => new ethers.JsonRpcProvider(u, cfg.bscChainId, { staticNetwork: true }));
  if (!vaultLower || candidateProviders.length === 0) {
    return { filtered: entries, rejectedErrors: [], whitelistChecked: false };
  }

  const requiredFalseAgreement = cfg.isMainnet && !overrideProvider && candidateProviders.length >= 2
    ? Math.max(2, Number(cfg.minBscRpcAgreement) || 2)
    : 1;

  const checkSingle = async (addr) => {
    const key = `${vaultLower}:${addr.toLowerCase()}`;
    const cached = vaultValidatorWhitelistCache.get(key);
    // rc-11 (Hunt #22 L-2): Only cache POSITIVE `valid === true` results (60s) so 1 lagging RPC
    // answering `false` during a validator rotation can NEVER poison withdrawals for 60s!
    if (cached && cached.valid === true && nowMs - cached.checkedAtMs < VAULT_VALIDATOR_CACHE_TTL_MS) {
      return { known: true, valid: true };
    }
    const settled = await Promise.allSettled(
      candidateProviders.map(async (prov) => {
        const vault = new ethers.Contract(cfg.vaultAddress, VAULT_IS_VALIDATOR_ABI, prov);
        const res = await Promise.race([
          vault.isValidator(addr),
          new Promise((_, rej) => setTimeout(() => rej(new Error('isValidator timeout')), 4000)),
        ]);
        return Boolean(res);
      })
    );
    let trueVotes = 0;
    let falseVotes = 0;
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        if (s.value) trueVotes += 1;
        else falseVotes += 1;
      }
    }
    if (trueVotes > 0 && falseVotes === 0) {
      vaultValidatorWhitelistCache.set(key, { valid: true, checkedAtMs: Date.now() });
      return { known: true, valid: true };
    }
    if (falseVotes >= requiredFalseAgreement && trueVotes === 0) {
      // Confirmed non-whitelisted across required independent providers (do not long-cache negative)
      vaultValidatorWhitelistCache.delete(key);
      return { known: true, valid: false };
    }
    if (trueVotes > 0 && falseVotes > 0) {
      console.warn(
        `[BridgeQuorum] ⚠️ BSC RPC disagreement on vault.isValidator(${addr}): true=${trueVotes}, false=${falseVotes} (failing open; Vault enforces on-chain)`
      );
    }
    return { known: false, valid: true };
  };

  const results = await Promise.all(entries.map((e) => checkSingle(e.address)));
  const filtered = [];
  const rejectedErrors = [];
  let anyKnown = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const r = results[i];
    if (r.known) anyKnown = true;
    if (r.known && !r.valid) {
      rejectedErrors.push(`${e.nodeName}: NOT_IN_VAULT_VALIDATOR_SET (${e.address})`);
      console.warn(`[BridgeQuorum] ⚠️ Dropping non-whitelisted signer ${e.nodeName} (${e.address}) from withdrawal quorum`);
    } else {
      filtered.push(e);
    }
  }
  return { filtered, rejectedErrors, whitelistChecked: anyKnown };
}

/**
 * Independent 2-of-3 EVM validator policy verification + EIP-712 signature generation
 * matching SiriusBridgeVault.sol `_verifyValidatorSignatures` bit-for-bit.
 */
async function signWithdrawalQuorum(
  { siriusTxHash, token, recipient, amountWei, feeWei, deadline = null },
  { overrideWallets = null, overrideConfig = null, overrideProvider = null, overrideValidatorWhitelist = null } = {}
) {
  const breaker = getBridgeCircuitBreakerStatus(overrideConfig?.networkEnv || null);
  if (breaker.tripped) {
    return { ok: false, code: 'CIRCUIT_BREAKER_TRIPPED', error: breaker.reason };
  }

  const cfg = overrideConfig || getActiveBridgeConfig();
  if (cfg.isMainnet && !cfg.ready) {
    return { ok: false, code: 'MAINNET_BRIDGE_DISABLED', error: 'BSC Mainnet bridge is not enabled yet.' };
  }
  const minReqThresh = cfg.isMainnet ? 2 : 1;
  if (!Number.isInteger(cfg.threshold) || cfg.threshold < minReqThresh) {
    return { ok: false, code: 'INVALID_THRESHOLD', error: `Invalid bridge quorum threshold (${String(cfg.threshold)})` };
  }
  if (!ethers.isAddress(cfg.vaultAddress)) {
    return { ok: false, code: 'VAULT_NOT_CONFIGURED', error: 'BSC bridge vaultAddress is not configured' };
  }

  const cleanHash = String(siriusTxHash || '').replace(/^0x/i, '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    return { ok: false, code: 'INVALID_SIRIUS_TX_HASH', error: 'Expected 64-hex Sirius transaction hash' };
  }
  const siriusTxHashBytes32 = `0x${cleanHash.toLowerCase()}`;

  const sym = String(token || '').trim().toUpperCase();
  const tok = cfg.tokens[sym];
  if (!tok) {
    return { ok: false, code: 'UNSUPPORTED_TOKEN', error: `Unsupported token ${token}` };
  }

  const evmCheck = validateEvmAddress(recipient);
  if (!evmCheck.valid) {
    return { ok: false, code: 'INVALID_RECIPIENT', error: evmCheck.error };
  }

  const amtWeiBi = BigInt(amountWei);
  const feeWeiBi = BigInt(feeWei);
  if (amtWeiBi <= 0n || amtWeiBi % BSC_TO_SIRIUS_SCALE !== 0n) {
    return { ok: false, code: 'UNQUANTIZED_AMOUNT', error: 'amountWei must be positive multiple of 1e12' };
  }
  if (feeWeiBi < 0n || feeWeiBi >= amtWeiBi || feeWeiBi % BSC_TO_SIRIUS_SCALE !== 0n) {
    return { ok: false, code: 'INVALID_FEE', error: 'feeWei must be < amountWei and multiple of 1e12' };
  }
  const amtAtomic = amtWeiBi / BSC_TO_SIRIUS_SCALE;
  // Mirror SiriusBridgeVault._validateAndRecordWithdraw fee check: feeWei <= quoteWithdrawFee(token, amountWei)
  const pctFeeAtomic = (amtAtomic * BigInt(tok.feeBps) + 9999n) / 10_000n;
  const expectedMaxFeeWei = (pctFeeAtomic > tok.minFeeAtomic ? pctFeeAtomic : tok.minFeeAtomic) * BSC_TO_SIRIUS_SCALE;
  if (feeWeiBi > expectedMaxFeeWei) {
    return { ok: false, code: 'FEE_EXCEEDS_CEILING', error: 'feeWei exceeds quoted protocol fee' };
  }
  if (amtAtomic > tok.maxSingleWithdrawAtomic) {
    return { ok: false, code: 'EXCEEDS_SINGLE_CAP', error: `Amount exceeds single cap for ${sym}` };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  // Hunt #11 H-3 + Hunt #14 L-2: Quantize default withdrawal deadline to deterministic 30-min buckets
  // strictly capped <= WITHDRAW_PROOF_TTL_SEC (30m..60m lead) so staggered 20s relayer ticks request
  // the exact same integer deadline without ever exceeding the 1-hour proof TTL!
  const DEADLINE_BUCKET_SEC = 1800;
  let finalDeadline = deadline
    ? Number(deadline)
    : Math.floor((nowSec + WITHDRAW_PROOF_TTL_SEC) / DEADLINE_BUCKET_SEC) * DEADLINE_BUCKET_SEC;
  if (!deadline && finalDeadline < nowSec + 900) {
    finalDeadline = nowSec + WITHDRAW_PROOF_TTL_SEC;
  }
  if (!Number.isFinite(finalDeadline) || finalDeadline <= nowSec) {
    return { ok: false, code: 'EXPIRED_DEADLINE', error: 'Withdrawal signature deadline is in the past' };
  }

  const domain = {
    name: 'SiriusBridgeVault',
    version: '1',
    chainId: cfg.bscChainId,
    verifyingContract: cfg.vaultAddress,
  };
  let value = {
    siriusTxHash: siriusTxHashBytes32,
    token: tok.bscTokenAddress,
    recipient: evmCheck.address,
    amountWei: amtWeiBi,
    feeWei: feeWeiBi,
    deadline: BigInt(finalDeadline),
  };

  const remoteEndpoints = !overrideWallets ? getRemoteBscSignerEndpoints() : [];
  if (remoteEndpoints.length > 0) {
    const authToken = readSecretEnv('BSC_SIGNER_AUTH_TOKEN');
    if (!authToken) {
      return {
        ok: false,
        code: 'SIGNER_AUTH_MISSING',
        error: 'BSC_SIGNER_AUTH_TOKEN_FILE / BSC_SIGNER_AUTH_TOKEN is required when BSC_SIGNER_ENDPOINTS is set',
      };
    }

    const requestRemoteQuorumForDeadline = async (targetDeadline) => {
      const targetValue = { ...value, deadline: BigInt(targetDeadline) };
      const settled = await Promise.allSettled(
        remoteEndpoints.map(async (ep) => {
          const res = await fetch(`${ep}/sign-withdrawal`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Signer-Auth': authToken,
            },
            body: JSON.stringify({ siriusTxHash: cleanHash, deadline: targetDeadline }),
            signal: AbortSignal.timeout(8000),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data.ok) {
            const err = new Error(`${ep}: ${data.code || `HTTP_${res.status}`} ${data.error || ''}`.trim());
            err.code = data.code || `HTTP_${res.status}`;
            err.existingDeadline = Number(data.existingDeadline || 0);
            throw err;
          }
          return { ep, data };
        })
      );

      const validEntries = [];
      const seenAddrs = new Set();
      const signerErrors = [];
      const activeExistingDeadlines = [];
      for (const item of settled) {
        if (item.status !== 'fulfilled') {
          signerErrors.push(item.reason?.message || String(item.reason));
          if (
            item.reason?.code === 'DEADLINE_STILL_ACTIVE' &&
            Number.isFinite(item.reason.existingDeadline) &&
            item.reason.existingDeadline >= nowSec + 120
          ) {
            activeExistingDeadlines.push(item.reason.existingDeadline);
          }
          continue;
        }
        const { ep, data } = item.value;
        const sv = data.value || {};
        const paramsMatch =
          String(sv.siriusTxHash || '').toLowerCase() === siriusTxHashBytes32.toLowerCase() &&
          String(sv.token || '').toLowerCase() === tok.bscTokenAddress.toLowerCase() &&
          String(sv.recipient || '').toLowerCase() === evmCheck.address.toLowerCase() &&
          String(sv.amountWei || '') === amtWeiBi.toString() &&
          String(sv.feeWei || '') === feeWeiBi.toString() &&
          String(sv.deadline || '') === String(targetDeadline);
        if (!paramsMatch) {
          signerErrors.push(`${ep}: VALUE_MISMATCH`);
          continue;
        }
        let recovered;
        try {
          recovered = ethers.verifyTypedData(domain, WITHDRAW_EIP712_TYPES, targetValue, data.signature);
        } catch (err) {
          signerErrors.push(`${ep}: BAD_SIGNATURE (${err.message})`);
          continue;
        }
        if (!ethers.isAddress(data.signerAddress) || recovered.toLowerCase() !== data.signerAddress.toLowerCase()) {
          signerErrors.push(`${ep}: SIGNER_RECOVERY_MISMATCH`);
          continue;
        }
        const addrLower = recovered.toLowerCase();
        if (seenAddrs.has(addrLower)) continue;
        seenAddrs.add(addrLower);
        validEntries.push({
          nodeName: data.nodeName || ep,
          address: ethers.getAddress(recovered),
          signature: data.signature,
        });
      }
      validEntries.sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
      return { validEntries, signerErrors, activeExistingDeadlines, targetDeadline, targetValue };
    };

    let attempt = await requestRemoteQuorumForDeadline(finalDeadline);
    // Hunt #11 H-3: If any signer holds an active signature for a different deadline, converge onto it!
    if (attempt.validEntries.length < cfg.threshold && !deadline && attempt.activeExistingDeadlines.length > 0) {
      const candidateDeadline = attempt.activeExistingDeadlines[0];
      if (candidateDeadline !== finalDeadline) {
        const retryAttempt = await requestRemoteQuorumForDeadline(candidateDeadline);
        if (retryAttempt.validEntries.length >= attempt.validEntries.length) {
          attempt = retryAttempt;
        }
      }
    }

    finalDeadline = attempt.targetDeadline;
    value = attempt.targetValue;
    const { validEntries: rawValidEntries, signerErrors: rawSignerErrors } = attempt;
    const wlCheck = await filterEntriesByVaultValidators(rawValidEntries, cfg, {
      overrideProvider,
      overrideValidatorWhitelist,
    });
    const validEntries = wlCheck.filtered;
    const signerErrors = [...rawSignerErrors, ...wlCheck.rejectedErrors];
    if (validEntries.length < cfg.threshold) {
      return {
        ok: false,
        code: 'INSUFFICIENT_REMOTE_QUORUM',
        error: `Only ${validEntries.length}/${cfg.threshold} whitelisted isolated BSC signers approved withdrawal`,
        quorumCount: validEntries.length,
        threshold: cfg.threshold,
        signerErrors,
      };
    }

    return {
      ok: true,
      quorumCount: validEntries.length,
      threshold: cfg.threshold,
      whitelistChecked: wlCheck.whitelistChecked,
      domain,
      types: WITHDRAW_EIP712_TYPES,
      value: {
        siriusTxHash: siriusTxHashBytes32,
        token: tok.bscTokenAddress,
        recipient: evmCheck.address,
        amountWei: amtWeiBi.toString(),
        feeWei: feeWeiBi.toString(),
        deadline: String(finalDeadline),
      },
      signatures: validEntries.map((e) => e.signature),
      signers: validEntries.map((e) => ({ nodeName: e.nodeName, address: e.address })),
      vaultAddress: cfg.vaultAddress,
      bscChainId: cfg.bscChainId,
      netPayoutWei: (amtWeiBi - feeWeiBi).toString(),
    };
  }

  if (cfg.isMainnet && !overrideWallets) {
    return {
      ok: false,
      code: 'MAINNET_ISOLATED_SIGNERS_REQUIRED',
      error: 'In-process validator signing is forbidden on Mainnet; configure BSC_SIGNER_ENDPOINTS for isolated bsc-signer containers.',
    };
  }

  const validators = getEvmValidatorWallets(overrideWallets, cfg);
  // Sort strictly ascending by address as required by SiriusBridgeVault._verifyValidatorSignatures
  const sorted = [...validators].sort((a, b) =>
    a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1
  );

  const signatures = [];
  const signers = [];
  const seenAddresses = new Set();
  for (const v of sorted) {
    const addrLower = v.address.toLowerCase();
    if (seenAddresses.has(addrLower)) continue;
    const sig = await v.wallet.signTypedData(domain, WITHDRAW_EIP712_TYPES, value);
    // Self-verify every signature locally before accepting (fail closed on malformed signer!)
    const recovered = ethers.verifyTypedData(domain, WITHDRAW_EIP712_TYPES, value, sig);
    if (recovered.toLowerCase() !== addrLower) {
      return {
        ok: false,
        code: 'SIGNATURE_VERIFICATION_FAILED',
        error: `Validator ${v.nodeName} (${v.address}) produced invalid EIP-712 signature`,
      };
    }
    seenAddresses.add(addrLower);
    signatures.push(sig);
    signers.push({ nodeName: v.nodeName, address: v.address });
  }

  if (signatures.length < cfg.threshold) {
    return {
      ok: false,
      code: 'INSUFFICIENT_QUORUM',
      error: `Only ${signatures.length}/${cfg.threshold} validator signatures produced`,
    };
  }

  return {
    ok: true,
    quorumCount: signatures.length,
    threshold: cfg.threshold,
    domain,
    types: WITHDRAW_EIP712_TYPES,
    value: {
      siriusTxHash: siriusTxHashBytes32,
      token: tok.bscTokenAddress,
      recipient: evmCheck.address,
      amountWei: amtWeiBi.toString(),
      feeWei: feeWeiBi.toString(),
      deadline: String(finalDeadline),
    },
    signatures,
    signers,
    vaultAddress: cfg.vaultAddress,
    bscChainId: cfg.bscChainId,
    netPayoutWei: (amtWeiBi - feeWeiBi).toString(),
  };
}

// ============================================================================
// Multi-RPC BSC Provider & On-Chain Vault Event Verification
// ============================================================================

async function withBscRpcFailover(fn, overrideConfig = null) {
  const cfg = overrideConfig || getActiveBridgeConfig();
  if (!cfg.bscRpcUrls.length) {
    throw new Error(`No BSC RPC URLs configured for ${cfg.bscNetworkName}`);
  }
  let lastErr = null;
  for (const url of cfg.bscRpcUrls) {
    try {
      const provider = new ethers.JsonRpcProvider(url, cfg.bscChainId, { staticNetwork: true });
      return await fn(provider, url);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('All BSC RPC endpoints failed');
}

function formatVaultShortTag(vaultAddress) {
  const clean = String(vaultAddress || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(clean)) {
    throw new Error(`Invalid vaultAddress for transfer ID scoping: "${vaultAddress}"`);
  }
  return clean.slice(2, 10).toLowerCase();
}

function buildDepositTransferId(bscChainId, vaultAddress, depositId) {
  const chainNum = Number(bscChainId);
  const depStr = String(depositId ?? '').trim();
  if (!Number.isInteger(chainNum) || chainNum <= 0 || !/^\d+$/.test(depStr)) {
    throw new Error(`Invalid deposit transfer ID params (chainId=${bscChainId}, depositId=${depositId})`);
  }
  return `IN:${chainNum}:${formatVaultShortTag(vaultAddress)}:${depStr}`;
}

/**
 * Verifies a BSC Vault Deposited(...) event from tx receipt and persists state in bridge_transfers.
 * rc-9 (Hunt #19 M-1 / Review H-1): On Mainnet, enforces multi-RPC agreement (>= 2 distinct providers
 * agreeing on receipt status, blockNumber, blockHash, and canonical Deposited log tuple) before
 * indexing or confirming any deposit!
 */
async function verifyAndIndexBscVaultDeposit(
  bscTxHash,
  { overrideProvider = null, overrideProviders = null, overrideConfig = null, customDb = null, minAgreement = null } = {}
) {
  const cfg = overrideConfig || getActiveBridgeConfig();
  const cleanHash = String(bscTxHash || '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(cleanHash)) {
    return { ok: false, code: 'INVALID_TX_HASH', error: 'Expected 0x-prefixed 64-hex BSC txHash' };
  }
  if (!ethers.isAddress(cfg.vaultAddress)) {
    return { ok: false, code: 'VAULT_NOT_CONFIGURED', error: 'BSC Vault contract address not configured' };
  }
  if (cfg.isMainnet && !cfg.ready) {
    return { ok: false, code: 'MAINNET_BRIDGE_DISABLED', error: 'BSC Mainnet bridge is not ready/configured' };
  }

  const requiredAgreement =
    minAgreement !== null && minAgreement !== undefined
      ? Number(minAgreement)
      : (cfg.isMainnet ? Math.max(2, Number(cfg.minBscRpcAgreement) || 2) : 1);
  if (!Number.isInteger(requiredAgreement) || requiredAgreement < (cfg.isMainnet ? 2 : 1)) {
    return { ok: false, code: 'INVALID_BSC_RPC_AGREEMENT', error: 'Invalid BSC RPC agreement requirement' };
  }

  const providers = Array.isArray(overrideProviders)
    ? overrideProviders.filter(Boolean)
    : overrideProvider
      ? [overrideProvider]
      : (cfg.bscRpcUrls || []).map((url) => new ethers.JsonRpcProvider(url, cfg.bscChainId, { staticNetwork: true }));

  if (providers.length < requiredAgreement) {
    return {
      ok: false,
      code: 'INSUFFICIENT_BSC_RPC_AGREEMENT',
      error: `Need at least ${requiredAgreement} independent BSC RPC provider(s) for deposit verification (got ${providers.length})`,
    };
  }

  const iface = new ethers.Interface(BRIDGE_ABI.vaultAbi);

  const queryProvider = async (provider) => {
    const [receipt, latestBlockRaw] = await Promise.all([
      provider.getTransactionReceipt(cleanHash),
      provider.getBlockNumber(),
    ]);
    const latestBlock = Number(latestBlockRaw);
    if (!Number.isSafeInteger(latestBlock) || latestBlock < 0) {
      return { status: 'error', error: new Error('Invalid BSC latestBlock') };
    }
    if (!receipt) {
      return { status: 'not_found', latestBlock };
    }
    if (receipt.status !== 1) {
      return { status: 'reverted', latestBlock };
    }

    const matchedDeposits = [];
    for (const log of receipt.logs || []) {
      if (String(log.address || '').toLowerCase() !== cfg.vaultAddress.toLowerCase()) continue;
      try {
        const parsed = iface.parseLog(log);
        if (parsed && parsed.name === 'Deposited') {
          matchedDeposits.push({
            logIndex: Number(log.index ?? log.logIndex ?? 0),
            depositId: parsed.args.depositId.toString(),
            token: String(parsed.args.token || '').toLowerCase(),
            sender: String(parsed.args.sender || '').toLowerCase(),
            amountWei: BigInt(parsed.args.amountWei).toString(),
            siriusAtomic: BigInt(parsed.args.siriusAtomic).toString(),
            siriusAddress: String(parsed.args.siriusAddress || '').trim(),
            args: parsed.args,
          });
        }
      } catch (_) {}
    }
    if (matchedDeposits.length === 0) {
      return { status: 'no_deposit_event', latestBlock };
    }

    const fingerprint = JSON.stringify({
      txHash: cleanHash,
      status: Number(receipt.status),
      blockNumber: Number(receipt.blockNumber),
      blockHash: receipt.blockHash ? String(receipt.blockHash).toLowerCase() : '',
      deposits: matchedDeposits.map((d) => ({
        logIndex: d.logIndex,
        depositId: d.depositId,
        token: d.token,
        sender: d.sender,
        amountWei: d.amountWei,
        siriusAtomic: d.siriusAtomic,
        siriusAddress: d.siriusAddress,
      })),
    });

    return {
      status: 'ok',
      receipt,
      latestBlock,
      matchedDeposits,
      fingerprint,
    };
  };

  let agreedResult = null;
  let conservativeLatestBlock = 0;

  if (requiredAgreement === 1) {
    // rc-10 (Hunt #20 B-3): Testnet single-RPC failover mode — do not short-circuit on a lagging first
    // provider's not_found/reverted/no_deposit_event; try all providers before returning terminal negative status.
    let lastErr = null;
    let sawReverted = false;
    let sawNoDepositEvent = false;
    let sawNotFound = false;
    for (const provider of providers) {
      try {
        const res = await queryProvider(provider);
        if (res.status === 'ok') {
          agreedResult = res;
          conservativeLatestBlock = res.latestBlock;
          break;
        }
        if (res.status === 'not_found') {
          sawNotFound = true;
          continue;
        }
        if (res.status === 'reverted') {
          sawReverted = true;
          continue;
        }
        if (res.status === 'no_deposit_event') {
          sawNoDepositEvent = true;
          continue;
        }
        lastErr = res.error || new Error('BSC RPC deposit query failed');
      } catch (err) {
        lastErr = err;
      }
    }
    if (!agreedResult) {
      if (sawReverted) return { ok: false, code: 'TX_REVERTED', error: 'BSC transaction reverted on-chain' };
      if (sawNoDepositEvent) {
        return { ok: false, code: 'NO_DEPOSIT_EVENT', error: 'No Deposited event emitted by official SiriusBridgeVault' };
      }
      if (sawNotFound) return { ok: false, code: 'TX_NOT_FOUND', error: 'BSC transaction not yet mined' };
      throw lastErr || new Error('All BSC RPC endpoints failed');
    }
  } else {
    // Mainnet multi-RPC consensus mode: require >= requiredAgreement providers with identical deposit receipt fingerprint
    const settled = await Promise.allSettled(providers.map((p) => queryProvider(p)));
    const okByFingerprint = new Map();
    let notFoundCount = 0;
    let revertedCount = 0;
    let noEventCount = 0;
    let lastErr = null;

    for (const s of settled) {
      if (s.status !== 'fulfilled') {
        lastErr = s.reason;
        continue;
      }
      const r = s.value;
      if (r.status === 'ok') {
        if (!okByFingerprint.has(r.fingerprint)) okByFingerprint.set(r.fingerprint, []);
        okByFingerprint.get(r.fingerprint).push(r);
      } else if (r.status === 'not_found') {
        notFoundCount += 1;
      } else if (r.status === 'reverted') {
        revertedCount += 1;
      } else if (r.status === 'no_deposit_event') {
        noEventCount += 1;
      } else if (r.error) {
        lastErr = r.error;
      }
    }

    if (okByFingerprint.size > 0) {
      const groups = Array.from(okByFingerprint.values()).sort((a, b) => b.length - a.length);
      const best = groups[0];
      const secondBest = groups[1] || null;
      if (best.length >= requiredAgreement && (!secondBest || best.length > secondBest.length)) {
        agreedResult = best[0];
        conservativeLatestBlock = best.reduce((min, item) => Math.min(min, item.latestBlock), best[0].latestBlock);
      } else if (groups.length > 1) {
        return {
          ok: false,
          code: 'BSC_RPC_DEPOSIT_MISMATCH',
          error: `Independent BSC RPC endpoints returned conflicting Deposited receipts for ${cleanHash}`,
        };
      } else {
        return {
          ok: false,
          code: 'INSUFFICIENT_BSC_RPC_AGREEMENT',
          error: `Only ${best.length}/${requiredAgreement} BSC RPC endpoint(s) confirmed identical Deposited receipt for ${cleanHash}`,
        };
      }
    } else if (revertedCount >= requiredAgreement) {
      return { ok: false, code: 'TX_REVERTED', error: 'BSC transaction reverted on-chain' };
    } else if (noEventCount >= requiredAgreement) {
      return { ok: false, code: 'NO_DEPOSIT_EVENT', error: 'No Deposited event emitted by official SiriusBridgeVault' };
    } else if (notFoundCount >= requiredAgreement) {
      return { ok: false, code: 'TX_NOT_FOUND', error: 'BSC transaction not yet mined' };
    } else {
      return {
        ok: false,
        code: 'INSUFFICIENT_BSC_RPC_AGREEMENT',
        error: lastErr ? `BSC RPC deposit consensus unavailable: ${lastErr.message}` : `Fewer than ${requiredAgreement} BSC RPC endpoints agreed for ${cleanHash}`,
      };
    }
  }

  const receipt = agreedResult.receipt;
  const confirmations = Math.max(0, Number(conservativeLatestBlock) - Number(receipt.blockNumber) + 1);
  const matchedDeposits = agreedResult.matchedDeposits.map((d) => d.args);

  // NaN-safe & floor-safe confirmation gate (Hunt #18 M-1)
  const minRequiredBscConf =
    Number.isInteger(cfg.minBscConfirmations) &&
    cfg.minBscConfirmations >= (cfg.isMainnet ? MAINNET_MIN_BSC_CONFIRMATIONS : 1) &&
    cfg.minBscConfirmations < Number.MAX_SAFE_INTEGER
      ? cfg.minBscConfirmations
      : Number.MAX_SAFE_INTEGER;
  const finalConfirmed = confirmations >= minRequiredBscConf;
  const savedTransfers = [];
  const invalidDeposits = [];
  let firstError = null;

  for (const matched of matchedDeposits) {
    const depositId = matched.depositId.toString();
    const tokenAddr = String(matched.token).toLowerCase();
    const tokenSym =
      tokenAddr === ethers.ZeroAddress.toLowerCase()
        ? 'BNB'
        : tokenAddr === cfg.usdtContract.toLowerCase()
          ? 'USDT'
          : null;
    if (!tokenSym) {
      if (!firstError) firstError = { ok: false, code: 'UNRECOGNIZED_TOKEN', error: `Unsupported deposit token ${matched.token}` };
      continue;
    }

    const siriusCheck = validateSiriusAddress(matched.siriusAddress, cfg.siriusNetworkType);
    if (!siriusCheck.valid) {
      // Hunt #12 M-2 / Hunt #14 M-5: Never drop a typo'd on-chain BSC deposit silently — record a terminal
      // FAILED_PERMANENT operator-review row in SQLite and return invalidDeposit metadata for immediate alert!
      const rawBadAddr = String(matched.siriusAddress || '').trim().slice(0, 64);
      const badAmtWei = matched.amountWei !== undefined ? String(matched.amountWei) : '0';
      const badAmtAtomic = matched.siriusAtomic !== undefined ? String(matched.siriusAtomic) : '0';
      const badSender = String(matched.sender || receipt.from || '');
      const badTransferId = `DEP_INVALID_${cleanHash}_${depositId}`;
      try {
        clobDb.upsertBridgeTransfer(
          {
            transferId: badTransferId,
            direction: 'BSC_TO_SIRIUS',
            networkEnv: cfg.networkEnv,
            token: tokenSym,
            amountAtomic: badAmtAtomic,
            amountWei: badAmtWei,
            feeWei: '0',
            netPayoutWei: badAmtWei,
            sourceTxHash: cleanHash,
            sourceBlock: Number(receipt.blockNumber),
            confirmations,
            sourceAddress: badSender.toLowerCase(),
            destAddress: rawBadAddr || 'INVALID_SIRIUS_ADDRESS',
            status: 'FAILED_PERMANENT',
            errorMessage: `INVALID_SIRIUS_ADDRESS: ${siriusCheck.error || 'checksum failed'}`,
          },
          customDb
        );
      } catch (_) {}
      const invEntry = {
        transferId: badTransferId,
        depositId,
        token: tokenSym,
        amountWei: badAmtWei,
        amountAtomic: badAmtAtomic,
        siriusAddress: rawBadAddr,
        depositor: badSender,
        bscTxHash: cleanHash,
        blockNumber: Number(receipt.blockNumber),
        error: siriusCheck.error,
      };
      invalidDeposits.push(invEntry);
      if (!firstError) {
        firstError = {
          ok: false,
          code: 'INVALID_SIRIUS_ADDRESS',
          error: siriusCheck.error,
          invalidDeposit: invEntry,
          invalidDeposits,
        };
      }
      continue;
    }

    const amountWei = BigInt(matched.amountWei);
    const amountAtomic = BigInt(matched.siriusAtomic);
    if (amountAtomic * BSC_TO_SIRIUS_SCALE !== amountWei || amountAtomic <= 0n) {
      if (!firstError) firstError = { ok: false, code: 'QUANTIZATION_MISMATCH', error: 'Event amountWei / siriusAtomic invariant mismatch' };
      continue;
    }

    const transferId = buildDepositTransferId(cfg.bscChainId, cfg.vaultAddress, depositId);
    const existingRow = clobDb.getBridgeTransferById(transferId, customDb);
    const nextStatus = preserveOrAdvanceTransferStatus(existingRow, finalConfirmed ? 'CONFIRMING' : 'DETECTED');

    const saved = clobDb.upsertBridgeTransfer(
      {
        transferId,
        direction: 'BSC_TO_SIRIUS',
        networkEnv: cfg.networkEnv,
        token: tokenSym,
        amountAtomic: amountAtomic.toString(),
        amountWei: amountWei.toString(),
        feeWei: '0',
        netPayoutWei: amountWei.toString(),
        sourceTxHash: cleanHash,
        sourceBlock: Number(receipt.blockNumber),
        confirmations,
        sourceAddress: ethers.getAddress(matched.sender),
        destAddress: siriusCheck.address,
        status: nextStatus,
      },
      customDb
    );
    savedTransfers.push(saved);
  }

  if (savedTransfers.length === 0) {
    return firstError || { ok: false, code: 'NO_VALID_DEPOSIT_EVENT', error: 'No valid Deposited event found in receipt' };
  }

  return {
    ok: true,
    finalConfirmed,
    confirmations,
    requiredConfirmations: minRequiredBscConf,
    transfer: savedTransfers[0],
    transfers: savedTransfers,
    invalidDeposits,
  };
}

const inFlightWithdrawals = new Map(); // siriusTxHash -> Promise

function preserveOrAdvanceTransferStatus(existingRow, candidateStatus) {
  const cand = String(candidateStatus || 'DETECTED').trim().toUpperCase();
  if (!existingRow || !existingRow.status) return cand;
  const prev = String(existingRow.status).trim().toUpperCase();
  const ranks = clobDb.BRIDGE_TRANSFER_RANK || {};
  return (ranks[prev] || 0) > (ranks[cand] || 0) ? prev : cand;
}

/**
 * Verifies a confirmed Sirius L1 withdrawal transfer sent to siriusBridgeAddress,
 * validates the BSC:0x... memo, and generates the 2-of-3 EIP-712 Withdraw proof bundle.
 * Deduplicates concurrent calls per siriusTxHash to eliminate parallel signing races.
 */
async function processSiriusWithdrawalTx(
  siriusTxHash,
  opts = {}
) {
  const cleanHash = String(siriusTxHash || '').trim().toUpperCase();
  if (!/^[0-9A-F]{64}$/.test(cleanHash)) {
    return { ok: false, code: 'INVALID_SIRIUS_TX_HASH', error: 'Expected 64-hex Sirius transaction hash' };
  }
  if (inFlightWithdrawals.has(cleanHash)) {
    return await inFlightWithdrawals.get(cleanHash);
  }
  const job = _processSiriusWithdrawalTxInner(cleanHash, opts).finally(() => {
    inFlightWithdrawals.delete(cleanHash);
  });
  inFlightWithdrawals.set(cleanHash, job);
  return await job;
}

async function _processSiriusWithdrawalTxInner(
  cleanHash,
  {
    overrideSiriusTx = null,
    overrideChainHeight = null,
    overrideWallets = null,
    overrideConfig = null,
    overrideDeadlineSec = null,
    customDb = null,
  } = {}
) {
  const breaker = getBridgeCircuitBreakerStatus(overrideConfig?.networkEnv || null);
  if (breaker.tripped) {
    return { ok: false, code: 'CIRCUIT_BREAKER_TRIPPED', error: breaker.reason };
  }
  const cfg = overrideConfig || getActiveBridgeConfig();
  if (cfg.isMainnet && !cfg.ready) {
    return { ok: false, code: 'MAINNET_BRIDGE_DISABLED', error: 'BSC Mainnet bridge is not enabled yet.' };
  }

  // Never touch a terminal COMPLETED or FAILED_PERMANENT row; return cached proof if QUORUM_SIGNED is still fresh
  const existing = clobDb.getBridgeTransferBySourceTx(cleanHash, customDb);
  if (
    existing &&
    existing.direction === 'SIRIUS_TO_BSC' &&
    existing.network_env === cfg.networkEnv
  ) {
    let proof = null;
    if (existing.proof_json) {
      try { proof = JSON.parse(existing.proof_json); } catch (_) {}
    }
    if (existing.status === 'COMPLETED' || existing.status === 'FAILED_PERMANENT') {
      return { ok: true, idempotent: true, transfer: existing, proof };
    }
    if (existing.status === 'QUORUM_SIGNED' && proof) {
      const nowSec = Math.floor(Date.now() / 1000);
      const proofDeadline = Number(proof?.value?.deadline || 0);
      const expectedHash32 = `0x${cleanHash.toLowerCase()}`;
      const proofMatches =
        String(proof.value?.siriusTxHash || '').toLowerCase() === expectedHash32 &&
        (!cfg.vaultAddress || String(proof.vaultAddress || '').toLowerCase() === cfg.vaultAddress.toLowerCase());
      if (proofMatches && proofDeadline > nowSec + 60) {
        return { ok: true, idempotent: true, transfer: existing, proof };
      }
      // Otherwise (QUORUM_SIGNED with expired/expiring deadline), fall through to re-sign with a fresh deadline
      // while keeping status QUORUM_SIGNED (never regressing to BURNED).
    }
  }

  let txData = overrideSiriusTx;
  let currentHeight = overrideChainHeight;
  if (!txData) {
    txData = await l1Client.withNodeFailover(async (_, nodeUrl) => {
      return await l1Client.fetchJson(`${nodeUrl}/transactions/confirmed/${cleanHash}`, 6000);
    });
  }
  if (!currentHeight) {
    const hResp = await l1Client.withNodeFailover(async (_, nodeUrl) => {
      return await l1Client.fetchJson(`${nodeUrl}/chain/height`, 5000);
    });
    const lo = Number(hResp?.height?.[0] || 0);
    const hi = Number(hResp?.height?.[1] || 0);
    currentHeight = hi * 4294967296 + lo;
  }

  const tx = txData && txData.transaction;
  const meta = txData && txData.meta;
  if (!tx || !meta) {
    return { ok: false, code: 'TX_NOT_FOUND', error: 'Sirius transaction not found on-chain' };
  }
  // Hunt #10 L-3: Parity with bsc_evm_signer_daemon — reject embedded aggregate inner txs!
  if (meta.aggregateHash) {
    return { ok: false, code: 'AGGREGATE_INNER_TX_FORBIDDEN', error: 'Embedded aggregate inner transactions are not valid standalone bridge burns' };
  }
  const metaHash = String(meta.hash || '').trim().toUpperCase();
  if (metaHash && metaHash !== cleanHash) {
    return { ok: false, code: 'TX_HASH_MISMATCH', error: `Transaction hash mismatch: expected ${cleanHash}, got ${metaHash}` };
  }
  // Catapult TransferTransaction type = 16724 (0x4154)
  if (Number(tx.type) !== 16724) {
    return { ok: false, code: 'NOT_TRANSFER_TX', error: 'Expected confirmed Sirius TransferTransaction (16724)' };
  }

  const txHeight = Array.isArray(meta.height)
    ? Number(meta.height[1] || 0) * 4294967296 + Number(meta.height[0] || 0)
    : Number(meta.height || 0);
  const confirmations = txHeight > 0 && currentHeight >= txHeight ? currentHeight - txHeight + 1 : 0;

  // Decode recipient address (Catapult hex 50-char address or plain Base32)
  let recipientPlain = String(tx.recipient || '').trim().toUpperCase();
  if (/^[0-9A-F]{50}$/.test(recipientPlain)) {
    const { Address } = require('tsjs-xpx-chain-sdk');
    recipientPlain = Address.createFromEncoded(recipientPlain).plain();
  }
  if (recipientPlain !== cfg.siriusBridgeAddress) {
    return {
      ok: false,
      code: 'WRONG_BRIDGE_RECIPIENT',
      error: `Transfer recipient ${recipientPlain} does not match bridge address ${cfg.siriusBridgeAddress}`,
    };
  }

  // Decode plain message payload (Catapult message.type === 0 -> hex payload)
  const msgHex = String(tx.message?.payload || '');
  const memoText = /^[0-9a-fA-F]+$/.test(msgHex) && msgHex.length % 2 === 0
    ? Buffer.from(msgHex, 'hex').toString('utf8')
    : msgHex;
  const memoCheck = parseBscWithdrawMemo(memoText);
  if (!memoCheck.valid) {
    return { ok: false, code: 'INVALID_WITHDRAW_MEMO', error: memoCheck.error };
  }

  // Find bridged mosaic (wUSDT or wBNB) in tx.mosaics — strictly reject dual-mosaic mixing attacks!
  let usdtAtomic = 0n;
  let bnbAtomic = 0n;
  for (const m of tx.mosaics || []) {
    const idHex = Array.isArray(m.id)
      ? (((m.id[1] >>> 0).toString(16).padStart(8, '0')) + ((m.id[0] >>> 0).toString(16).padStart(8, '0'))).toUpperCase()
      : String(m.id || '').replace(/^0x/i, '').toUpperCase();
    const amtBi = Array.isArray(m.amount)
      ? (BigInt(m.amount[1] >>> 0) << 32n) | BigInt(m.amount[0] >>> 0)
      : BigInt(m.amount || 0);
    if (amtBi <= 0n) continue;
    if (idHex === cfg.tokens.USDT.siriusMosaicId) {
      usdtAtomic += amtBi;
    } else if (idHex === cfg.tokens.BNB.siriusMosaicId) {
      bnbAtomic += amtBi;
    }
  }
  if (usdtAtomic > 0n && bnbAtomic > 0n) {
    return {
      ok: false,
      code: 'MULTIPLE_BRIDGED_MOSAICS',
      error: 'Withdrawal transaction cannot mix multiple bridged mosaics (wUSDT and wBNB) in a single transfer',
    };
  }
  const matchedSym = usdtAtomic > 0n ? 'USDT' : (bnbAtomic > 0n ? 'BNB' : null);
  const amountAtomic = usdtAtomic > 0n ? usdtAtomic : bnbAtomic;
  if (!matchedSym || amountAtomic <= 0n) {
    return { ok: false, code: 'NO_BRIDGED_MOSAIC', error: 'Transaction does not contain wUSDT or wBNB mosaic' };
  }

  let senderPlain = '';
  try {
    const { Address } = require('tsjs-xpx-chain-sdk');
    if (tx.signer && /^[0-9A-F]{64}$/i.test(tx.signer)) {
      senderPlain = Address.createFromPublicKey(tx.signer, cfg.siriusNetworkType).plain();
    }
  } catch (_) {}
  if (senderPlain && senderPlain === cfg.siriusBridgeAddress) {
    return {
      ok: false,
      code: 'SELF_TRANSFER_REJECTED',
      error: 'Bridge self-transfers are not eligible for cross-chain withdrawal',
    };
  }

  const quote = quoteWithdrawal({ token: matchedSym, amount: amountAtomic, overrideConfig: cfg });
  if (!quote.ok) return quote;

  const transferId = `OUT:${cleanHash}`;
  const minRequiredSiriusConf =
    Number.isInteger(cfg.minSiriusConfirmations) &&
    cfg.minSiriusConfirmations >= (cfg.isMainnet ? MAINNET_MIN_SIRIUS_CONFIRMATIONS : 1) &&
    cfg.minSiriusConfirmations < Number.MAX_SAFE_INTEGER
      ? cfg.minSiriusConfirmations
      : Number.MAX_SAFE_INTEGER;
  if (!(confirmations >= minRequiredSiriusConf)) {
    const preConfirmStatus = preserveOrAdvanceTransferStatus(existing, 'CONFIRMING');
    const saved = clobDb.upsertBridgeTransfer(
      {
        transferId,
        direction: 'SIRIUS_TO_BSC',
        networkEnv: cfg.networkEnv,
        token: matchedSym,
        amountAtomic: quote.grossAtomic,
        amountWei: quote.grossWei,
        feeWei: quote.feeWei,
        netPayoutWei: quote.netWei,
        sourceTxHash: cleanHash,
        sourceBlock: txHeight,
        confirmations,
        sourceAddress: senderPlain,
        destAddress: memoCheck.address,
        status: preConfirmStatus,
      },
      customDb
    );
    return {
      ok: true,
      finalConfirmed: false,
      confirmations,
      requiredConfirmations: minRequiredSiriusConf,
      transfer: saved,
      proof: null,
    };
  }

  // Record confirmed burn arrival BEFORE generating EIP-712 signatures.
  // Never regress an existing QUORUM_SIGNED (or later) row back to BURNED — keep status and refresh confirmations.
  const preSignStatus = preserveOrAdvanceTransferStatus(existing, 'BURNED');
  clobDb.upsertBridgeTransfer(
    {
      transferId,
      direction: 'SIRIUS_TO_BSC',
      networkEnv: cfg.networkEnv,
      token: matchedSym,
      amountAtomic: quote.grossAtomic,
      amountWei: quote.grossWei,
      feeWei: quote.feeWei,
      netPayoutWei: quote.netWei,
      sourceTxHash: cleanHash,
      sourceBlock: txHeight,
      confirmations,
      sourceAddress: senderPlain,
      destAddress: memoCheck.address,
      siriusBurnTxHash: cleanHash,
      status: preSignStatus,
    },
    customDb
  );

  // Produce 2-of-3 EIP-712 proof (usable by relayer OR directly by user via MetaMask self-claim!)
  const quorum = await signWithdrawalQuorum(
    {
      siriusTxHash: cleanHash,
      token: matchedSym,
      recipient: memoCheck.address,
      amountWei: quote.grossWei,
      feeWei: quote.feeWei,
      deadline: overrideDeadlineSec || null,
    },
    { overrideWallets, overrideConfig: cfg }
  );
  if (!quorum.ok) return quorum;

  // Guard against concurrent settlement completing the row while quorum signing was in flight
  const latestBeforeSave = clobDb.getBridgeTransferById(transferId, customDb);
  if (latestBeforeSave && (latestBeforeSave.status === 'COMPLETED' || latestBeforeSave.status === 'FAILED_PERMANENT')) {
    let latestProof = null;
    if (latestBeforeSave.proof_json) {
      try { latestProof = JSON.parse(latestBeforeSave.proof_json); } catch (_) {}
    }
    return { ok: true, idempotent: true, transfer: latestBeforeSave, proof: latestProof };
  }

  const saved = clobDb.upsertBridgeTransfer(
    {
      transferId,
      direction: 'SIRIUS_TO_BSC',
      networkEnv: cfg.networkEnv,
      token: matchedSym,
      amountAtomic: quote.grossAtomic,
      amountWei: quote.grossWei,
      feeWei: quote.feeWei,
      netPayoutWei: quote.netWei,
      sourceTxHash: cleanHash,
      sourceBlock: txHeight,
      confirmations,
      sourceAddress: senderPlain,
      destAddress: memoCheck.address,
      siriusBurnTxHash: cleanHash,
      proofJson: quorum,
      status: 'QUORUM_SIGNED',
    },
    customDb
  );

  return {
    ok: true,
    finalConfirmed: true,
    confirmations,
    requiredConfirmations: cfg.minSiriusConfirmations,
    transfer: saved,
    proof: quorum,
  };
}

function getWithdrawalClaimProof(siriusTxHash, customDb = null) {
  const cleanHash = String(siriusTxHash || '').trim().toUpperCase();
  const row = clobDb.getBridgeTransferBySourceTx(cleanHash, customDb);
  if (!row || row.direction !== 'SIRIUS_TO_BSC') {
    return { ok: false, code: 'NOT_FOUND', error: 'Withdrawal transfer not found' };
  }
  let proof = null;
  if (row.proof_json) {
    try { proof = JSON.parse(row.proof_json); } catch (_) {}
  }
  return {
    ok: true,
    transfer: row,
    proof,
    canSelfClaim: Boolean(proof && proof.ok && row.status === 'QUORUM_SIGNED'),
  };
}

function getPublicBridgeInfo(overrideConfig = null) {
  const cfg = overrideConfig || getActiveBridgeConfig();
  const remoteEndpoints = getRemoteBscSignerEndpoints();
  let validatorAddresses = [];
  if (remoteEndpoints.length > 0) {
    const envAddrs = String(process.env.BSC_SIGNER_ADDRESSES || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => ethers.isAddress(s));
    if (envAddrs.length > 0) {
      validatorAddresses = envAddrs.map((addr, i) => ({ nodeName: `bsc-signer-${i + 1}`, address: ethers.getAddress(addr) }));
    } else if (cachedRemoteSignerList.length > 0) {
      validatorAddresses = cachedRemoteSignerList.map((v) => ({ nodeName: v.nodeName, address: v.address }));
    }
  } else {
    try {
      validatorAddresses = getEvmValidatorWallets(null, cfg).map((v) => ({
        nodeName: v.nodeName,
        address: v.address,
      }));
    } catch (_) {}
  }

  return {
    ok: true,
    networkEnv: cfg.networkEnv,
    isMainnet: cfg.isMainnet,
    ready: cfg.ready,
    contractsDeployed: cfg.contractsDeployed,
    paused: getBridgeCircuitBreakerStatus(cfg.networkEnv).tripped,
    pauseReason: getBridgeCircuitBreakerStatus(cfg.networkEnv).reason,
    bsc: {
      chainId: cfg.bscChainId,
      networkName: cfg.bscNetworkName,
      explorerBase: cfg.bscExplorerBase,
      vaultAddress: cfg.vaultAddress || null,
      factoryAddress: cfg.factoryAddress || null,
      minConfirmations: cfg.minBscConfirmations,
    },
    sirius: {
      networkType: cfg.siriusNetworkType,
      addressPrefix: cfg.siriusPrefix,
      explorerBase: cfg.siriusExplorerBase,
      bridgeAddress: cfg.siriusBridgeAddress || null,
      minConfirmations: cfg.minSiriusConfirmations,
      welcomeGasXpx: (() => {
        const raw = process.env.BRIDGE_WELCOME_XPX_DRIP;
        if (raw === undefined || raw === null || String(raw).trim() === '') return 5;
        const n = Number(String(raw).trim());
        return Number.isInteger(n) && n >= 0 ? Math.min(10, n) : 0;
      })(),
    },
    quorum: {
      mode: remoteEndpoints.length > 0 ? 'isolated_local_signers' : (cfg.bridgeMode || (cfg.threshold === 1 ? 'single_signer_capped' : 'quorum')),
      threshold: cfg.threshold,
      validators: validatorAddresses,
    },
    tokens: Object.values(cfg.tokens).map((t) => ({
      symbol: t.symbol,
      name: t.name,
      bscTokenAddress: t.bscTokenAddress,
      siriusMosaicId: t.siriusMosaicId,
      minDeposit: t.minDepositFloat,
      minWithdraw: t.minWithdrawFloat,
      maxSingleWithdraw: Number(t.maxSingleWithdrawAtomic) / 1e6,
      maxDailyWithdraw: Number(t.maxDailyWithdrawAtomic) / 1e6,
      maxTotalDeposit: Number(t.maxTotalDepositAtomic || 0n) / 1e6,
      siriusHotFloatLimit: Number(t.siriusHotFloatLimitAtomic || 0n) / 1e6,
      minWithdrawFee: Number(t.minFeeAtomic) / 1e6,
      withdrawFeeBps: t.feeBps,
      depositFeeBps: 0,
    })),
    vaultAbi: BRIDGE_ABI.vaultAbi,
    factoryAbi: BRIDGE_ABI.factoryAbi,
  };
}

/**
 * Refuses TestSafeMultisig as the Mainnet (chainId 56 / prefix 'X') admin contract.
 */
async function assertAdminNotTestMultisigOnMainnet(adminAddress, provider, isMainnet = true) {
  if (!isMainnet) return { ok: true };
  if (!ethers.isAddress(adminAddress)) {
    throw new Error('FAIL-CLOSED ON MAINNET: invalid admin multisig address');
  }
  const probe = new ethers.Contract(
    adminAddress,
    ['function isTestMultisig() view returns (bool)'],
    provider
  );
  let isTest = false;
  try {
    isTest = (await probe.isTestMultisig()) === true;
  } catch (_) {
    // Official Gnosis Safe does not implement isTestMultisig() — revert is expected
    isTest = false;
  }
  if (isTest) {
    throw new Error(
      `FAIL-CLOSED ON MAINNET: admin (${adminAddress}) is TestSafeMultisig, which is strictly forbidden on BSC Mainnet (56) / prefix X.`
    );
  }
  return { ok: true };
}

module.exports = {
  BSC_TO_SIRIUS_SCALE,
  WITHDRAW_EIP712_TYPES,
  BRIDGE_ABI,
  getActiveBridgeConfig,
  assertMainnetIsolatedSignersBoot,
  assertMainnetSingleHostCappedBoot,
  assertAdminNotTestMultisigOnMainnet,
  validateSiriusAddress,
  validateEvmAddress,
  parseBscWithdrawMemo,
  formatBscWithdrawMemo,
  computePersonalDepositAddress,
  formatVaultShortTag,
  buildDepositTransferId,
  parseDecimalToSiriusAtomic,
  quoteWithdrawal,
  buildSiriusWithdrawInstruction,
  getEvmValidatorWallets,
  signWithdrawalQuorum,
  verifyAndIndexBscVaultDeposit,
  processSiriusWithdrawalTx,
  getWithdrawalClaimProof,
  getPublicBridgeInfo,
  setBridgeCircuitBreaker,
  loadBridgeCircuitBreakerState,
  getBridgeCircuitBreakerStatus,
  readSecretEnv,
  isAllowedMainnetBscRpcUrl,
  parseStrictCanonicalPositiveInt,
  getRemoteBscSignerEndpoints,
  refreshRemoteSignerMetadata,
};
