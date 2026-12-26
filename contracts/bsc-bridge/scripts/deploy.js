const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

// rc-9 (Hunt #18 I-1): Match runtime clob-api strict canonical decimal cap parser (no ".25", "1e0", commas, or >6 decimals)
function parseStrictCanonicalPositiveEther(rawVal, envName, defaultStr = null) {
  const raw = rawVal !== undefined && rawVal !== null && String(rawVal) !== "" ? String(rawVal) : defaultStr;
  if (raw === null) return 0n;
  const trimmed = String(raw).trim();
  if (!/^(0|[1-9]\d*)(\.\d{1,6})?$/.test(trimmed)) {
    throw new Error(
      `FAIL-CLOSED: ${envName}="${raw}" is not a canonical positive decimal (up to 6 decimals, e.g. "0.25", no leading dot/exponent/comma)`
    );
  }
  const wei = ethers.parseEther(trimmed);
  if (wei <= 0n) {
    throw new Error(`FAIL-CLOSED: ${envName}="${raw}" must be > 0`);
  }
  return wei;
}

const NETWORK_DEFAULTS = {
  bscTestnet: {
    chainId: 97,
    siriusPrefix: "V",
    usdtAddress: process.env.BSC_TESTNET_USDT_CONTRACT || "0x337610d27c682E347C9cD60BD4b3b107C9d34dDd",
    bnb: {
      minDepositWei: ethers.parseEther("0.01"),
      maxSingleWithdrawWei: ethers.parseEther("10"),
      maxDailyWithdrawWei: ethers.parseEther("50"),
      maxTotalDepositWei: parseStrictCanonicalPositiveEther(process.env.BSC_TESTNET_BNB_MAX_TOTAL_DEPOSIT, "BSC_TESTNET_BNB_MAX_TOTAL_DEPOSIT", "500"),
      minFeeWei: ethers.parseEther("0.002"),
      feeBps: 15, // 0.15%
    },
    usdt: {
      minDepositWei: ethers.parseEther("10"),
      maxSingleWithdrawWei: ethers.parseEther("1000"),
      maxDailyWithdrawWei: ethers.parseEther("5000"),
      maxTotalDepositWei: parseStrictCanonicalPositiveEther(process.env.BSC_TESTNET_USDT_MAX_TOTAL_DEPOSIT, "BSC_TESTNET_USDT_MAX_TOTAL_DEPOSIT", "100000"),
      minFeeWei: ethers.parseEther("1"),
      feeBps: 15, // 0.15%
    },
  },
  bscMainnet: {
    chainId: 56,
    siriusPrefix: "X",
    usdtAddress: process.env.BSC_MAINNET_USDT_CONTRACT || "0x55d398326f99059fF775485246999027B3197955",
    // Conservative initial mainnet caps — raise gradually via TimelockController governance
    // only after sustained production monitoring and Proof-of-Reserves stability.
    bnb: {
      minDepositWei: ethers.parseEther("0.01"),
      maxSingleWithdrawWei: parseStrictCanonicalPositiveEther(process.env.BSC_MAINNET_BNB_MAX_SINGLE, "BSC_MAINNET_BNB_MAX_SINGLE", "0.25"),
      maxDailyWithdrawWei: parseStrictCanonicalPositiveEther(process.env.BSC_MAINNET_BNB_MAX_DAILY, "BSC_MAINNET_BNB_MAX_DAILY", "1"),
      maxTotalDepositWei: parseStrictCanonicalPositiveEther(process.env.BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT, "BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT", null),
      minFeeWei: ethers.parseEther("0.002"),
      feeBps: 15,
    },
    usdt: {
      minDepositWei: ethers.parseEther("10"),
      maxSingleWithdrawWei: parseStrictCanonicalPositiveEther(process.env.BSC_MAINNET_USDT_MAX_SINGLE, "BSC_MAINNET_USDT_MAX_SINGLE", "100"),
      maxDailyWithdrawWei: parseStrictCanonicalPositiveEther(process.env.BSC_MAINNET_USDT_MAX_DAILY, "BSC_MAINNET_USDT_MAX_DAILY", "500"),
      maxTotalDepositWei: parseStrictCanonicalPositiveEther(process.env.BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT, "BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT", null),
      minFeeWei: ethers.parseEther("1"),
      feeBps: 15,
    },
  },
};

async function main() {
  const [deployer] = await ethers.getSigners();
  const netName = network.name;
  const chainIdNumber = Number((await ethers.provider.getNetwork()).chainId);

  if (chainIdNumber !== 97 && chainIdNumber !== 56) {
    throw new Error(`FAIL-CLOSED: unsupported BSC chainId ${chainIdNumber}. Expected 97 (Testnet) or 56 (Mainnet).`);
  }

  const isMainnet = chainIdNumber === 56;
  const expectedNetName = isMainnet ? "bscMainnet" : "bscTestnet";
  if ((netName === "bscMainnet" && !isMainnet) || (netName === "bscTestnet" && isMainnet)) {
    throw new Error(`FAIL-CLOSED: Hardhat network "${netName}" conflicts with RPC chainId ${chainIdNumber} (expected "${expectedNetName}").`);
  }
  const preset = isMainnet ? NETWORK_DEFAULTS.bscMainnet : NETWORK_DEFAULTS.bscTestnet;

  const admin = String(process.env.BSC_BRIDGE_ADMIN_ADDRESS || (isMainnet ? "" : deployer.address)).trim();
  const guardian = String(process.env.BSC_BRIDGE_GUARDIAN_ADDRESS || (isMainnet ? "" : deployer.address)).trim();
  const singleSigner = String(process.env.BSC_BRIDGE_SIGNER_ADDRESS || "").trim();
  const rawValidators = String(process.env.BSC_BRIDGE_VALIDATORS || singleSigner || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // Mainnet launch config: strict majority Math.floor(N/2)+1 (3->2, 4->3, 5->3, 7->4)
  // so 3 validators default to 2-of-3 and 4 validators never silently default to 2-of-4 (Hunt #16 I-2).
  const defaultThreshold = isMainnet
    ? Math.max(2, Math.floor(rawValidators.length / 2) + 1)
    : (rawValidators.length <= 1 ? 1 : Math.min(2, rawValidators.length));
  const threshold = Number(process.env.BSC_BRIDGE_THRESHOLD || defaultThreshold);

  const defaultTimelockDelay = isMainnet ? 172800 : 300; // 48h mainnet, 5m testnet
  const timelockDelayRaw = process.env.BSC_BRIDGE_TIMELOCK_DELAY;
  const timelockDelay = timelockDelayRaw !== undefined && timelockDelayRaw !== ""
    ? Number(timelockDelayRaw)
    : defaultTimelockDelay;

  if (!Number.isInteger(timelockDelay) || timelockDelay < 0) {
    throw new Error(`FAIL-CLOSED: invalid BSC_BRIDGE_TIMELOCK_DELAY "${timelockDelayRaw}"`);
  }
  if (isMainnet && timelockDelay < 86400) {
    throw new Error(`FAIL-CLOSED ON MAINNET: timelock minDelay (${timelockDelay}s) must be >= 86400s (24h; recommended 172800s / 48h)`);
  }

  if (!ethers.isAddress(admin) || !ethers.isAddress(guardian)) {
    throw new Error("FAIL-CLOSED: admin (multisig / Safe) and guardian must be valid EVM addresses");
  }
  for (const v of rawValidators) {
    if (!ethers.isAddress(v)) {
      throw new Error(`FAIL-CLOSED: invalid signer/validator address "${v}"`);
    }
  }
  if (!ethers.isAddress(preset.usdtAddress)) {
    throw new Error(`FAIL-CLOSED: invalid USDT contract address "${preset.usdtAddress}"`);
  }

  // rc-7 L-1: Pre-validate all token cap & 1e12 quantization invariants BEFORE spending gas on any contract deploy!
  const SCALE_1E12 = 1_000_000_000_000n;
  for (const [sym, tok] of [["BNB", preset.bnb], ["USDT", preset.usdt]]) {
    for (const [fname, val] of [
      ["minDepositWei", tok.minDepositWei],
      ["maxSingleWithdrawWei", tok.maxSingleWithdrawWei],
      ["maxDailyWithdrawWei", tok.maxDailyWithdrawWei],
      ["maxTotalDepositWei", tok.maxTotalDepositWei],
      ["minFeeWei", tok.minFeeWei],
    ]) {
      if (val < 0n || val % SCALE_1E12 !== 0n) {
        throw new Error(`FAIL-CLOSED: ${sym}.${fname} (${val.toString()}) must be a non-negative multiple of 1e12 wei`);
      }
    }
    if (tok.maxSingleWithdrawWei <= 0n || tok.maxSingleWithdrawWei > tok.maxDailyWithdrawWei) {
      throw new Error(`FAIL-CLOSED: ${sym} maxSingleWithdrawWei (${tok.maxSingleWithdrawWei}) must be > 0 and <= maxDailyWithdrawWei (${tok.maxDailyWithdrawWei})`);
    }
    if (tok.maxTotalDepositWei > 0n && tok.maxDailyWithdrawWei > tok.maxTotalDepositWei) {
      throw new Error(`FAIL-CLOSED: ${sym} maxDailyWithdrawWei (${tok.maxDailyWithdrawWei}) cannot exceed maxTotalDepositWei (${tok.maxTotalDepositWei})`);
    }
  }

  if (isMainnet) {
    const forbiddenKeyVars = ["BSC_BRIDGE_ADMIN_PK", "BSC_BRIDGE_UNPAUSER_PK", "BSC_BRIDGE_GUARDIAN_PK"];
    const presentForbidden = forbiddenKeyVars.filter((k) => Boolean(String(process.env[k] || "").trim()));
    if (presentForbidden.length > 0) {
      throw new Error(
        `FAIL-CLOSED ON MAINNET: Forbidden offline key env var(s) present: ${presentForbidden.join(", ")}. Admin, unpauser, and guardian private keys must NEVER be loaded from env.`
      );
    }
    if (preset.bnb.maxTotalDepositWei <= 0n || preset.usdt.maxTotalDepositWei <= 0n) {
      throw new Error(
        "FAIL-CLOSED ON MAINNET: set explicit positive BSC_MAINNET_BNB_MAX_TOTAL_DEPOSIT and BSC_MAINNET_USDT_MAX_TOTAL_DEPOSIT"
      );
    }
    if (rawValidators.length < 3 || !Number.isInteger(threshold) || threshold < 2 || threshold > rawValidators.length) {
      throw new Error("FAIL-CLOSED ON MAINNET: require >= 3 distinct validators (recommended 3-of-5 launch config) and BSC_BRIDGE_THRESHOLD >= 2");
    }
    if (rawValidators.length < 5 || threshold < 3) {
      console.warn(`   ⚠️  Mainnet launch config recommends 3-of-5 validators (currently ${threshold}-of-${rawValidators.length}).`);
    }
    if (admin.toLowerCase() === deployer.address.toLowerCase()) {
      throw new Error("FAIL-CLOSED ON MAINNET: admin must be a multisig contract (e.g. Safe), not the hot deployer EOA");
    }
    const adminCode = await ethers.provider.getCode(admin);
    if (!adminCode || adminCode === "0x") {
      throw new Error("FAIL-CLOSED ON MAINNET: admin address must be a multisig smart contract, not an EOA");
    }
    if (adminCode.toLowerCase().startsWith("0xef0100")) {
      throw new Error("FAIL-CLOSED ON MAINNET: admin address is an EIP-7702 delegated EOA (0xef0100), not a real multisig contract");
    }
    // Explicitly refuse TestSafeMultisig on BSC Mainnet (chainId 56)
    try {
      const testProbe = new ethers.Contract(admin, ["function isTestMultisig() view returns (bool)"], ethers.provider);
      const isTest = await testProbe.isTestMultisig();
      if (isTest === true) {
        throw new Error(`FAIL-CLOSED ON MAINNET: admin (${admin}) is a TestSafeMultisig contract, which is strictly forbidden on BSC Mainnet (56). Use an official Gnosis Safe.`);
      }
    } catch (probeErr) {
      if (String(probeErr.message || "").includes("TestSafeMultisig")) throw probeErr;
      // Official Gnosis Safe does NOT implement isTestMultisig() -> revert is expected and safe
    }
    // Verify Safe-compatible multisig interface (getOwners() & getThreshold())
    try {
      const safeContract = new ethers.Contract(
        admin,
        [
          "function getOwners() view returns (address[])",
          "function getThreshold() view returns (uint256)",
        ],
        ethers.provider
      );
      const owners = await safeContract.getOwners();
      const safeThreshold = Number(await safeContract.getThreshold());
      if (!Array.isArray(owners) || owners.length < 2 || !Number.isInteger(safeThreshold) || safeThreshold < 2 || safeThreshold > owners.length) {
        throw new Error(`Invalid Safe multisig configuration: threshold=${safeThreshold}, owners=${owners?.length}`);
      }
    } catch (safeErr) {
      throw new Error(`FAIL-CLOSED ON MAINNET: admin (${admin}) did not respond as a valid Safe multisig (getOwners/getThreshold): ${safeErr.message}`);
    }
    // Enforce strict separation: deployer, admin (multisig), guardian, and all validators must be distinct
    const distinctMap = new Map();
    const checkDistinct = (label, addr) => {
      const lower = addr.toLowerCase();
      if (distinctMap.has(lower)) {
        throw new Error(`FAIL-CLOSED ON MAINNET: ${label} (${addr}) collides with ${distinctMap.get(lower)} — admin, guardian, deployer, and all validators must be distinct`);
      }
      distinctMap.set(lower, label);
    };
    checkDistinct("deployer", deployer.address);
    checkDistinct("admin", admin);
    checkDistinct("guardian", guardian);
    rawValidators.forEach((v, idx) => checkDistinct(`validator[${idx}]`, v));
  }

  const validators = rawValidators.length > 0 ? rawValidators : [deployer.address];
  const activeThreshold = rawValidators.length > 0 ? threshold : 1;
  const prefixByte = ethers.toUtf8Bytes(preset.siriusPrefix);

  console.log(`\n🚀 Deploying BridgeTimelock + SiriusBridgeVault + DepositForwarderFactory on ${netName} (chainId=${preset.chainId})...`);
  console.log(`   Deployer:       ${deployer.address}`);
  console.log(`   Admin/Multisig: ${admin} (Timelock proposer/executor + UNPAUSER_ROLE)`);
  console.log(`   Guardian:       ${guardian} (GUARDIAN_ROLE pause-only)`);
  console.log(`   Timelock Delay: ${timelockDelay}s`);
  console.log(`   Prefix:         ${preset.siriusPrefix}`);
  console.log(`   Validators:     ${validators.join(", ")} (threshold ${activeThreshold}/${validators.length})`);

  // 1. Deploy OpenZeppelin TimelockController with admin = address(0) (self-administered)
  const Timelock = await ethers.getContractFactory("BridgeTimelock");
  const timelock = await Timelock.deploy(timelockDelay, [admin], [admin], ethers.ZeroAddress);
  await timelock.waitForDeployment();
  const timelockAddr = await timelock.getAddress();

  // 2. Deploy SiriusBridgeVault with deployer temporarily holding DEFAULT_ADMIN_ROLE
  //    solely to run initial configureToken() calls before handing off to BridgeTimelock.
  const Vault = await ethers.getContractFactory("SiriusBridgeVault");
  const vault = await Vault.deploy(deployer.address, guardian, admin, prefixByte, validators, activeThreshold);
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  const vaultDeployTx = vault.deploymentTransaction();
  const vaultDeployReceipt = vaultDeployTx ? await vaultDeployTx.wait() : null;
  if (
    !vaultDeployReceipt ||
    !Number.isSafeInteger(Number(vaultDeployReceipt.blockNumber)) ||
    Number(vaultDeployReceipt.blockNumber) <= 0
  ) {
    throw new Error(
      `FATAL: Could not verify SiriusBridgeVault deployment receipt blockNumber (got ${vaultDeployReceipt?.blockNumber}). ` +
        `Refusing to publish an unverified deployment manifest anchor.`
    );
  }
  const deployedAtBlock = Number(vaultDeployReceipt.blockNumber);

  const Factory = await ethers.getContractFactory("DepositForwarderFactory");
  const factory = await Factory.deploy(vaultAddr);
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();

  // 3. Configure native BNB (address(0)) & BEP-20 USDT
  const tx1 = await vault.configureToken(
    ethers.ZeroAddress,
    true,
    preset.bnb.minDepositWei,
    preset.bnb.maxSingleWithdrawWei,
    preset.bnb.maxDailyWithdrawWei,
    preset.bnb.maxTotalDepositWei,
    preset.bnb.minFeeWei,
    preset.bnb.feeBps
  );
  await tx1.wait();

  const tx2 = await vault.configureToken(
    preset.usdtAddress,
    true,
    preset.usdt.minDepositWei,
    preset.usdt.maxSingleWithdrawWei,
    preset.usdt.maxDailyWithdrawWei,
    preset.usdt.maxTotalDepositWei,
    preset.usdt.minFeeWei,
    preset.usdt.feeBps
  );
  await tx2.wait();

  // 4. Hand off DEFAULT_ADMIN_ROLE to BridgeTimelock and renounce from deployer EOA
  const ADMIN_ROLE = await vault.DEFAULT_ADMIN_ROLE();
  const GUARDIAN_ROLE = await vault.GUARDIAN_ROLE();
  const UNPAUSER_ROLE = await vault.UNPAUSER_ROLE();
  const RISK_REDUCER_ROLE = await vault.RISK_REDUCER_ROLE();
  const TL_ADMIN_ROLE = await timelock.DEFAULT_ADMIN_ROLE();

  await (await vault.grantRole(ADMIN_ROLE, timelockAddr)).wait();
  await (await vault.renounceRole(ADMIN_ROLE, deployer.address)).wait();

  // 5. Post-deploy invariant assertions (fail-closed)
  const timelockHasVaultAdmin = await vault.hasRole(ADMIN_ROLE, timelockAddr);
  const deployerHasVaultAdmin = await vault.hasRole(ADMIN_ROLE, deployer.address);
  const deployerHasTimelockAdmin = await timelock.hasRole(TL_ADMIN_ROLE, deployer.address);
  const timelockSelfAdmin = await timelock.hasRole(TL_ADMIN_ROLE, timelockAddr);
  const guardianHasPause = await vault.hasRole(GUARDIAN_ROLE, guardian);
  const adminHasUnpause = await vault.hasRole(UNPAUSER_ROLE, admin);
  const adminHasRiskReducer = await vault.hasRole(RISK_REDUCER_ROLE, admin);
  const guardianHasRiskReducer = guardian.toLowerCase() !== admin.toLowerCase()
    ? await vault.hasRole(RISK_REDUCER_ROLE, guardian)
    : false;

  if (
    !timelockHasVaultAdmin ||
    deployerHasVaultAdmin ||
    deployerHasTimelockAdmin ||
    !timelockSelfAdmin ||
    !guardianHasPause ||
    !adminHasUnpause ||
    !adminHasRiskReducer ||
    guardianHasRiskReducer
  ) {
    throw new Error(
      `FAIL-CLOSED: Post-deploy role invariants failed ` +
      `(timelockHasVaultAdmin=${timelockHasVaultAdmin}, deployerHasVaultAdmin=${deployerHasVaultAdmin}, ` +
      `deployerHasTimelockAdmin=${deployerHasTimelockAdmin}, timelockSelfAdmin=${timelockSelfAdmin}, ` +
      `guardianHasPause=${guardianHasPause}, adminHasUnpause=${adminHasUnpause}, ` +
      `adminHasRiskReducer=${adminHasRiskReducer}, guardianHasRiskReducer=${guardianHasRiskReducer})`
    );
  }
  if (isMainnet) {
    const forbiddenKeyVars = ["BSC_BRIDGE_ADMIN_PK", "BSC_BRIDGE_UNPAUSER_PK", "BSC_BRIDGE_GUARDIAN_PK"];
    const presentForbidden = forbiddenKeyVars.filter((k) => Boolean(String(process.env[k] || "").trim()));
    if (presentForbidden.length > 0) {
      throw new Error(
        `FAIL-CLOSED ON MAINNET: Forbidden offline key env var(s) present: ${presentForbidden.join(", ")}. Admin, unpauser, and guardian private keys must NEVER be loaded from env.`
      );
    }
    const deployerHasGuardian = await vault.hasRole(GUARDIAN_ROLE, deployer.address);
    const deployerHasUnpauser = await vault.hasRole(UNPAUSER_ROLE, deployer.address);
    const deployerHasRiskReducer = await vault.hasRole(RISK_REDUCER_ROLE, deployer.address);
    if (deployerHasGuardian || deployerHasUnpauser || deployerHasRiskReducer) {
      throw new Error(
        `FAIL-CLOSED ON MAINNET: Deployer EOA still holds a role (guardian=${deployerHasGuardian}, unpauser=${deployerHasUnpauser}, riskReducer=${deployerHasRiskReducer})`
      );
    }
  }
  console.log(`   🔐 DEFAULT_ADMIN_ROLE handed off to BridgeTimelock (${timelockAddr}) and renounced from deployer (verified on-chain)!`);

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = {
    abiVersion: 4,
    network: netName,
    chainId: preset.chainId,
    siriusAddressPrefix: preset.siriusPrefix,
    timelockAddress: timelockAddr,
    timelockMinDelay: timelockDelay,
    vaultAddress: vaultAddr,
    factoryAddress: factoryAddr,
    usdtAddress: preset.usdtAddress,
    admin,
    unpauser: admin,
    riskReducer: admin,
    guardian,
    validators,
    threshold: activeThreshold,
    deployedAtBlock,
    deployedAt: new Date().toISOString(),
  };
  const outPath = path.join(outDir, `${netName}.json`);
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log(`\n✅ Deployed!\n   Timelock: ${timelockAddr} (delay=${timelockDelay}s)\n   Vault:    ${vaultAddr} (block=${deployedAtBlock})\n   Factory:  ${factoryAddr}\n   Saved:    ${outPath}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
