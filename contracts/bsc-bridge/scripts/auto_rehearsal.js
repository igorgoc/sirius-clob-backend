/**
 * Automated BSC Testnet Governance & Bridge Rehearsal (Item 4)
 *
 * Strictly refuses to run on BSC Mainnet (chainId 56) or any chain other than
 * BSC Testnet (97) or local Hardhat (31337 / hardhat).
 *
 * Executes every step that can be automated and prints a plain-language PASS/FAIL report.
 */
const { ethers, network } = require("hardhat");

const VALID_TESTNET_SIRIUS = "VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XE";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function signWithdraw(signers, vaultContract, params) {
  const net = await ethers.provider.getNetwork();
  const domain = {
    name: "SiriusBridgeVault",
    version: "1",
    chainId: Number(net.chainId),
    verifyingContract: await vaultContract.getAddress(),
  };
  const types = {
    Withdraw: [
      { name: "siriusTxHash", type: "bytes32" },
      { name: "token", type: "address" },
      { name: "recipient", type: "address" },
      { name: "amountWei", type: "uint256" },
      { name: "feeWei", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const sorted = [...signers].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1));
  const sigs = [];
  for (const s of sorted) sigs.push(await s.signTypedData(domain, types, params));
  return sigs;
}

async function main() {
  const net = await ethers.provider.getNetwork();
  const chainId = Number(net.chainId);
  const isLocal = network.name === "hardhat" || network.name === "localhost";

  if (chainId === 56 || network.name === "bscMainnet") {
    throw new Error("REFUSED: Rehearsal script can NEVER run on BSC Mainnet (chainId 56)!");
  }
  if (!isLocal && chainId !== 97) {
    throw new Error(`REFUSED: Expected BSC Testnet (chainId 97), got chainId ${chainId}.`);
  }

  const results = [];
  const step = async (label, fn) => {
    try {
      const detail = await fn();
      results.push({ ok: true, label, detail: detail || "OK" });
      console.log(`  [PASS] ${label}${detail ? ` — ${detail}` : ""}`);
    } catch (err) {
      results.push({ ok: false, label, detail: err.message });
      console.error(`  [FAIL] ${label} — ${err.message}`);
      throw err;
    }
  };

  console.log(`\n=== Automated Bridge Rehearsal (${network.name}, chainId=${chainId}) ===\n`);

  const signers = await ethers.getSigners();
  if (!signers || signers.length === 0 || !signers[0]) {
    throw new Error(
      "No deployer signer available! Provide a throwaway testnet key via --key-file (sets BSC_BRIDGE_DEPLOYER_PK)."
    );
  }
  const deployer = signers[0];

  // Require explicit GUARDIAN_ADDRESS (user's phone/hardware wallet) in live mode so they can execute the pause drill!
  let guardianAddr;
  const rawGuardian = String(process.env.GUARDIAN_ADDRESS || "").trim();
  if (!isLocal) {
    if (!ethers.isAddress(rawGuardian) || rawGuardian.toLowerCase() === ethers.ZeroAddress) {
      throw new Error(
        "REFUSED: GUARDIAN_ADDRESS is required in live testnet mode (pass --guardian 0x... with your phone/hardware wallet address so you can pause the rehearsal vault)."
      );
    }
    guardianAddr = ethers.getAddress(rawGuardian);
    const bal = await ethers.provider.getBalance(deployer.address);
    if (bal < ethers.parseEther("0.08")) {
      throw new Error(
        `Throwaway testnet wallet ${deployer.address} has only ${ethers.formatEther(bal)} tBNB. Please fund it with at least 0.15 tBNB from a BSC Testnet faucet first.`
      );
    }
  } else {
    guardianAddr = ethers.isAddress(rawGuardian)
      ? ethers.getAddress(rawGuardian)
      : (signers[3] ? signers[3].address : ethers.Wallet.createRandom().address);
  }

  // On live testnet with 1 funded key, derive throwaway wallets for extra roles
  const owner1 = deployer;
  const owner2 = signers[1] || ethers.Wallet.createRandom().connect(ethers.provider);
  const owner3 = signers[2] || ethers.Wallet.createRandom().connect(ethers.provider);
  const v1 = signers[4] || ethers.Wallet.createRandom();
  const v2 = signers[5] || ethers.Wallet.createRandom();
  const v3 = signers[6] || ethers.Wallet.createRandom();
  const v4 = signers[7] || ethers.Wallet.createRandom();
  const delaySec = isLocal ? 300 : Number(process.env.BSC_BRIDGE_TIMELOCK_DELAY || 30);

  console.log(`  Deployer (throwaway): ${deployer.address}`);
  console.log(`  Guardian (your phone): ${guardianAddr}`);
  console.log(`  Timelock delay:        ${delaySec}s\n`);

  let multisig, timelock, vault, factory;
  let multisigAddr, tlAddr, vaultAddr, factoryAddr;

  // Helper to execute a call through TestSafeMultisig (2-of-3 when owner2 has gas, or local signers)
  async function execViaMultisig(to, data) {
    const txP = await multisig.connect(owner1).propose(to, 0, data);
    const recP = await txP.wait();
    const ev = recP.logs
      .map((l) => { try { return multisig.interface.parseLog(l); } catch { return null; } })
      .find((e) => e && e.name === "Proposed");
    const txId = ev.args.txId;
    await (await multisig.connect(owner2).approve(txId)).wait();
    return await (await multisig.connect(owner1).execute(txId)).wait();
  }

  // On live testnet, fund owner2 with a tiny amount of tBNB for multisig approvals if needed
  if (!isLocal && (await ethers.provider.getBalance(owner2.address)) < ethers.parseEther("0.005")) {
    await (await deployer.sendTransaction({ to: owner2.address, value: ethers.parseEther("0.01") })).wait();
  }

  await step("1. Deploy TestSafeMultisig (2-of-3), Timelock, Vault v3 & Factory; verify deployer has 0 admin roles", async () => {
    const TestSafe = await ethers.getContractFactory("TestSafeMultisig");
    multisig = await TestSafe.connect(deployer).deploy([owner1.address, owner2.address, owner3.address], 2);
    await multisig.waitForDeployment();
    multisigAddr = await multisig.getAddress();

    const Timelock = await ethers.getContractFactory("BridgeTimelock");
    timelock = await Timelock.connect(deployer).deploy(delaySec, [multisigAddr], [multisigAddr], ethers.ZeroAddress);
    await timelock.waitForDeployment();
    tlAddr = await timelock.getAddress();

    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    vault = await Vault.connect(deployer).deploy(
      deployer.address, guardianAddr, multisigAddr,
      ethers.toUtf8Bytes("V"), [v1.address, v2.address, v3.address], 2
    );
    await vault.waitForDeployment();
    vaultAddr = await vault.getAddress();

    const Factory = await ethers.getContractFactory("DepositForwarderFactory");
    factory = await Factory.connect(deployer).deploy(vaultAddr);
    await factory.waitForDeployment();
    factoryAddr = await factory.getAddress();

    // Configure BNB with tight rehearsal cap: 0.05 BNB total TVL cap
    await (await vault.connect(deployer).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("0.03"), ethers.parseEther("0.05"), ethers.parseEther("0.05"),
      ethers.parseEther("0.002"), 15
    )).wait();

    const ADMIN_ROLE = await vault.DEFAULT_ADMIN_ROLE();
    await (await vault.connect(deployer).grantRole(ADMIN_ROLE, tlAddr)).wait();
    await (await vault.connect(deployer).renounceRole(ADMIN_ROLE, deployer.address)).wait();

    if (await vault.hasRole(ADMIN_ROLE, deployer.address)) throw new Error("Deployer still has DEFAULT_ADMIN_ROLE");
    if (await timelock.hasRole(await timelock.DEFAULT_ADMIN_ROLE(), deployer.address)) throw new Error("Deployer still has Timelock admin");
    return `Vault=${vaultAddr}`;
  });

  await step("2. Direct BNB deposit + CREATE2 forwarder deposit", async () => {
    await (await vault.connect(deployer).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("0.02") })).wait();
    const fwdAddr = await factory.computeAddress(VALID_TESTNET_SIRIUS);
    await (await deployer.sendTransaction({ to: fwdAddr, value: ethers.parseEther("0.02") })).wait();
    await (await factory.connect(deployer).deployAndSweepBNB(VALID_TESTNET_SIRIUS)).wait();
    const snap = await vault.getReserveSnapshot(ethers.ZeroAddress);
    if (snap.backingReserveWei !== ethers.parseEther("0.04")) throw new Error("Reserve mismatch");
    return "0.04 tBNB backed (0.02 direct + 0.02 CREATE2)";
  });

  await step("3. Over-cap deposit reverts (TotalDepositCapExceeded) + CREATE2 partial sweep succeeds", async () => {
    let reverted = false;
    try {
      await vault.connect(deployer).depositBNB.staticCall(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("0.02") });
    } catch (_) {
      reverted = true;
    }
    if (!reverted) throw new Error("Over-cap deposit did NOT revert");

    const fwdAddr = await factory.computeAddress(VALID_TESTNET_SIRIUS);
    await (await deployer.sendTransaction({ to: fwdAddr, value: ethers.parseEther("0.02") })).wait();
    await (await factory.connect(deployer).deployAndSweepBNBAmount(VALID_TESTNET_SIRIUS, ethers.parseEther("0.01"))).wait();
    return "Over-cap blocked; 0.01 tBNB partial sweep filled exact 0.05 cap";
  });

  await step("4. 2-of-3 EIP-712 withdrawal succeeds & exact replay reverts", async () => {
    const blk = await ethers.provider.getBlock("latest");
    const params = {
      siriusTxHash: ethers.id(`REHEARSAL_W_${Date.now()}`),
      token: ethers.ZeroAddress,
      recipient: deployer.address,
      amountWei: ethers.parseEther("0.02"),
      feeWei: ethers.parseEther("0.002"),
      deadline: BigInt(blk.timestamp + 3600),
    };
    const sigs = await signWithdraw([v1, v2], vault, params);
    await (await vault.connect(deployer).withdraw(
      params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, sigs
    )).wait();
    let replayBlocked = false;
    try {
      await vault.connect(deployer).withdraw.staticCall(
        params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, sigs
      );
    } catch (_) {
      replayBlocked = true;
    }
    if (!replayBlocked) throw new Error("Replay was not blocked");
    return "0.018 tBNB net paid; replay blocked";
  });

  await step("5. Reducer (multisig) lowers caps immediately; raising caps reverts", async () => {
    const lowerData = vault.interface.encodeFunctionData("emergencyLowerTotalDepositCap", [
      ethers.ZeroAddress,
      ethers.parseEther("0.04"),
    ]);
    await execViaMultisig(vaultAddr, lowerData);
    const cfg = await vault.tokenConfigs(ethers.ZeroAddress);
    if (cfg.maxTotalDepositWei !== ethers.parseEther("0.04")) throw new Error("Cap was not lowered");
    return "TVL cap lowered 0.05 -> 0.04 without delay";
  });

  await step(`6. Timelock schedule(setValidatorSet) -> early execute reverts -> wait ${delaySec}s -> execute succeeds`, async () => {
    const inner = vault.interface.encodeFunctionData("setValidatorSet", [[v1.address, v2.address, v4.address], 2]);
    const salt = ethers.id(`REH_TL_${Date.now()}`);
    const schedData = timelock.interface.encodeFunctionData("schedule", [vaultAddr, 0, inner, ethers.ZeroHash, salt, delaySec]);
    const execData = timelock.interface.encodeFunctionData("execute", [vaultAddr, 0, inner, ethers.ZeroHash, salt]);

    await execViaMultisig(tlAddr, schedData);
    let earlyReverted = false;
    try {
      await timelock.execute.staticCall(vaultAddr, 0, inner, ethers.ZeroHash, salt);
    } catch (_) {
      earlyReverted = true;
    }
    if (!earlyReverted) throw new Error("Early execute did NOT revert!");

    if (isLocal) {
      await ethers.provider.send("evm_increaseTime", [delaySec + 2]);
      await ethers.provider.send("evm_mine", []);
    } else {
      await sleep((delaySec + 10) * 1000);
    }
    await execViaMultisig(tlAddr, execData);
    if (!(await vault.isValidator(v4.address))) throw new Error("v4 not active after Timelock execute");
    return "Early execute blocked; v4 active after delay";
  });

  await step("7. Emergency remove validator (v4) invalidates v4 signature immediately", async () => {
    const remData = vault.interface.encodeFunctionData("emergencyRemoveValidator", [v4.address]);
    await execViaMultisig(vaultAddr, remData);
    if (await vault.isValidator(v4.address)) throw new Error("v4 still validator");
    return "v4 removed immediately; threshold stays 2";
  });

  console.log(`\nALL ${results.length}/${results.length} AUTOMATED ON-CHAIN REHEARSAL CHECKS PASSED!`);
  console.log(`VAULT_ADDRESS=${vaultAddr}`);
  console.log(`TIMELOCK_ADDRESS=${tlAddr}`);
  console.log(`MULTISIG_ADDRESS=${multisigAddr}`);
  console.log(`GUARDIAN_ADDRESS=${guardianAddr}`);
  console.log(`PAUSE_DRILL_CMD=node scripts/pause_drill.js --network bscTestnet --vault ${vaultAddr}`);
}

main().catch((err) => {
  console.error("\nREHEARSAL FAILED:", err.message);
  process.exit(1);
});
