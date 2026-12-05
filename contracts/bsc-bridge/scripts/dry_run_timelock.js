/**
 * Testnet / Local Hardhat Timelock Governance Dry-Run Script
 *
 * Rehearses the full post-P0-3 lifecycle without touching Mainnet:
 *   1. Deploy BridgeTimelock (admin = address(0)) + SiriusBridgeVault + DepositForwarderFactory
 *   2. Configure BNB & USDT, hand off DEFAULT_ADMIN_ROLE to BridgeTimelock, renounce from deployer
 *   3. Assert deployer holds ZERO roles on Vault & Timelock
 *   4. Schedule setValidatorSet(...) through BridgeTimelock
 *   5. Confirm early execute(...) BEFORE delay REVERTS
 *   6. Wait for delay (evm_increaseTime on Hardhat local; real sleep on live testnet)
 *   7. Execute setValidatorSet(...) and assert validator set updated on-chain
 *
 * Usage:
 *   Local Hardhat rehearsal (instant, zero gas):
 *     npx hardhat run scripts/dry_run_timelock.js
 *
 *   Live BSC Testnet rehearsal (uses BSC_BRIDGE_TIMELOCK_DELAY or 300s default):
 *     BSC_BRIDGE_TIMELOCK_DELAY=300 npx hardhat run scripts/dry_run_timelock.js --network bscTestnet
 */
const { ethers, network } = require("hardhat");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  if (chainId === 56 || network.name === "bscMainnet") {
    throw new Error("FAIL-CLOSED: dry_run_timelock.js is strictly for Hardhat local or BSC Testnet, NEVER Mainnet!");
  }

  const signers = await ethers.getSigners();
  const deployer = signers[0];
  const multisig = signers[1] || deployer;
  const guardian = signers[2] || deployer;
  const v1 = signers[3] || ethers.Wallet.createRandom();
  const v2 = signers[4] || ethers.Wallet.createRandom();
  const v3 = signers[5] || ethers.Wallet.createRandom();
  const v4 = signers[6] || ethers.Wallet.createRandom();

  const isLocal = network.name === "hardhat" || network.name === "localhost" || chainId === 31337;
  const delaySec = Number(process.env.BSC_BRIDGE_TIMELOCK_DELAY || (isLocal ? 300 : 300));
  if (!Number.isInteger(delaySec) || delaySec < 1) {
    throw new Error(`Invalid BSC_BRIDGE_TIMELOCK_DELAY: ${delaySec}`);
  }

  console.log(`\n🧪 Starting Timelock Governance Dry-Run on ${network.name} (chainId=${chainId}, delay=${delaySec}s)...`);
  console.log(`   Deployer: ${deployer.address}`);
  console.log(`   Multisig: ${multisig.address}`);
  console.log(`   Guardian: ${guardian.address}`);

  // 1. Deploy TimelockController (admin = address(0))
  const Timelock = await ethers.getContractFactory("BridgeTimelock");
  const timelock = await Timelock.connect(deployer).deploy(
    delaySec,
    [multisig.address],
    [multisig.address],
    ethers.ZeroAddress
  );
  await timelock.waitForDeployment();
  const tlAddr = await timelock.getAddress();

  // 2. Deploy Vault & Factory
  const Vault = await ethers.getContractFactory("SiriusBridgeVault");
  const vault = await Vault.connect(deployer).deploy(
    deployer.address,
    guardian.address,
    multisig.address,
    ethers.toUtf8Bytes("V"),
    [v1.address, v2.address, v3.address],
    2
  );
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();

  const Factory = await ethers.getContractFactory("DepositForwarderFactory");
  const factory = await Factory.connect(deployer).deploy(vaultAddr);
  await factory.waitForDeployment();

  // 3. Initial token config + hand off DEFAULT_ADMIN_ROLE to BridgeTimelock + renounce from deployer
  await (
    await vault.connect(deployer).configureToken(
      ethers.ZeroAddress,
      true,
      ethers.parseEther("0.01"),
      ethers.parseEther("10"),
      ethers.parseEther("50"),
      ethers.parseEther("500"),
      ethers.parseEther("0.002"),
      15
    )
  ).wait();

  const ADMIN_ROLE = await vault.DEFAULT_ADMIN_ROLE();
  const TL_ADMIN_ROLE = await timelock.DEFAULT_ADMIN_ROLE();
  await (await vault.connect(deployer).grantRole(ADMIN_ROLE, tlAddr)).wait();
  await (await vault.connect(deployer).renounceRole(ADMIN_ROLE, deployer.address)).wait();

  const deployerHasVaultAdmin = await vault.hasRole(ADMIN_ROLE, deployer.address);
  const deployerHasTlAdmin = await timelock.hasRole(TL_ADMIN_ROLE, deployer.address);
  if (deployerHasVaultAdmin || deployerHasTlAdmin) {
    throw new Error(`FAIL: deployer still has admin role (vault=${deployerHasVaultAdmin}, timelock=${deployerHasTlAdmin})`);
  }
  console.log(`   ✅ Deployed Vault=${vaultAddr}, Timelock=${tlAddr}; deployer holds 0 admin roles.`);

  // 4. Schedule setValidatorSet([v1, v2, v4], 2) via Timelock
  const calldata = vault.interface.encodeFunctionData("setValidatorSet", [
    [v1.address, v2.address, v4.address],
    2,
  ]);
  const salt = ethers.id(`DRY_RUN_ROTATE_${Date.now()}`);
  await (
    await timelock.connect(multisig).schedule(vaultAddr, 0, calldata, ethers.ZeroHash, salt, delaySec)
  ).wait();
  console.log(`   ✅ Scheduled setValidatorSet([v1, v2, v4], 2) with delay=${delaySec}s.`);

  // 5. Confirm early execute REVERTS
  let earlyReverted = false;
  try {
    await timelock.connect(multisig).execute.staticCall(vaultAddr, 0, calldata, ethers.ZeroHash, salt);
  } catch (_) {
    earlyReverted = true;
  }
  if (!earlyReverted) {
    throw new Error("FAIL: early execute before timelock delay did NOT revert!");
  }
  console.log("   ✅ Confirmed: early execute() before delay cleanly reverts.");

  // 6. Wait for delay
  if (isLocal) {
    await ethers.provider.send("evm_increaseTime", [delaySec + 2]);
    await ethers.provider.send("evm_mine", []);
    console.log(`   ⏩ Advanced local EVM clock by ${delaySec + 2}s.`);
  } else {
    console.log(`   ⏳ Waiting ${delaySec + 10}s on ${network.name} for timelock delay to mature...`);
    await sleep((delaySec + 10) * 1000);
  }

  // 7. Execute & verify
  await (
    await timelock.connect(multisig).execute(vaultAddr, 0, calldata, ethers.ZeroHash, salt)
  ).wait();

  const v4Active = await vault.isValidator(v4.address);
  const v3Active = await vault.isValidator(v3.address);
  if (!v4Active || v3Active) {
    throw new Error(`FAIL: validator rotation did not take effect (v4=${v4Active}, v3=${v3Active})`);
  }
  console.log(`   ✅ Executed after delay! Validator v4=${v4.address} active, v3 removed.`);
  console.log("\n🎉 Timelock governance dry-run PASSED.\n");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
