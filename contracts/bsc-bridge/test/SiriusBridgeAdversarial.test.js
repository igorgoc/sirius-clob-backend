const { expect } = require("chai");
const { ethers } = require("hardhat");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("SiriusBridge Adversarial Red-Team & Autonomous Relayer E2E Suite", function () {
  const VALID_TESTNET_SIRIUS = "VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XE";
  const VALID_TESTNET_SIRIUS_2 = "VAAUXFYQ424I6V3JDVWCBWGWHRTIJGTSX4B2TLSV";

  let admin, guardian, user, relayer, rogue, v1, v2, v3, v4;
  let vault, factory, usdt;

  async function signWithdraw(signers, vaultContract, params, overrideChainId = null, overrideVaultAddr = null) {
    const net = await ethers.provider.getNetwork();
    const domain = {
      name: "SiriusBridgeVault",
      version: "1",
      chainId: overrideChainId !== null ? overrideChainId : Number(net.chainId),
      verifyingContract: overrideVaultAddr || (await vaultContract.getAddress()),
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
    const sorted = [...signers].sort((a, b) =>
      a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1
    );
    const sigs = [];
    for (const s of sorted) {
      sigs.push(await s.signTypedData(domain, types, params));
    }
    return sigs;
  }

  beforeEach(async function () {
    [admin, guardian, user, relayer, rogue, v1, v2, v3, v4] = await ethers.getSigners();

    const MockUSDT = await ethers.getContractFactory("MockUSDT");
    usdt = await MockUSDT.deploy();
    await usdt.waitForDeployment();

    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    vault = await Vault.deploy(
      admin.address,
      guardian.address,
      admin.address,
      ethers.toUtf8Bytes("V"),
      [v1.address, v2.address, v3.address],
      2
    );
    await vault.waitForDeployment();

    const Factory = await ethers.getContractFactory("DepositForwarderFactory");
    factory = await Factory.deploy(await vault.getAddress());
    await factory.waitForDeployment();

    await vault.connect(admin).configureToken(
      ethers.ZeroAddress,
      true,
      ethers.parseEther("0.01"),
      ethers.parseEther("10"),
      ethers.parseEther("50"),
      ethers.parseEther("500"),
      ethers.parseEther("0.002"),
      15
    );
    await vault.connect(admin).configureToken(
      await usdt.getAddress(),
      true,
      ethers.parseEther("10"),
      ethers.parseEther("1000"),
      ethers.parseEther("5000"),
      ethers.parseEther("100000"),
      ethers.parseEther("1"),
      15
    );

    await usdt.mint(user.address, ethers.parseEther("20000"));
  });

  it("1. Validator rotation mid-flight invalidates signatures from removed validator", async function () {
    await usdt.connect(user).approve(await vault.getAddress(), ethers.parseEther("500"));
    await vault.connect(user).depositToken(await usdt.getAddress(), ethers.parseEther("500"), VALID_TESTNET_SIRIUS);

    const blk = await ethers.provider.getBlock("latest");
    const params = {
      siriusTxHash: ethers.id("ROTATE_TX_1"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("100"),
      feeWei: ethers.parseEther("1"),
      deadline: BigInt(blk.timestamp + 3600),
    };
    const oldSigs = await signWithdraw([v1, v2], vault, params);

    // Rotate validator set: remove v2, add v4
    await vault.connect(admin).setValidatorSet([v1.address, v3.address, v4.address], 2);

    // Stale [v1, v2] signatures MUST revert!
    await expect(
      vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, oldSigs)
    ).to.be.revertedWithCustomError(vault, "InvalidOrDuplicateSigner");

    // Fresh [v1, v4] signatures succeed!
    const newSigs = await signWithdraw([v1, v4], vault, params);
    await expect(
      vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, newSigs)
    ).to.emit(vault, "Withdrawn");
  });

  it("2. Threshold escalation (2/3 -> 3/3) rejects prior 2-sig bundle", async function () {
    await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("2") });
    const blk = await ethers.provider.getBlock("latest");
    const params = {
      siriusTxHash: ethers.id("THRESH_TX_1"),
      token: ethers.ZeroAddress,
      recipient: user.address,
      amountWei: ethers.parseEther("1"),
      feeWei: ethers.parseEther("0.002"),
      deadline: BigInt(blk.timestamp + 3600),
    };
    const twoSigs = await signWithdraw([v1, v2], vault, params);
    await vault.connect(admin).setValidatorSet([v1.address, v2.address, v3.address], 3);

    await expect(
      vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, twoSigs)
    ).to.be.revertedWithCustomError(vault, "InsufficientSignatures");

    const threeSigs = await signWithdraw([v1, v2, v3], vault, params);
    await expect(
      vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, threeSigs)
    ).to.emit(vault, "Withdrawn");
  });

  it("3. Pause blocks withdraw & unpause resumes valid unexpired signature", async function () {
    await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("2") });
    const blk = await ethers.provider.getBlock("latest");
    const params = {
      siriusTxHash: ethers.id("PAUSE_TX_1"),
      token: ethers.ZeroAddress,
      recipient: user.address,
      amountWei: ethers.parseEther("1"),
      feeWei: ethers.parseEther("0.002"),
      deadline: BigInt(blk.timestamp + 3600),
    };
    const sigs = await signWithdraw([v1, v3], vault, params);

    await vault.connect(guardian).pause();
    await expect(
      vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, sigs)
    ).to.be.revertedWithCustomError(vault, "EnforcedPause");

    await vault.connect(admin).unpause();
    await expect(
      vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, sigs)
    ).to.emit(vault, "Withdrawn");
  });

  it("4. Non-standard void-return USDT (reset-to-0 approve) works end-to-end via CREATE2 & Vault", async function () {
    const VoidUSDT = await ethers.getContractFactory("MockVoidReturnUSDT");
    const voidUsdt = await VoidUSDT.deploy();
    await voidUsdt.waitForDeployment();
    const voidAddr = await voidUsdt.getAddress();

    await vault.connect(admin).configureToken(
      voidAddr, true, ethers.parseEther("10"), ethers.parseEther("1000"), ethers.parseEther("5000"), ethers.parseEther("100000"), ethers.parseEther("1"), 15
    );
    await voidUsdt.mint(user.address, ethers.parseEther("1000"));

    // 1st + 2nd deposit through same CREATE2 forwarder (exercises SafeERC20.forceApprove reset-to-0!)
    const fwdAddr = await factory.computeAddress(VALID_TESTNET_SIRIUS);
    await voidUsdt.connect(user).transfer(fwdAddr, ethers.parseEther("100"));
    await expect(factory.connect(relayer).deployAndSweepToken(VALID_TESTNET_SIRIUS, voidAddr)).to.emit(vault, "Deposited");

    await voidUsdt.connect(user).transfer(fwdAddr, ethers.parseEther("150"));
    await expect(factory.connect(relayer).deployAndSweepToken(VALID_TESTNET_SIRIUS, voidAddr)).to.emit(vault, "Deposited");

    const snap = await vault.getReserveSnapshot(voidAddr);
    expect(snap.backingReserveWei).to.equal(ethers.parseEther("250"));

    // Withdraw void-return USDT
    const blk = await ethers.provider.getBlock("latest");
    const params = {
      siriusTxHash: ethers.id("VOID_USDT_OUT"),
      token: voidAddr,
      recipient: rogue.address,
      amountWei: ethers.parseEther("100"),
      feeWei: ethers.parseEther("1"),
      deadline: BigInt(blk.timestamp + 3600),
    };
    const sigs = await signWithdraw([v1, v2], vault, params);
    await vault.withdraw(params.siriusTxHash, params.token, params.recipient, params.amountWei, params.feeWei, params.deadline, sigs);
    expect(await voidUsdt.balanceOf(rogue.address)).to.equal(ethers.parseEther("99"));
  });

  it("5. Gas-griefing dust receiver cannot DoS depositBNB (10k gas cap routes dust to accruedFees)", async function () {
    const Burner = await ethers.getContractFactory("MockGasBurnerDepositor");
    const burner = await Burner.deploy();
    await burner.waitForDeployment();

    const dust = 777_777n;
    const exact = ethers.parseEther("0.25");
    await expect(burner.doDeposit(await vault.getAddress(), VALID_TESTNET_SIRIUS, { value: exact + dust }))
      .to.emit(vault, "Deposited")
      .withArgs(1n, ethers.ZeroAddress, await burner.getAddress(), exact, 250_000n, VALID_TESTNET_SIRIUS);

    const snap = await vault.getReserveSnapshot(ethers.ZeroAddress);
    expect(snap.backingReserveWei).to.equal(exact);
    expect(snap.accruedFeesWei).to.equal(dust);
  });

  it("6. Rejects expired deadline, cross-chain (chainId 56) & cross-vault EIP-712 replays", async function () {
    await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("2") });
    const blk = await ethers.provider.getBlock("latest");

    // (a) Expired deadline
    const expParams = {
      siriusTxHash: ethers.id("EXPIRED_TX"),
      token: ethers.ZeroAddress,
      recipient: user.address,
      amountWei: ethers.parseEther("1"),
      feeWei: ethers.parseEther("0.002"),
      deadline: BigInt(blk.timestamp - 1),
    };
    const expSigs = await signWithdraw([v1, v2], vault, expParams);
    await expect(
      vault.withdraw(expParams.siriusTxHash, expParams.token, expParams.recipient, expParams.amountWei, expParams.feeWei, expParams.deadline, expSigs)
    ).to.be.revertedWithCustomError(vault, "SignatureExpired");

    // (b) Cross-chain signature (signed for BSC Mainnet chainId 56, replayed on Testnet 97)
    const liveParams = { ...expParams, siriusTxHash: ethers.id("XCHAIN_TX"), deadline: BigInt(blk.timestamp + 3600) };
    const mainnetSigs = await signWithdraw([v1, v2], vault, liveParams, 56);
    await expect(
      vault.withdraw(liveParams.siriusTxHash, liveParams.token, liveParams.recipient, liveParams.amountWei, liveParams.feeWei, liveParams.deadline, mainnetSigs)
    ).to.be.revertedWithCustomError(vault, "InvalidOrDuplicateSigner");

    // (c) Wrong verifyingContract replay
    const wrongVaultSigs = await signWithdraw([v1, v2], vault, liveParams, null, rogue.address);
    await expect(
      vault.withdraw(liveParams.siriusTxHash, liveParams.token, liveParams.recipient, liveParams.amountWei, liveParams.feeWei, liveParams.deadline, wrongVaultSigs)
    ).to.be.revertedWithCustomError(vault, "InvalidOrDuplicateSigner");
  });

  it("7. Rejects unquantized amounts, fees exceeding quote, and spending accruedFees as backing", async function () {
    await usdt.connect(user).approve(await vault.getAddress(), ethers.parseEther("100"));
    await vault.connect(user).depositToken(await usdt.getAddress(), ethers.parseEther("100"), VALID_TESTNET_SIRIUS);

    const blk = await ethers.provider.getBlock("latest");
    const deadline = BigInt(blk.timestamp + 3600);

    // Unquantized amount (not multiple of 1e12)
    const pUnq = {
      siriusTxHash: ethers.id("UNQ_AMT"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("50") + 1n,
      feeWei: ethers.parseEther("1"),
      deadline,
    };
    const sUnq = await signWithdraw([v1, v2], vault, pUnq);
    await expect(
      vault.withdraw(pUnq.siriusTxHash, pUnq.token, pUnq.recipient, pUnq.amountWei, pUnq.feeWei, deadline, sUnq)
    ).to.be.revertedWithCustomError(vault, "UnquantizedAmount");

    // Fee exceeding quote ($1 on $100 USDT) -> $2 rejected even though < 5% ($5)
    const pFee = {
      siriusTxHash: ethers.id("BAD_FEE"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("100"),
      feeWei: ethers.parseEther("2"),
      deadline,
    };
    const sFee = await signWithdraw([v1, v2], vault, pFee);
    await expect(
      vault.withdraw(pFee.siriusTxHash, pFee.token, pFee.recipient, pFee.amountWei, pFee.feeWei, deadline, sFee)
    ).to.be.revertedWithCustomError(vault, "InvalidFee");

    // Withdraw 90 USDT (leaves 10 backing + 1 accrued fee = 11 raw balance).
    // Attempting to withdraw 11 USDT MUST fail with InsufficientBackingReserve (cannot spend accrued fee)!
    const p1 = {
      siriusTxHash: ethers.id("RESERVE_ISO_1"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("90"),
      feeWei: ethers.parseEther("1"),
      deadline,
    };
    await vault.withdraw(p1.siriusTxHash, p1.token, p1.recipient, p1.amountWei, p1.feeWei, deadline, await signWithdraw([v1, v2], vault, p1));

    const p2 = {
      siriusTxHash: ethers.id("RESERVE_ISO_2"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("11"),
      feeWei: ethers.parseEther("1"),
      deadline,
    };
    await expect(
      vault.withdraw(p2.siriusTxHash, p2.token, p2.recipient, p2.amountWei, p2.feeWei, deadline, await signWithdraw([v1, v2], vault, p2))
    ).to.be.revertedWithCustomError(vault, "InsufficientBackingReserve");
  });

  it("8. Governance & Forwarder hygiene: duplicate validator, zero token sweep, disabled token, claimFees=0", async function () {
    await expect(vault.connect(admin).setValidatorSet([v1.address, v1.address], 2))
      .to.be.revertedWithCustomError(vault, "InvalidValidatorConfig");
    await expect(vault.connect(admin).setValidatorSet([v1.address, v2.address], 3))
      .to.be.revertedWithCustomError(vault, "InvalidValidatorConfig");
    await expect(vault.connect(admin).claimFees(ethers.ZeroAddress, admin.address))
      .to.be.revertedWithCustomError(vault, "NothingToClaim");

    // Zero token sweep reverts cleanly with InvalidToken
    await expect(factory.deployAndSweepToken(VALID_TESTNET_SIRIUS, ethers.ZeroAddress))
      .to.be.revertedWithCustomError(await ethers.getContractFactory("SiriusDepositForwarder"), "InvalidToken");

    // Disabling USDT blocks new deposits
    await vault.connect(admin).configureToken(await usdt.getAddress(), false, 0, 0, 0, 0, 0, 0);
    await usdt.connect(user).approve(await vault.getAddress(), ethers.parseEther("20"));
    await expect(vault.connect(user).depositToken(await usdt.getAddress(), ethers.parseEther("20"), VALID_TESTNET_SIRIUS))
      .to.be.revertedWithCustomError(vault, "TokenNotEnabled");
  });

  it("9. Autonomous Relayer E2E: CREATE2 auto-sweep -> BSC scan -> Sirius settlement + crash-restart ZERO double-mint", async function () {
    const clobDb = require("../../../dashboard/clob_db");
    const bridgeQuorum = require("../../../dashboard/bsc_bridge_quorum");
    const bridgeRelayer = require("../../../dashboard/bridge_relayer");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sirius-relayer-e2e-"));
    const db = clobDb.getDb(path.join(dir, "relayer.db"));

    const vaultAddr = await vault.getAddress();
    const factoryAddr = await factory.getAddress();
    const usdtAddr = await usdt.getAddress();
    const cfg = {
      ...bridgeQuorum.getActiveBridgeConfig(),
      vaultAddress: vaultAddr,
      factoryAddress: factoryAddr,
      usdtContract: usdtAddr,
      minBscConfirmations: 2,
      tokens: {
        ...bridgeQuorum.getActiveBridgeConfig().tokens,
        USDT: { ...bridgeQuorum.getActiveBridgeConfig().tokens.USDT, bscTokenAddress: usdtAddr },
      },
      contractsDeployed: true,
      ready: true,
    };

    // 1. Register user's keyless CREATE2 deposit address in SQLite
    const depInfo = bridgeQuorum.computePersonalDepositAddress(VALID_TESTNET_SIRIUS, cfg);
    clobDb.registerWatchedBridgeForwarder(
      { siriusAddress: VALID_TESTNET_SIRIUS, forwarderAddress: depInfo.depositAddress, networkEnv: cfg.networkEnv },
      db
    );

    // 2. Simulate CEX/Binance sending 120 USDT to user's keyless CREATE2 address
    await usdt.connect(user).transfer(depInfo.depositAddress, ethers.parseEther("120"));

    // 3. Worker 1: Auto-sweep forwarder into SiriusBridgeVault!
    const sw = await bridgeRelayer.sweepWatchedForwarders({
      overrideConfig: cfg,
      overrideProvider: ethers.provider,
      overrideSigner: relayer,
      customDb: db,
    });
    expect(sw.swept).to.equal(1);

    // Mine 2 blocks to reach finality (minBscConfirmations = 2)
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);

    // 4. Worker 2: Scan finalized Deposited events and settle onto Sirius L1
    let deliverCalls = 0;
    const mockDeliver = async ({ transfer }) => {
      deliverCalls += 1;
      expect(transfer.token).to.equal("USDT");
      expect(transfer.amount_atomic).to.equal("120000000");
      return { siriusTxHash: "AA".repeat(32) };
    };
    const depRes = await bridgeRelayer.scanAndSettleBscDeposits({
      overrideConfig: cfg,
      overrideProvider: ethers.provider,
      overrideDeliverSiriusFn: mockDeliver,
      customDb: db,
    });
    expect(depRes.settled).to.equal(1);
    expect(deliverCalls).to.equal(1);

    // Re-running Worker 2 MUST NOT double-mint!
    const depRes2 = await bridgeRelayer.scanAndSettleBscDeposits({
      overrideConfig: cfg,
      overrideProvider: ethers.provider,
      overrideDeliverSiriusFn: mockDeliver,
      customDb: db,
    });
    expect(depRes2.settled).to.equal(0);
    expect(deliverCalls).to.equal(1);

    // 5. Crash-recovery test: Simulate a 2nd deposit where process crashes after Sirius delivery (DB stuck in QUORUM_SIGNED)
    await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS_2, { value: ethers.parseEther("0.5") });
    await ethers.provider.send("evm_mine", []);
    await ethers.provider.send("evm_mine", []);

    let crashDeliverCalls = 0;
    // Crash right inside deliverFn AFTER Sirius broadcast succeeded (throw before SQLite COMPLETED write!)
    await bridgeRelayer.scanAndSettleBscDeposits({
      overrideConfig: cfg,
      overrideProvider: ethers.provider,
      overrideDeliverSiriusFn: async () => {
        crashDeliverCalls += 1;
        throw new Error("SIMULATED_CRASH_AFTER_BROADCAST");
      },
      customDb: db,
    });
    expect(crashDeliverCalls).to.equal(1);

    // On restart, findExistingSiriusDepositDelivery locates the broadcast on Sirius L1 -> reconciles to COMPLETED with ZERO 2nd broadcast!
    const recovered = await bridgeRelayer.scanAndSettleBscDeposits({
      overrideConfig: cfg,
      overrideProvider: ethers.provider,
      overrideDeliverSiriusFn: async () => {
        crashDeliverCalls += 1;
        return { siriusTxHash: "FF".repeat(32) };
      },
      overrideFindExistingDeliveryFn: async () => "BB".repeat(32),
      customDb: db,
    });
    expect(recovered.settled).to.equal(1);
    expect(crashDeliverCalls).to.equal(1); // STRICTLY 1 delivery — ZERO double-mint!
    db.close();
  });

  it("10. Autonomous Relayer E2E: Sirius Burn -> 2-of-3 EIP-712 Auto-Relay AND Self-Claim Reconciliation", async function () {
    const clobDb = require("../../../dashboard/clob_db");
    const bridgeQuorum = require("../../../dashboard/bsc_bridge_quorum");
    const bridgeRelayer = require("../../../dashboard/bridge_relayer");
    const sdk = require("tsjs-xpx-chain-sdk");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sirius-relayer-out-"));
    const db = clobDb.getDb(path.join(dir, "relayer_out.db"));

    const vaultAddr = await vault.getAddress();
    const factoryAddr = await factory.getAddress();
    const usdtAddr = await usdt.getAddress();
    const cfg = {
      ...bridgeQuorum.getActiveBridgeConfig(),
      vaultAddress: vaultAddr,
      factoryAddress: factoryAddr,
      usdtContract: usdtAddr,
      tokens: {
        ...bridgeQuorum.getActiveBridgeConfig().tokens,
        USDT: { ...bridgeQuorum.getActiveBridgeConfig().tokens.USDT, bscTokenAddress: usdtAddr },
      },
      contractsDeployed: true,
      ready: true,
    };
    const backendVals = bridgeQuorum.getEvmValidatorWallets(null, cfg);
    await vault.connect(admin).setValidatorSet(backendVals.map((v) => v.address), 2);

    // Seed vault with 500 USDT backing
    await usdt.connect(user).approve(vaultAddr, ethers.parseEther("500"));
    await vault.connect(user).depositToken(usdtAddr, ethers.parseEther("500"), VALID_TESTNET_SIRIUS);

    const senderAcc = sdk.Account.generateNewAccount(168);
    const burnHash1 = "11223344".repeat(8);
    const burnHash2 = "55667788".repeat(8);
    const incomingTxs = [
      {
        meta: { height: [9591000, 0], hash: burnHash1 },
        transaction: {
          type: 16724,
          signer: senderAcc.publicKey,
          recipient: cfg.siriusBridgeAddress,
          mosaics: [{ id: cfg.tokens.USDT.siriusMosaicId, amount: "100000000" }], // 100 wUSDT
          message: { type: 0, payload: Buffer.from(`BSC:${rogue.address}`, "utf8").toString("hex") },
        },
      },
      {
        meta: { height: [9591001, 0], hash: burnHash2 },
        transaction: {
          type: 16724,
          signer: senderAcc.publicKey,
          recipient: cfg.siriusBridgeAddress,
          mosaics: [{ id: cfg.tokens.USDT.siriusMosaicId, amount: "50000000" }], // 50 wUSDT
          message: { type: 0, payload: Buffer.from(`BSC:${user.address}`, "utf8").toString("hex") },
        },
      },
    ];

    // Worker 3: Scan Sirius burns & sign 2-of-3 EIP-712 proofs (anchored to Hardhat EVM clock)
    const latestBlk = await ethers.provider.getBlock("latest");
    const scanRes = await bridgeRelayer.scanSiriusBurnWithdrawals({
      overrideConfig: cfg,
      overrideIncomingTxs: incomingTxs,
      overrideChainHeight: 9591010,
      overrideDeadlineSec: Number(latestBlk.timestamp) + 3600,
      customDb: db,
    });
    expect(scanRes.signed).to.equal(2);

    // Simulate user self-claiming burnHash2 directly on BSC BEFORE relayer runs!
    const claim2 = bridgeQuorum.getWithdrawalClaimProof(burnHash2, db);
    const v2p = claim2.proof.value;
    await vault.connect(user).withdraw(
      v2p.siriusTxHash, v2p.token, v2p.recipient, v2p.amountWei, v2p.feeWei, v2p.deadline, claim2.proof.signatures
    );

    // Worker 4: Auto-relay burnHash1 AND reconcile burnHash2 (already self-claimed!) without wasting gas!
    const rogueBefore = await usdt.balanceOf(rogue.address);
    const relayRes = await bridgeRelayer.relaySignedBscWithdrawals({
      overrideConfig: cfg,
      overrideProvider: ethers.provider,
      overrideSigner: relayer,
      customDb: db,
    });
    expect(relayRes.relayed).to.equal(1);
    expect(relayRes.reconciled).to.equal(1);
    expect((await usdt.balanceOf(rogue.address)) - rogueBefore).to.equal(ethers.parseEther("99")); // 100 - $1 fee
    expect(clobDb.getBridgeTransferBySourceTx(burnHash1, db).status).to.equal("COMPLETED");
    expect(clobDb.getBridgeTransferBySourceTx(burnHash2, db).status).to.equal("COMPLETED");
    db.close();
  });

  it("11. Regression (P0-3 original 1-block drain attack): direct setValidatorSet/configureToken from EOA & multisig revert; succeeds ONLY via Timelock schedule -> wait -> execute", async function () {
    const [deployer, multisig, sepGuardian, victim, attacker, tv1, tv2, tv3, tv4] = await ethers.getSigners();
    const DELAY = 172800; // 48h

    const Timelock = await ethers.getContractFactory("BridgeTimelock");
    const timelock = await Timelock.connect(deployer).deploy(DELAY, [multisig.address], [multisig.address], ethers.ZeroAddress);
    await timelock.waitForDeployment();
    const tlAddr = await timelock.getAddress();

    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const tlVault = await Vault.connect(deployer).deploy(
      deployer.address,
      sepGuardian.address,
      multisig.address,
      ethers.toUtf8Bytes("X"),
      [tv1.address, tv2.address, tv3.address],
      2
    );
    await tlVault.waitForDeployment();
    const tlVaultAddr = await tlVault.getAddress();

    await tlVault.connect(deployer).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("0.25"), ethers.parseEther("1"), ethers.parseEther("10"),
      ethers.parseEther("0.002"), 15
    );
    const ADMIN_ROLE = await tlVault.DEFAULT_ADMIN_ROLE();
    await tlVault.connect(deployer).grantRole(ADMIN_ROLE, tlAddr);
    await tlVault.connect(deployer).renounceRole(ADMIN_ROLE, deployer.address);

    // Fund vault with 5 BNB of user reserves
    await tlVault.connect(victim).depositBNB("XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ", { value: ethers.parseEther("5") });

    // (a) Direct setValidatorSet & configureToken from EOA (deployer / attacker / guardian) MUST revert
    for (const caller of [deployer, attacker, sepGuardian]) {
      await expect(
        tlVault.connect(caller).setValidatorSet([attacker.address, tv1.address, tv2.address], 2)
      ).to.be.reverted;
      await expect(
        tlVault.connect(caller).configureToken(
          ethers.ZeroAddress, true,
          ethers.parseEther("0.01"), ethers.parseEther("100"), ethers.parseEther("100"), ethers.parseEther("1000"),
          ethers.parseEther("0.002"), 15
        )
      ).to.be.reverted;
    }

    // (b) Direct setValidatorSet & configureToken from the multisig address MUST ALSO revert
    await expect(
      tlVault.connect(multisig).setValidatorSet([tv1.address, tv2.address, tv4.address], 2)
    ).to.be.reverted;
    await expect(
      tlVault.connect(multisig).configureToken(
        ethers.ZeroAddress, true,
        ethers.parseEther("0.01"), ethers.parseEther("100"), ethers.parseEther("100"), ethers.parseEther("1000"),
        ethers.parseEther("0.002"), 15
      )
    ).to.be.reverted;

    // (c) Schedule BOTH via Timelock -> early execute reverts -> wait 48h -> execute succeeds
    const setValData = tlVault.interface.encodeFunctionData("setValidatorSet", [
      [tv1.address, tv2.address, tv4.address],
      2,
    ]);
    const cfgData = tlVault.interface.encodeFunctionData("configureToken", [
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("2"), ethers.parseEther("10"), ethers.parseEther("50"),
      ethers.parseEther("0.002"), 15,
    ]);
    const salt1 = ethers.id("REG_VAL_1");
    const salt2 = ethers.id("REG_CFG_1");

    await timelock.connect(multisig).schedule(tlVaultAddr, 0, setValData, ethers.ZeroHash, salt1, DELAY);
    await timelock.connect(multisig).schedule(tlVaultAddr, 0, cfgData, ethers.ZeroHash, salt2, DELAY);

    // 1 second before delay expires: both MUST revert
    await ethers.provider.send("evm_increaseTime", [DELAY - 5]);
    await ethers.provider.send("evm_mine", []);
    await expect(timelock.connect(multisig).execute(tlVaultAddr, 0, setValData, ethers.ZeroHash, salt1)).to.be.reverted;
    await expect(timelock.connect(multisig).execute(tlVaultAddr, 0, cfgData, ethers.ZeroHash, salt2)).to.be.reverted;

    // After delay expires: both succeed
    await ethers.provider.send("evm_increaseTime", [10]);
    await ethers.provider.send("evm_mine", []);
    await expect(timelock.connect(multisig).execute(tlVaultAddr, 0, setValData, ethers.ZeroHash, salt1))
      .to.emit(tlVault, "ValidatorSetUpdated");
    await expect(timelock.connect(multisig).execute(tlVaultAddr, 0, cfgData, ethers.ZeroHash, salt2))
      .to.emit(tlVault, "TokenConfigured");
    expect(await tlVault.isValidator(tv4.address)).to.equal(true);
    expect((await tlVault.tokenConfigs(ethers.ZeroAddress)).maxSingleWithdrawWei).to.equal(ethers.parseEther("2"));
  });
});
