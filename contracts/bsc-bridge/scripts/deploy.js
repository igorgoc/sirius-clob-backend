const fs = require("fs");
const path = require("path");
const { ethers, network } = require("hardhat");

const NETWORK_DEFAULTS = {
  bscTestnet: {
    chainId: 97,
    siriusPrefix: "V",
    usdtAddress: process.env.BSC_TESTNET_USDT_CONTRACT || "0x337610d27c682E347C9cD60BD4b3b107C9d34dDd",
    bnb: {
      minDepositWei: ethers.parseEther("0.01"),
      maxSingleWithdrawWei: ethers.parseEther("10"),
      maxDailyWithdrawWei: ethers.parseEther("50"),
      minFeeWei: ethers.parseEther("0.002"),
      feeBps: 15, // 0.15%
    },
    usdt: {
      minDepositWei: ethers.parseEther("10"),
      maxSingleWithdrawWei: ethers.parseEther("1000"),
      maxDailyWithdrawWei: ethers.parseEther("5000"),
      minFeeWei: ethers.parseEther("1"),
      feeBps: 15, // 0.15%
    },
  },
  bscMainnet: {
    chainId: 56,
    siriusPrefix: "X",
    usdtAddress: process.env.BSC_MAINNET_USDT_CONTRACT || "0x55d398326f99059fF775485246999027B3197955",
    bnb: {
      minDepositWei: ethers.parseEther("0.01"),
      maxSingleWithdrawWei: ethers.parseEther(process.env.BSC_MAINNET_BNB_MAX_SINGLE || "0.5"),  // Safe 1-server capped auto limit
      maxDailyWithdrawWei: ethers.parseEther(process.env.BSC_MAINNET_BNB_MAX_DAILY || "2"),      // Safe 1-server capped daily limit
      minFeeWei: ethers.parseEther("0.002"),
      feeBps: 15,
    },
    usdt: {
      minDepositWei: ethers.parseEther("10"),
      maxSingleWithdrawWei: ethers.parseEther(process.env.BSC_MAINNET_USDT_MAX_SINGLE || "250"), // Safe 1-server capped auto limit
      maxDailyWithdrawWei: ethers.parseEther(process.env.BSC_MAINNET_USDT_MAX_DAILY || "1000"),  // Safe 1-server capped daily limit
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
  const guardian = String(process.env.BSC_BRIDGE_GUARDIAN_ADDRESS || (isMainnet ? admin : deployer.address)).trim();
  const singleSigner = String(process.env.BSC_BRIDGE_SIGNER_ADDRESS || "").trim();
  const rawValidators = String(process.env.BSC_BRIDGE_VALIDATORS || singleSigner || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const defaultThreshold = rawValidators.length <= 1 ? 1 : Math.min(2, rawValidators.length);
  const threshold = Number(process.env.BSC_BRIDGE_THRESHOLD || defaultThreshold);

  if (!ethers.isAddress(admin) || !ethers.isAddress(guardian)) {
    throw new Error("FAIL-CLOSED: admin (cold hardware wallet / Safe) and guardian must be valid EVM addresses");
  }
  for (const v of rawValidators) {
    if (!ethers.isAddress(v)) {
      throw new Error(`FAIL-CLOSED: invalid signer/validator address "${v}"`);
    }
  }
  if (!ethers.isAddress(preset.usdtAddress)) {
    throw new Error(`FAIL-CLOSED: invalid USDT contract address "${preset.usdtAddress}"`);
  }

  if (isMainnet) {
    if (rawValidators.length < 1 || !Number.isInteger(threshold) || threshold < 1 || threshold > rawValidators.length) {
      throw new Error("FAIL-CLOSED ON MAINNET: set BSC_BRIDGE_SIGNER_ADDRESS (1-of-1 capped mode) or BSC_BRIDGE_VALIDATORS with valid BSC_BRIDGE_THRESHOLD");
    }
    if (admin.toLowerCase() === deployer.address.toLowerCase()) {
      throw new Error("FAIL-CLOSED ON MAINNET: admin must be your cold hardware wallet / Safe, not the hot deployer EOA");
    }
    if (rawValidators.some((v) => v.toLowerCase() === admin.toLowerCase())) {
      throw new Error("FAIL-CLOSED ON MAINNET: hot bridge signer cannot be the same address as cold admin wallet");
    }
  }

  const validators = rawValidators.length > 0 ? rawValidators : [deployer.address];
  const activeThreshold = rawValidators.length > 0 ? threshold : 1;
  const prefixByte = ethers.toUtf8Bytes(preset.siriusPrefix);

  console.log(`\n🚀 Deploying SiriusBridgeVault + DepositForwarderFactory on ${netName} (chainId=${preset.chainId})...`);
  console.log(`   Deployer:   ${deployer.address}`);
  console.log(`   Admin:      ${admin}`);
  console.log(`   Guardian:   ${guardian}`);
  console.log(`   Prefix:     ${preset.siriusPrefix}`);
  console.log(`   Validators: ${validators.join(", ")} (threshold ${activeThreshold}/${validators.length})`);

  const Vault = await ethers.getContractFactory("SiriusBridgeVault");
  // Deploy with deployer temporarily as admin ONLY if we need to call configureToken before handing off
  const deployAdmin = isMainnet ? deployer.address : admin;
  const vault = await Vault.deploy(deployAdmin, guardian, prefixByte, validators, activeThreshold);
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();

  const Factory = await ethers.getContractFactory("DepositForwarderFactory");
  const factory = await Factory.deploy(vaultAddr);
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();

  // Configure native BNB (address(0)) & BEP-20 USDT
  const tx1 = await vault.configureToken(
    ethers.ZeroAddress,
    true,
    preset.bnb.minDepositWei,
    preset.bnb.maxSingleWithdrawWei,
    preset.bnb.maxDailyWithdrawWei,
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
    preset.usdt.minFeeWei,
    preset.usdt.feeBps
  );
  await tx2.wait();

  // On Mainnet, hand off DEFAULT_ADMIN_ROLE to Gnosis Safe / Cold Admin and renounce hot deployer admin
  // Guard: skip renounce if admin === deployer so a single-wallet setup never bricks admin control!
  if (isMainnet && admin.toLowerCase() !== deployer.address.toLowerCase()) {
    const ADMIN_ROLE = await vault.DEFAULT_ADMIN_ROLE();
    const GUARDIAN_ROLE = await vault.GUARDIAN_ROLE();
    await (await vault.grantRole(ADMIN_ROLE, admin)).wait();
    if (!(await vault.hasRole(GUARDIAN_ROLE, admin))) {
      await (await vault.grantRole(GUARDIAN_ROLE, admin)).wait();
    }
    if (await vault.hasRole(GUARDIAN_ROLE, deployer.address)) {
      await (await vault.renounceRole(GUARDIAN_ROLE, deployer.address)).wait();
    }
    if (await vault.hasRole(ADMIN_ROLE, deployer.address)) {
      await (await vault.renounceRole(ADMIN_ROLE, deployer.address)).wait();
    }
    const adminHas = await vault.hasRole(ADMIN_ROLE, admin);
    const deployerStillHas = await vault.hasRole(ADMIN_ROLE, deployer.address);
    if (!adminHas || deployerStillHas) {
      throw new Error(
        `FAIL-CLOSED: Mainnet admin handoff incomplete (adminHas=${adminHas}, deployerStillHas=${deployerStillHas})`
      );
    }
    console.log(`   🔐 Admin handed off to ${admin} and renounced from deployer (verified on-chain)!`);
  } else if (isMainnet) {
    console.warn(`   ⚠️  Mainnet admin === deployer (${admin}) — skipping admin handoff (1-wallet mode); transfer DEFAULT_ADMIN_ROLE to a cold wallet / Safe before scaling caps!`);
  }

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  const manifest = {
    network: netName,
    chainId: preset.chainId,
    siriusAddressPrefix: preset.siriusPrefix,
    vaultAddress: vaultAddr,
    factoryAddress: factoryAddr,
    usdtAddress: preset.usdtAddress,
    admin,
    guardian,
    validators,
    threshold: activeThreshold,
    deployedAt: new Date().toISOString(),
  };
  const outPath = path.join(outDir, `${netName}.json`);
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log(`\n✅ Deployed!\n   Vault:   ${vaultAddr}\n   Factory: ${factoryAddr}\n   Saved:   ${outPath}\n`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
