const { expect } = require("chai");
const { ethers } = require("hardhat");

describe("SiriusBridgeVault & Keyless CREATE2 DepositForwarderFactory", function () {
  const VALID_TESTNET_SIRIUS = "VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XE";
  const VALID_MAINNET_SIRIUS = "XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ";
  const SCALE = 1_000_000_000_000n; // 1e12

  let admin, guardian, user, relayer, rogue, v1, v2, v3;
  let vault, factory, usdt, feeToken;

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
    // Sort signers strictly ascending by address (as required by SiriusBridgeVault)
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
    [admin, guardian, user, relayer, rogue, v1, v2, v3] = await ethers.getSigners();

    const MockUSDT = await ethers.getContractFactory("MockUSDT");
    usdt = await MockUSDT.deploy();
    await usdt.waitForDeployment();

    const MockFeeToken = await ethers.getContractFactory("MockFeeOnTransferToken");
    feeToken = await MockFeeToken.deploy();
    await feeToken.waitForDeployment();

    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    vault = await Vault.deploy(
      admin.address,
      guardian.address,
      ethers.toUtf8Bytes("V"),
      [v1.address, v2.address, v3.address],
      2
    );
    await vault.waitForDeployment();

    const Factory = await ethers.getContractFactory("DepositForwarderFactory");
    factory = await Factory.deploy(await vault.getAddress());
    await factory.waitForDeployment();

    // Configure BNB (address(0)) & USDT
    await vault.connect(admin).configureToken(
      ethers.ZeroAddress,
      true,
      ethers.parseEther("0.01"),
      ethers.parseEther("10"),
      ethers.parseEther("20"),
      ethers.parseEther("0.002"),
      15 // 0.15%
    );
    await vault.connect(admin).configureToken(
      await usdt.getAddress(),
      true,
      ethers.parseEther("10"),
      ethers.parseEther("1000"),
      ethers.parseEther("2500"),
      ethers.parseEther("1"),
      15 // 0.15%
    );

    await usdt.mint(user.address, ethers.parseEther("10000"));
    await feeToken.mint(user.address, ethers.parseEther("10000"));
  });

  it("1. Direct BNB deposit emits exact 6-decimal Sirius atomic units and refunds sub-1e12 dust", async function () {
    const dust = 123_456_789n; // < 1e12
    const exactBnb = ethers.parseEther("0.5");
    const balBefore = await ethers.provider.getBalance(user.address);

    const tx = await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: exactBnb + dust });
    const receipt = await tx.wait();
    const gasCost = receipt.gasUsed * receipt.gasPrice;
    const balAfter = await ethers.provider.getBalance(user.address);

    // User spent ONLY exactBnb + gas (dust was refunded!)
    expect(balBefore - balAfter).to.equal(exactBnb + gasCost);

    const snap = await vault.getReserveSnapshot(ethers.ZeroAddress);
    expect(snap.backingReserveWei).to.equal(exactBnb);
    expect(snap.backingReserveSiriusAtomic).to.equal(500_000n); // 0.500000 wBNB
    expect(snap.accruedFeesWei).to.equal(0n);
  });

  it("2. Direct USDT deposit works cleanly and rejects wrong-network Sirius prefix (X... on Testnet)", async function () {
    const amount = ethers.parseEther("250");
    await usdt.connect(user).approve(await vault.getAddress(), amount);

    await expect(
      vault.connect(user).depositToken(await usdt.getAddress(), amount, VALID_MAINNET_SIRIUS)
    ).to.be.revertedWithCustomError(vault, "InvalidSiriusAddress");

    await expect(
      vault.connect(user).depositToken(await usdt.getAddress(), amount, VALID_TESTNET_SIRIUS)
    )
      .to.emit(vault, "Deposited")
      .withArgs(1n, await usdt.getAddress(), user.address, amount, 250_000_000n, VALID_TESTNET_SIRIUS);

    const snap = await vault.getReserveSnapshot(await usdt.getAddress());
    expect(snap.backingReserveSiriusAtomic).to.equal(250_000_000n);
  });

  it("3. Rejects direct raw BNB transfers to vault without depositBNB()", async function () {
    await expect(
      user.sendTransaction({ to: await vault.getAddress(), value: ethers.parseEther("0.1") })
    ).to.be.revertedWithCustomError(vault, "DirectTransferDisabled");
  });

  it("4. Keyless CREATE2 Forwarder allows direct CEX/mobile BNB & USDT transfers with zero MetaMask", async function () {
    const predicted = await factory.computeAddress(VALID_TESTNET_SIRIUS);
    expect(await ethers.provider.getCode(predicted)).to.equal("0x");

    // Simulate Binance withdrawal of BNB (with messy sub-1e12 dust) + BEP-20 USDT BEFORE deployment!
    const bnbSent = ethers.parseEther("1.234567") + 999_999n;
    const usdtSent = ethers.parseEther("500.123456") + 42n;
    await user.sendTransaction({ to: predicted, value: bnbSent });
    await usdt.connect(user).transfer(predicted, usdtSent);

    // Relayer atomically deploys forwarder and sweeps BOTH assets into vault
    await expect(factory.connect(relayer).deployAndSweepBNB(VALID_TESTNET_SIRIUS))
      .to.emit(vault, "Deposited")
      .withArgs(1n, ethers.ZeroAddress, predicted, ethers.parseEther("1.234567"), 1_234_567n, VALID_TESTNET_SIRIUS);

    await expect(factory.connect(relayer).deployAndSweepToken(VALID_TESTNET_SIRIUS, await usdt.getAddress()))
      .to.emit(vault, "Deposited")
      .withArgs(2n, await usdt.getAddress(), predicted, ethers.parseEther("500.123456"), 500_123_456n, VALID_TESTNET_SIRIUS);

    // Verify exact backing reserve vs dust routed safely to accruedFees
    const bnbSnap = await vault.getReserveSnapshot(ethers.ZeroAddress);
    expect(bnbSnap.backingReserveSiriusAtomic).to.equal(1_234_567n);
    expect(bnbSnap.accruedFeesWei).to.equal(999_999n);

    const usdtSnap = await vault.getReserveSnapshot(await usdt.getAddress());
    expect(usdtSnap.backingReserveSiriusAtomic).to.equal(500_123_456n);
    expect(usdtSnap.accruedFeesWei).to.equal(42n);
  });

  it("5. Fee-on-transfer ERC-20 token measures actual received delta, preventing inflation mints", async function () {
    await vault.connect(admin).configureToken(
      await feeToken.getAddress(),
      true,
      ethers.parseEther("10"),
      ethers.parseEther("1000"),
      ethers.parseEther("5000"),
      ethers.parseEther("1"),
      15
    );
    await feeToken.connect(user).approve(await vault.getAddress(), ethers.parseEther("100"));
    // 1% tax => vault actually receives 99 tokens, so ONLY 99_000_000 atomic units emitted!
    await expect(vault.connect(user).depositToken(await feeToken.getAddress(), ethers.parseEther("100"), VALID_TESTNET_SIRIUS))
      .to.emit(vault, "Deposited")
      .withArgs(1n, await feeToken.getAddress(), user.address, ethers.parseEther("99"), 99_000_000n, VALID_TESTNET_SIRIUS);
  });

  it("6. 2-of-3 EIP-712 Withdraw executes cleanly (relayer & self-claim) and blocks replay, duplicate & rogue signers", async function () {
    const depAmt = ethers.parseEther("500");
    await usdt.connect(user).approve(await vault.getAddress(), depAmt);
    await vault.connect(user).depositToken(await usdt.getAddress(), depAmt, VALID_TESTNET_SIRIUS);

    const siriusTxHash = ethers.id("SIRIUS_BURN_TX_001");
    const withdrawAmt = ethers.parseEther("200");
    const feeWei = await vault.quoteWithdrawFee(await usdt.getAddress(), withdrawAmt);
    expect(feeWei).to.equal(ethers.parseEther("1")); // max($1.00, 0.15% of $200 = $0.30)

    const latestBlock = await ethers.provider.getBlock("latest");
    const deadline = BigInt(latestBlock.timestamp + 3600);
    const params = {
      siriusTxHash,
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: withdrawAmt,
      feeWei,
      deadline,
    };

    // (a) Single signature rejected
    const oneSig = await signWithdraw([v1], vault, params);
    await expect(
      vault.connect(relayer).withdraw(siriusTxHash, params.token, user.address, withdrawAmt, feeWei, deadline, oneSig)
    ).to.be.revertedWithCustomError(vault, "InsufficientSignatures");

    // (b) Duplicate v1 signature rejected
    await expect(
      vault.connect(relayer).withdraw(siriusTxHash, params.token, user.address, withdrawAmt, feeWei, deadline, [oneSig[0], oneSig[0]])
    ).to.be.revertedWithCustomError(vault, "InvalidOrDuplicateSigner");

    // (c) Rogue signer rejected
    const rogueSigs = await signWithdraw([v1, rogue], vault, params);
    await expect(
      vault.connect(relayer).withdraw(siriusTxHash, params.token, user.address, withdrawAmt, feeWei, deadline, rogueSigs)
    ).to.be.revertedWithCustomError(vault, "InvalidOrDuplicateSigner");

    // (d) Valid 2-of-3 (v1 + v3) succeeds — user can even self-claim directly!
    const validSigs = await signWithdraw([v1, v3], vault, params);
    const balBefore = await usdt.balanceOf(user.address);
    await expect(
      vault.connect(user).withdraw(siriusTxHash, params.token, user.address, withdrawAmt, feeWei, deadline, validSigs)
    )
      .to.emit(vault, "Withdrawn")
      .withArgs(siriusTxHash, params.token, user.address, withdrawAmt, feeWei, withdrawAmt - feeWei, user.address);

    expect(await usdt.balanceOf(user.address) - balBefore).to.equal(withdrawAmt - feeWei);

    // (e) Exact replay of same siriusTxHash rejected!
    await expect(
      vault.connect(relayer).withdraw(siriusTxHash, params.token, user.address, withdrawAmt, feeWei, deadline, validSigs)
    ).to.be.revertedWithCustomError(vault, "WithdrawalAlreadyProcessed");

    // (f) Admin can ONLY claim accruedFees (1 USDT), NOT user's remaining 300 USDT backing reserve!
    const snap = await vault.getReserveSnapshot(await usdt.getAddress());
    expect(snap.backingReserveWei).to.equal(ethers.parseEther("300"));
    expect(snap.accruedFeesWei).to.equal(ethers.parseEther("1"));

    await vault.connect(admin).claimFees(await usdt.getAddress(), admin.address);
    expect(await usdt.balanceOf(admin.address)).to.equal(ethers.parseEther("1"));
    expect((await vault.getReserveSnapshot(await usdt.getAddress())).backingReserveWei).to.equal(ethers.parseEther("300"));
  });

  it("7. Enforces single-tx ceiling and rolling 24h outflow cap on-chain + resets after 24h", async function () {
    const depAmt = ethers.parseEther("3000");
    await usdt.connect(user).approve(await vault.getAddress(), depAmt);
    await vault.connect(user).depositToken(await usdt.getAddress(), depAmt, VALID_TESTNET_SIRIUS);

    const latestBlock = await ethers.provider.getBlock("latest");
    const deadline = BigInt(latestBlock.timestamp + 200_000);

    // Single tx cap is 1000 USDT -> 1001 fails
    const overSingle = {
      siriusTxHash: ethers.id("OVER_SINGLE"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("1001"),
      feeWei: await vault.quoteWithdrawFee(await usdt.getAddress(), ethers.parseEther("1001")),
      deadline,
    };
    const sigsOver = await signWithdraw([v1, v2], vault, overSingle);
    await expect(
      vault.withdraw(overSingle.siriusTxHash, overSingle.token, user.address, overSingle.amountWei, overSingle.feeWei, deadline, sigsOver)
    ).to.be.revertedWithCustomError(vault, "SingleWithdrawCapExceeded");

    // Daily cap is 2500 USDT: 1000 + 1000 = 2000 succeeds, next 600 fails!
    for (const tag of ["DAY_1", "DAY_2"]) {
      const p = {
        siriusTxHash: ethers.id(tag),
        token: await usdt.getAddress(),
        recipient: user.address,
        amountWei: ethers.parseEther("1000"),
        feeWei: await vault.quoteWithdrawFee(await usdt.getAddress(), ethers.parseEther("1000")),
        deadline,
      };
      const sigs = await signWithdraw([v1, v2], vault, p);
      await vault.withdraw(p.siriusTxHash, p.token, user.address, p.amountWei, p.feeWei, deadline, sigs);
    }

    const p3 = {
      siriusTxHash: ethers.id("DAY_3"),
      token: await usdt.getAddress(),
      recipient: user.address,
      amountWei: ethers.parseEther("600"),
      feeWei: await vault.quoteWithdrawFee(await usdt.getAddress(), ethers.parseEther("600")),
      deadline,
    };
    const sigs3 = await signWithdraw([v2, v3], vault, p3);
    await expect(
      vault.withdraw(p3.siriusTxHash, p3.token, user.address, p3.amountWei, p3.feeWei, deadline, sigs3)
    ).to.be.revertedWithCustomError(vault, "DailyWithdrawCapExceeded");

    // Advance 24h + 1s => cap resets and p3 succeeds!
    await ethers.provider.send("evm_increaseTime", [86401]);
    await ethers.provider.send("evm_mine", []);
    await expect(
      vault.withdraw(p3.siriusTxHash, p3.token, user.address, p3.amountWei, p3.feeWei, deadline, sigs3)
    ).to.emit(vault, "Withdrawn");
  });

  it("8. Guardian can pause immediately but CANNOT unpause or claim fees; Reentrancy attack fails", async function () {
    await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("5") });

    // Reentrancy attack during BNB payout
    const Attacker = await ethers.getContractFactory("MaliciousReentrantRecipient");
    const attacker = await Attacker.deploy();
    await attacker.waitForDeployment();
    const attackerAddr = await attacker.getAddress();

    const latestBlock = await ethers.provider.getBlock("latest");
    const deadline = BigInt(latestBlock.timestamp + 3600);
    const p = {
      siriusTxHash: ethers.id("REENTRANT_TX"),
      token: ethers.ZeroAddress,
      recipient: attackerAddr,
      amountWei: ethers.parseEther("1"),
      feeWei: ethers.parseEther("0.002"),
      deadline,
    };
    const sigs = await signWithdraw([v1, v2], vault, p);
    const attackData = vault.interface.encodeFunctionData("withdraw", [
      p.siriusTxHash, p.token, attackerAddr, p.amountWei, p.feeWei, deadline, sigs,
    ]);
    await attacker.arm(await vault.getAddress(), attackData);

    await vault.withdraw(p.siriusTxHash, p.token, attackerAddr, p.amountWei, p.feeWei, deadline, sigs);
    expect(await attacker.attempted()).to.equal(true);
    // Attacker received ONLY 1 payout (0.998 BNB), NOT 2!
    expect(await ethers.provider.getBalance(attackerAddr)).to.equal(ethers.parseEther("0.998"));

    // Guardian can pause, CANNOT unpause, CANNOT claim fees
    await vault.connect(guardian).pause();
    expect(await vault.paused()).to.equal(true);
    await expect(
      vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("0.1") })
    ).to.be.revertedWithCustomError(vault, "EnforcedPause");
    await expect(vault.connect(guardian).unpause()).to.be.reverted;
    await expect(vault.connect(guardian).claimFees(ethers.ZeroAddress, guardian.address)).to.be.reverted;

    // Admin unpauses
    await vault.connect(admin).unpause();
    expect(await vault.paused()).to.equal(false);
  });

  it("9. Leaky-bucket rate limiter refills smoothly (~50% after 12h) and Mainnet ('X') prefix accepts X... only", async function () {
    const depAmt = ethers.parseEther("3000");
    await usdt.connect(user).approve(await vault.getAddress(), depAmt);
    await vault.connect(user).depositToken(await usdt.getAddress(), depAmt, VALID_TESTNET_SIRIUS);

    const latestBlock = await ethers.provider.getBlock("latest");
    const deadline = BigInt(latestBlock.timestamp + 200_000);

    // Drain 2000 of 2500 daily cap (leaving 500 remaining)
    for (const tag of ["LB_1", "LB_2"]) {
      const p = {
        siriusTxHash: ethers.id(tag),
        token: await usdt.getAddress(),
        recipient: user.address,
        amountWei: ethers.parseEther("1000"),
        feeWei: await vault.quoteWithdrawFee(await usdt.getAddress(), ethers.parseEther("1000")),
        deadline,
      };
      const sigs = await signWithdraw([v1, v2], vault, p);
      await vault.withdraw(p.siriusTxHash, p.token, user.address, p.amountWei, p.feeWei, deadline, sigs);
    }

    // Advance 12 hours => 50% of 2500 (= 1250) refills => available ~ 1750, NOT 2500!
    await ethers.provider.send("evm_increaseTime", [43200]);
    await ethers.provider.send("evm_mine", []);
    const snapHalf = await vault.getReserveSnapshot(await usdt.getAddress());
    expect(snapHalf.remainingDailyCapWei).to.be.gte(ethers.parseEther("1749"));
    expect(snapHalf.remainingDailyCapWei).to.be.lte(ethers.parseEther("1755"));

    // Mainnet ('X') Vault accepts ONLY X... Sirius addresses and rejects V...
    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const mainnetVault = await Vault.deploy(
      admin.address,
      guardian.address,
      ethers.toUtf8Bytes("X"),
      [v1.address, v2.address, v3.address],
      2
    );
    await mainnetVault.waitForDeployment();
    await mainnetVault.connect(admin).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("5"),
      ethers.parseEther("0.002"), 15
    );
    await expect(
      mainnetVault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("0.1") })
    ).to.be.revertedWithCustomError(mainnetVault, "InvalidSiriusAddress");
    await expect(
      mainnetVault.connect(user).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.1") })
    ).to.emit(mainnetVault, "Deposited");
  });

  it("10. Cross-stack parity: backend bsc_bridge_quorum CREATE2 & EIP-712 quorum execute directly on-chain", async function () {
    const bridgeQuorum = require("../../../dashboard/bsc_bridge_quorum");
    const vaultAddr = await vault.getAddress();
    const factoryAddr = await factory.getAddress();
    const usdtAddr = await usdt.getAddress();

    // Reconfigure vault validator set to match deterministic backend Testnet EVM validators
    const backendCfg = {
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
    const backendVals = bridgeQuorum.getEvmValidatorWallets(null, backendCfg);
    await vault.connect(admin).setValidatorSet(
      backendVals.map((v) => v.address),
      2
    );

    // (a) Off-chain CREATE2 address from Node.js backend MUST match on-chain DepositForwarderFactory bit-for-bit!
    const offChain = bridgeQuorum.computePersonalDepositAddress(VALID_TESTNET_SIRIUS, backendCfg);
    const onChain = await factory.computeAddress(VALID_TESTNET_SIRIUS);
    expect(offChain.depositAddress).to.equal(onChain);

    // (b) Fund Vault via CREATE2 forwarder using offChain.depositAddress
    await usdt.connect(user).transfer(offChain.depositAddress, ethers.parseEther("300"));
    await factory.connect(relayer).deployAndSweepToken(VALID_TESTNET_SIRIUS, usdtAddr);

    // (c) Sign withdrawal using backend bsc_bridge_quorum.signWithdrawalQuorum() and execute live on Solidity Vault!
    const siriusHash = "D4E5F607".repeat(8);
    const latestBlk = await ethers.provider.getBlock("latest");
    const quorum = await bridgeQuorum.signWithdrawalQuorum(
      {
        siriusTxHash: siriusHash,
        token: "USDT",
        recipient: user.address,
        amountWei: ethers.parseEther("150").toString(),
        feeWei: ethers.parseEther("1").toString(),
        deadline: Number(latestBlk.timestamp) + 3600,
      },
      { overrideConfig: backendCfg }
    );
    expect(quorum.ok).to.equal(true);

    const balBefore = await usdt.balanceOf(user.address);
    await expect(
      vault.connect(user).withdraw(
        quorum.value.siriusTxHash,
        quorum.value.token,
        quorum.value.recipient,
        quorum.value.amountWei,
        quorum.value.feeWei,
        quorum.value.deadline,
        quorum.signatures
      )
    ).to.emit(vault, "Withdrawn");
    expect(await usdt.balanceOf(user.address) - balBefore).to.equal(ethers.parseEther("149"));
  });
});
