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
      admin.address,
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
      ethers.parseEther("500"),
      ethers.parseEther("0.002"),
      15 // 0.15%
    );
    await vault.connect(admin).configureToken(
      await usdt.getAddress(),
      true,
      ethers.parseEther("10"),
      ethers.parseEther("1000"),
      ethers.parseEther("2500"),
      ethers.parseEther("100000"),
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
      ethers.parseEther("50000"),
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
      admin.address,
      ethers.toUtf8Bytes("X"),
      [v1.address, v2.address, v3.address],
      2
    );
    await mainnetVault.waitForDeployment();
    await mainnetVault.connect(admin).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("5"), ethers.parseEther("50"),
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

  it("11. TimelockController enforces 48h delay on setValidatorSet/configureToken, deployer holds 0 roles, UNPAUSER_ROLE bypasses delay", async function () {
    const [deployer, multisig, sepGuardian, , , tv1, tv2, tv3, tv4] = await ethers.getSigners();
    const DELAY_48H = 172800;

    const Timelock = await ethers.getContractFactory("BridgeTimelock");
    const timelock = await Timelock.connect(deployer).deploy(
      DELAY_48H,
      [multisig.address],
      [multisig.address],
      ethers.ZeroAddress
    );
    await timelock.waitForDeployment();
    const tlAddr = await timelock.getAddress();

    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const govVault = await Vault.connect(deployer).deploy(
      deployer.address,
      sepGuardian.address,
      multisig.address,
      ethers.toUtf8Bytes("X"),
      [tv1.address, tv2.address, tv3.address],
      2
    );
    await govVault.waitForDeployment();
    const govVaultAddr = await govVault.getAddress();

    // Configure initial token, then hand off DEFAULT_ADMIN_ROLE to BridgeTimelock and renounce from deployer
    await govVault.connect(deployer).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("0.25"), ethers.parseEther("1"), ethers.parseEther("10"),
      ethers.parseEther("0.002"), 15
    );
    const ADMIN_ROLE = await govVault.DEFAULT_ADMIN_ROLE();
    const GUARDIAN_ROLE = await govVault.GUARDIAN_ROLE();
    const UNPAUSER_ROLE = await govVault.UNPAUSER_ROLE();
    const TL_ADMIN_ROLE = await timelock.DEFAULT_ADMIN_ROLE();

    await govVault.connect(deployer).grantRole(ADMIN_ROLE, tlAddr);
    await govVault.connect(deployer).renounceRole(ADMIN_ROLE, deployer.address);

    // Deployer holds ZERO roles on Vault and Timelock; admin (timelock) does NOT hold GUARDIAN_ROLE
    expect(await govVault.hasRole(ADMIN_ROLE, deployer.address)).to.equal(false);
    expect(await govVault.hasRole(GUARDIAN_ROLE, deployer.address)).to.equal(false);
    expect(await govVault.hasRole(UNPAUSER_ROLE, deployer.address)).to.equal(false);
    expect(await timelock.hasRole(TL_ADMIN_ROLE, deployer.address)).to.equal(false);
    expect(await govVault.hasRole(GUARDIAN_ROLE, tlAddr)).to.equal(false);
    expect(await govVault.hasRole(ADMIN_ROLE, tlAddr)).to.equal(true);
    expect(await govVault.hasRole(UNPAUSER_ROLE, multisig.address)).to.equal(true);
    expect(await govVault.hasRole(GUARDIAN_ROLE, sepGuardian.address)).to.equal(true);

    // Direct calls to setValidatorSet / configureToken by multisig or deployer MUST revert
    await expect(
      govVault.connect(multisig).setValidatorSet([tv1.address, tv2.address, tv4.address], 2)
    ).to.be.reverted;
    await expect(
      govVault.connect(deployer).configureToken(
        ethers.ZeroAddress, true,
        ethers.parseEther("0.01"), ethers.parseEther("100"), ethers.parseEther("100"), ethers.parseEther("1000"),
        ethers.parseEther("0.002"), 15
      )
    ).to.be.reverted;

    // Schedule validator-set rotation via TimelockController
    const setValData = govVault.interface.encodeFunctionData("setValidatorSet", [
      [tv1.address, tv2.address, tv4.address],
      2,
    ]);
    const salt = ethers.id("ROTATE_VAL_1");
    await expect(
      timelock.connect(multisig).schedule(govVaultAddr, 0, setValData, ethers.ZeroHash, salt, DELAY_48H)
    ).to.emit(timelock, "CallScheduled");

    // Attempting to execute before 48h delay MUST revert!
    await ethers.provider.send("evm_increaseTime", [DELAY_48H - 10]);
    await ethers.provider.send("evm_mine", []);
    await expect(
      timelock.connect(multisig).execute(govVaultAddr, 0, setValData, ethers.ZeroHash, salt)
    ).to.be.reverted;

    // After full 48h delay, execution succeeds and updates validator set!
    await ethers.provider.send("evm_increaseTime", [15]);
    await ethers.provider.send("evm_mine", []);
    await expect(
      timelock.connect(multisig).execute(govVaultAddr, 0, setValData, ethers.ZeroHash, salt)
    )
      .to.emit(timelock, "CallExecuted")
      .and.to.emit(govVault, "ValidatorSetUpdated");
    expect(await govVault.isValidator(tv4.address)).to.equal(true);
    expect(await govVault.isValidator(tv3.address)).to.equal(false);

    // Guardian can pause immediately, CANNOT unpause; multisig (UNPAUSER_ROLE) unpauses immediately without timelock!
    await govVault.connect(sepGuardian).pause();
    expect(await govVault.paused()).to.equal(true);
    await expect(govVault.connect(sepGuardian).unpause()).to.be.reverted;
    await govVault.connect(multisig).unpause();
    expect(await govVault.paused()).to.equal(false);
  });

  it("12. Mainnet ('X') enforces >=3 validators and threshold >=2 on-chain in constructor & setValidatorSet", async function () {
    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    // < 3 validators rejected on Mainnet ('X')
    await expect(
      Vault.deploy(admin.address, guardian.address, admin.address, ethers.toUtf8Bytes("X"), [v1.address], 1)
    ).to.be.revertedWithCustomError(Vault, "InvalidValidatorConfig");
    await expect(
      Vault.deploy(admin.address, guardian.address, admin.address, ethers.toUtf8Bytes("X"), [v1.address, v2.address], 2)
    ).to.be.revertedWithCustomError(Vault, "InvalidValidatorConfig");
    // threshold < 2 rejected on Mainnet ('X')
    await expect(
      Vault.deploy(admin.address, guardian.address, admin.address, ethers.toUtf8Bytes("X"), [v1.address, v2.address, v3.address], 1)
    ).to.be.revertedWithCustomError(Vault, "InvalidValidatorConfig");

    // 3 validators with threshold 2 succeeds
    const xVault = await Vault.deploy(
      admin.address, guardian.address, admin.address, ethers.toUtf8Bytes("X"), [v1.address, v2.address, v3.address], 2
    );
    await xVault.waitForDeployment();

    // setValidatorSet cannot weaken Mainnet ('X') below 3 validators or threshold 2
    await expect(
      xVault.connect(admin).setValidatorSet([v1.address, v2.address], 2)
    ).to.be.revertedWithCustomError(xVault, "InvalidValidatorConfig");
    await expect(
      xVault.connect(admin).setValidatorSet([v1.address, v2.address, v3.address], 1)
    ).to.be.revertedWithCustomError(xVault, "InvalidValidatorConfig");
  });

  it("13. Tightened fee check: fee == quote passes, fee < quote passes, fee > quote reverts, minFee > 5% passes at quote", async function () {
    // Fund vault with USDT & BNB
    await usdt.connect(user).approve(await vault.getAddress(), ethers.parseEther("500"));
    await vault.connect(user).depositToken(await usdt.getAddress(), ethers.parseEther("500"), VALID_TESTNET_SIRIUS);
    await vault.connect(user).depositBNB(VALID_TESTNET_SIRIUS, { value: ethers.parseEther("1") });

    const blk = await ethers.provider.getBlock("latest");
    const deadline = BigInt(blk.timestamp + 3600);
    const usdtAddr = await usdt.getAddress();

    // (a) fee == quote ($1 on $100 USDT) passes
    const quote100 = await vault.quoteWithdrawFee(usdtAddr, ethers.parseEther("100"));
    expect(quote100).to.equal(ethers.parseEther("1"));
    const pEq = {
      siriusTxHash: ethers.id("FEE_EQ_QUOTE"),
      token: usdtAddr,
      recipient: user.address,
      amountWei: ethers.parseEther("100"),
      feeWei: quote100,
      deadline,
    };
    await expect(
      vault.withdraw(pEq.siriusTxHash, pEq.token, pEq.recipient, pEq.amountWei, pEq.feeWei, deadline, await signWithdraw([v1, v2], vault, pEq))
    ).to.emit(vault, "Withdrawn");

    // (b) fee < quote ($0.50 on $100 USDT, and 0 fee) passes
    const pLt = {
      siriusTxHash: ethers.id("FEE_LT_QUOTE"),
      token: usdtAddr,
      recipient: user.address,
      amountWei: ethers.parseEther("100"),
      feeWei: ethers.parseEther("0.5"),
      deadline,
    };
    await expect(
      vault.withdraw(pLt.siriusTxHash, pLt.token, pLt.recipient, pLt.amountWei, pLt.feeWei, deadline, await signWithdraw([v1, v2], vault, pLt))
    ).to.emit(vault, "Withdrawn");

    // (c) fee > quote ($2 on $100 USDT — even though $2 < 5% ($5)!) MUST revert with InvalidFee
    const pGt = {
      siriusTxHash: ethers.id("FEE_GT_QUOTE"),
      token: usdtAddr,
      recipient: user.address,
      amountWei: ethers.parseEther("100"),
      feeWei: ethers.parseEther("2"),
      deadline,
    };
    await expect(
      vault.withdraw(pGt.siriusTxHash, pGt.token, pGt.recipient, pGt.amountWei, pGt.feeWei, deadline, await signWithdraw([v1, v2], vault, pGt))
    ).to.be.revertedWithCustomError(vault, "InvalidFee");

    // (d) Small withdrawal where minFee > 5% of amount passes at fee == quote!
    //     0.02 BNB: 5% = 0.001 BNB, minFeeWei = 0.002 BNB (10% > 5%) -> quote = 0.002 BNB MUST pass!
    const smallAmt = ethers.parseEther("0.02");
    const smallQuote = await vault.quoteWithdrawFee(ethers.ZeroAddress, smallAmt);
    expect(smallQuote).to.equal(ethers.parseEther("0.002"));
    const pSmall = {
      siriusTxHash: ethers.id("SMALL_MINFEE_PASS"),
      token: ethers.ZeroAddress,
      recipient: user.address,
      amountWei: smallAmt,
      feeWei: smallQuote,
      deadline,
    };
    await expect(
      vault.withdraw(pSmall.siriusTxHash, pSmall.token, pSmall.recipient, pSmall.amountWei, pSmall.feeWei, deadline, await signWithdraw([v1, v2], vault, pSmall))
    ).to.emit(vault, "Withdrawn");
  });

  it("14. Emergency reduce-only path: RISK_REDUCER_ROLE lowers caps/disables token/removes validator within floor; guardian & non-reducer revert", async function () {
    const signers = await ethers.getSigners();
    const [deployer, multisig, sepGuardian, depositor, , rv1, rv2, rv3, rv4, rv5] = signers;
    const DELAY_48H = 172800;

    const Timelock = await ethers.getContractFactory("BridgeTimelock");
    const timelock = await Timelock.connect(deployer).deploy(DELAY_48H, [multisig.address], [multisig.address], ethers.ZeroAddress);
    await timelock.waitForDeployment();
    const tlAddr = await timelock.getAddress();

    // Mainnet ('X') 3-of-5 launch config
    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const xVault = await Vault.connect(deployer).deploy(
      deployer.address,
      sepGuardian.address,
      multisig.address,
      ethers.toUtf8Bytes("X"),
      [rv1.address, rv2.address, rv3.address, rv4.address, rv5.address],
      3
    );
    await xVault.waitForDeployment();

    await xVault.connect(deployer).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("5"), ethers.parseEther("25"),
      ethers.parseEther("0.002"), 15
    );
    const ADMIN_ROLE = await xVault.DEFAULT_ADMIN_ROLE();
    const RISK_REDUCER_ROLE = await xVault.RISK_REDUCER_ROLE();
    await xVault.connect(deployer).grantRole(ADMIN_ROLE, tlAddr);
    await xVault.connect(deployer).renounceRole(ADMIN_ROLE, deployer.address);

    // Role invariants: only multisig holds RISK_REDUCER_ROLE; role admin is DEFAULT_ADMIN_ROLE (Timelock)
    expect(await xVault.hasRole(RISK_REDUCER_ROLE, multisig.address)).to.equal(true);
    expect(await xVault.hasRole(RISK_REDUCER_ROLE, sepGuardian.address)).to.equal(false);
    expect(await xVault.hasRole(RISK_REDUCER_ROLE, deployer.address)).to.equal(false);
    expect(await xVault.hasRole(RISK_REDUCER_ROLE, tlAddr)).to.equal(false);
    expect(await xVault.getRoleAdmin(RISK_REDUCER_ROLE)).to.equal(ADMIN_ROLE);

    // Guardian & non-reducer CANNOT call any reduce-only function
    await expect(
      xVault.connect(sepGuardian).emergencyLowerCaps(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("2"))
    ).to.be.reverted;
    await expect(
      xVault.connect(depositor).emergencyLowerCaps(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("2"))
    ).to.be.reverted;
    await expect(xVault.connect(sepGuardian).emergencyDisableToken(ethers.ZeroAddress)).to.be.reverted;
    await expect(xVault.connect(sepGuardian).emergencyRemoveValidator(rv5.address)).to.be.reverted;

    // Reducer CAN lower caps monotonically
    await expect(
      xVault.connect(multisig).emergencyLowerCaps(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("2"))
    )
      .to.emit(xVault, "EmergencyCapsLowered")
      .withArgs(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("2"), ethers.parseEther("25"));

    // Reducer CANNOT raise caps (single or daily) or set daily < single
    await expect(
      xVault.connect(multisig).emergencyLowerCaps(ethers.ZeroAddress, ethers.parseEther("0.6"), ethers.parseEther("2"))
    ).to.be.revertedWithCustomError(xVault, "InvalidTokenConfig");
    await expect(
      xVault.connect(multisig).emergencyLowerCaps(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("3"))
    ).to.be.revertedWithCustomError(xVault, "InvalidTokenConfig");
    await expect(
      xVault.connect(multisig).emergencyLowerCaps(ethers.ZeroAddress, ethers.parseEther("0.5"), ethers.parseEther("0.4"))
    ).to.be.revertedWithCustomError(xVault, "InvalidTokenConfig");

    // Deposit BNB and sign an in-flight 3-of-5 withdrawal using [rv1, rv2, rv3]
    await xVault.connect(depositor).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("1") });
    const blk = await ethers.provider.getBlock("latest");
    const deadline = BigInt(blk.timestamp + 3600);
    const p = {
      siriusTxHash: ethers.id("EMERGENCY_REMOVE_SIG_TEST"),
      token: ethers.ZeroAddress,
      recipient: depositor.address,
      amountWei: ethers.parseEther("0.2"),
      feeWei: ethers.parseEther("0.002"),
      deadline,
    };
    const inflightSigs = await signWithdraw([rv1, rv2, rv3], xVault, p);

    // Emergency remove rv2 (middle element -> exercises swap-and-pop): 5 -> 4 validators, threshold stays 3
    await expect(xVault.connect(multisig).emergencyRemoveValidator(rv2.address))
      .to.emit(xVault, "EmergencyValidatorRemoved")
      .withArgs(rv2.address)
      .and.to.emit(xVault, "ValidatorSetUpdated");

    expect(await xVault.isValidator(rv2.address)).to.equal(false);
    expect(await xVault.validatorCount()).to.equal(4n);
    expect(await xVault.validatorThreshold()).to.equal(3n);
    const listAfter1 = await xVault.getValidators();
    expect(listAfter1.length).to.equal(4);
    expect(listAfter1).to.not.include(rv2.address);
    for (const addr of listAfter1) {
      expect(await xVault.isValidator(addr)).to.equal(true);
    }

    // In-flight signature bundle containing removed validator rv2 MUST revert!
    await expect(
      xVault.withdraw(p.siriusTxHash, p.token, p.recipient, p.amountWei, p.feeWei, deadline, inflightSigs)
    ).to.be.revertedWithCustomError(xVault, "InvalidOrDuplicateSigner");

    // Fresh 3-of-4 bundle from remaining validators [rv1, rv3, rv4] succeeds!
    const freshSigs = await signWithdraw([rv1, rv3, rv4], xVault, p);
    await expect(
      xVault.withdraw(p.siriusTxHash, p.token, p.recipient, p.amountWei, p.feeWei, deadline, freshSigs)
    ).to.emit(xVault, "Withdrawn");

    // Remove a 2nd validator (4 -> 3 validators, threshold still 3) succeeds
    await xVault.connect(multisig).emergencyRemoveValidator(rv5.address);
    expect(await xVault.validatorCount()).to.equal(3n);

    // Attempting to remove a 3rd validator (would drop to 2 < threshold 3 and < Mainnet floor 3) MUST revert!
    await expect(
      xVault.connect(multisig).emergencyRemoveValidator(rv4.address)
    ).to.be.revertedWithCustomError(xVault, "InvalidValidatorConfig");

    // Emergency disable token blocks deposits immediately, and reducer CANNOT re-enable without Timelock
    await expect(xVault.connect(multisig).emergencyDisableToken(ethers.ZeroAddress))
      .to.emit(xVault, "EmergencyTokenDisabled")
      .withArgs(ethers.ZeroAddress);
    await expect(
      xVault.connect(depositor).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.1") })
    ).to.be.revertedWithCustomError(xVault, "TokenNotEnabled");
    await expect(
      xVault.connect(multisig).configureToken(
        ethers.ZeroAddress, true,
        ethers.parseEther("0.01"), ethers.parseEther("0.5"), ethers.parseEther("2"), ethers.parseEther("25"),
        ethers.parseEther("0.002"), 15
      )
    ).to.be.reverted;
  });

  it("15. Item A: On-chain maxTotalDepositWei TVL ceiling, dust, fee-on-transfer, withdrawals freeing room, reducer vs Timelock, and CREATE2 partial sweep", async function () {
    const [deployer, multisig, sepGuardian, depositor, , tv1, tv2, tv3] = await ethers.getSigners();
    const DELAY = 172800;

    const Timelock = await ethers.getContractFactory("BridgeTimelock");
    const timelock = await Timelock.connect(deployer).deploy(DELAY, [multisig.address], [multisig.address], ethers.ZeroAddress);
    await timelock.waitForDeployment();
    const tlAddr = await timelock.getAddress();

    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const capVault = await Vault.connect(deployer).deploy(
      deployer.address, sepGuardian.address, multisig.address,
      ethers.toUtf8Bytes("X"), [tv1.address, tv2.address, tv3.address], 2
    );
    await capVault.waitForDeployment();
    const capVaultAddr = await capVault.getAddress();

    const Factory = await ethers.getContractFactory("DepositForwarderFactory");
    const capFactory = await Factory.deploy(capVaultAddr);
    await capFactory.waitForDeployment();

    // (a) maxTotalDepositWei == 0 on enabled token MUST revert (no "unlimited")
    await expect(
      capVault.connect(deployer).configureToken(
        ethers.ZeroAddress, true,
        ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("2"), 0,
        ethers.parseEther("0.002"), 15
      )
    ).to.be.revertedWithCustomError(capVault, "InvalidTokenConfig");

    // Configure BNB cap = 1.0 BNB and feeToken cap = 100 tokens, then hand off admin to Timelock
    await capVault.connect(deployer).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("2"), ethers.parseEther("1"),
      ethers.parseEther("0.002"), 15
    );
    await capVault.connect(deployer).configureToken(
      await feeToken.getAddress(), true,
      ethers.parseEther("10"), ethers.parseEther("100"), ethers.parseEther("200"), ethers.parseEther("100"),
      ethers.parseEther("1"), 15
    );
    const ADMIN_ROLE = await capVault.DEFAULT_ADMIN_ROLE();
    await capVault.connect(deployer).grantRole(ADMIN_ROLE, tlAddr);
    await capVault.connect(deployer).renounceRole(ADMIN_ROLE, deployer.address);

    // (b) Direct depositBNB 1 quantized unit (1e12 wei) above cap MUST revert (bypassing relayer fails on-chain!)
    await expect(
      capVault.connect(depositor).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("1") + SCALE })
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");

    // (c) Deposit at exact cap + sub-1e12 dust passes (dust refunded, quantized backing == 1.0 BNB == cap)
    await expect(
      capVault.connect(depositor).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("1") + 777_777n })
    ).to.emit(capVault, "Deposited");

    // (d) Now vault is at cap -> even minimum deposit reverts with TotalDepositCapExceeded
    await expect(
      capVault.connect(depositor).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.01") })
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");

    // (e) Withdrawal of 0.4 BNB frees up 0.4 BNB of TVL room -> new 0.4 BNB deposit passes, 0.400001 reverts!
    const blk = await ethers.provider.getBlock("latest");
    const deadline = BigInt(blk.timestamp + 3600);
    const wParams = {
      siriusTxHash: ethers.id("CAP_FREE_ROOM_1"),
      token: ethers.ZeroAddress,
      recipient: depositor.address,
      amountWei: ethers.parseEther("0.4"),
      feeWei: ethers.parseEther("0.002"),
      deadline,
    };
    await capVault.withdraw(
      wParams.siriusTxHash, wParams.token, wParams.recipient, wParams.amountWei, wParams.feeWei, deadline,
      await signWithdraw([tv1, tv2], capVault, wParams)
    );
    await expect(
      capVault.connect(depositor).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.4") + SCALE })
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");

    // (f) CREATE2 Forwarder case: user sends 0.6 BNB (> 0.4 BNB headroom) -> full sweep reverts, partial sweep succeeds!
    const fwdAddr = await capFactory.computeAddress(VALID_MAINNET_SIRIUS);
    await depositor.sendTransaction({ to: fwdAddr, value: ethers.parseEther("0.6") });
    await expect(capFactory.deployAndSweepBNB(VALID_MAINNET_SIRIUS))
      .to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");
    // Funds still sit safely at fwdAddr! Partial sweep of 0.4 BNB succeeds and fills headroom cleanly:
    expect(await ethers.provider.getBalance(fwdAddr)).to.equal(ethers.parseEther("0.6"));
    await expect(capFactory.deployAndSweepBNBAmount(VALID_MAINNET_SIRIUS, ethers.parseEther("0.4")))
      .to.emit(capVault, "Deposited");
    expect(await ethers.provider.getBalance(fwdAddr)).to.equal(ethers.parseEther("0.2"));

    // (g) Fee-on-transfer token (1% tax): sending 100 gives 99 (passes <= 100); next 11 gives 10.89 (>= min 10) -> 109.89 > 100 reverts!
    await feeToken.mint(depositor.address, ethers.parseEther("500"));
    await feeToken.connect(depositor).approve(capVaultAddr, ethers.parseEther("500"));
    await expect(
      capVault.connect(depositor).depositToken(await feeToken.getAddress(), ethers.parseEther("100"), VALID_MAINNET_SIRIUS)
    ).to.emit(capVault, "Deposited");
    await expect(
      capVault.connect(depositor).depositToken(await feeToken.getAddress(), ethers.parseEther("11"), VALID_MAINNET_SIRIUS)
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");

    // (h) RISK_REDUCER_ROLE can lower maxTotalDepositWei, CANNOT raise; guardian reverts
    await expect(capVault.connect(sepGuardian).emergencyLowerTotalDepositCap(ethers.ZeroAddress, ethers.parseEther("0.5")))
      .to.be.reverted;
    await expect(capVault.connect(multisig).emergencyLowerTotalDepositCap(ethers.ZeroAddress, ethers.parseEther("2")))
      .to.be.revertedWithCustomError(capVault, "InvalidTokenConfig");
    await expect(capVault.connect(multisig).emergencyLowerTotalDepositCap(ethers.ZeroAddress, ethers.parseEther("0.8")))
      .to.emit(capVault, "EmergencyCapsLowered")
      .withArgs(ethers.ZeroAddress, ethers.parseEther("1"), ethers.parseEther("2"), ethers.parseEther("0.8"));

    // (i) Raising cap works ONLY via BridgeTimelock (schedule -> wait 48h -> execute), then remaining 0.2 BNB in forwarder sweeps!
    const raiseData = capVault.interface.encodeFunctionData("configureToken", [
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("2"), ethers.parseEther("2"),
      ethers.parseEther("0.002"), 15,
    ]);
    const salt = ethers.id("RAISE_TVL_CAP");
    await timelock.connect(multisig).schedule(capVaultAddr, 0, raiseData, ethers.ZeroHash, salt, DELAY);
    await expect(timelock.connect(multisig).execute(capVaultAddr, 0, raiseData, ethers.ZeroHash, salt)).to.be.reverted;
    await ethers.provider.send("evm_increaseTime", [DELAY + 5]);
    await ethers.provider.send("evm_mine", []);
    await timelock.connect(multisig).execute(capVaultAddr, 0, raiseData, ethers.ZeroHash, salt);
    await expect(capFactory.deployAndSweepBNB(VALID_MAINNET_SIRIUS)).to.emit(capVault, "Deposited");
    expect(await ethers.provider.getBalance(fwdAddr)).to.equal(0n);
  });

  it("16. Refuses TestSafeMultisig on BSC Mainnet (chain 56 / prefix X) in backend & deploy guard", async function () {
    const bridgeQuorum = require("../../../dashboard/bsc_bridge_quorum");
    const TestSafe = await ethers.getContractFactory("TestSafeMultisig");
    const testSafe = await TestSafe.deploy([admin.address, guardian.address, v1.address], 2);
    await testSafe.waitForDeployment();
    const testSafeAddr = await testSafe.getAddress();

    expect(await testSafe.isTestMultisig()).to.equal(true);
    expect(await testSafe.getThreshold()).to.equal(2n);

    // Backend guard MUST reject TestSafeMultisig on Mainnet (chain 56 / prefix X), while allowing it on Testnet
    let rejected = false;
    try {
      await bridgeQuorum.assertAdminNotTestMultisigOnMainnet(testSafeAddr, ethers.provider, true);
    } catch (err) {
      rejected = String(err.message || "").includes("TestSafeMultisig");
    }
    expect(rejected).to.equal(true);
    const okTestnet = await bridgeQuorum.assertAdminNotTestMultisigOnMainnet(testSafeAddr, ethers.provider, false);
    expect(okTestnet.ok).to.equal(true);

    // Non-TestSafe contract (e.g. MockUSDT) does not revert as TestSafeMultisig
    const okNonTest = await bridgeQuorum.assertAdminNotTestMultisigOnMainnet(await usdt.getAddress(), ethers.provider, true);
    expect(okNonTest.ok).to.equal(true);
  });

  it("17. Cap griefing immunity: forced BNB (selfdestruct) & direct ERC-20 transfer at full cap do NOT block honest deposits", async function () {
    const [deployer, multisig, sepGuardian, attacker, honestUser, tv1, tv2, tv3] = await ethers.getSigners();
    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const capVault = await Vault.connect(deployer).deploy(
      deployer.address, sepGuardian.address, multisig.address,
      ethers.toUtf8Bytes("X"), [tv1.address, tv2.address, tv3.address], 2
    );
    await capVault.waitForDeployment();
    const capVaultAddr = await capVault.getAddress();
    const usdtAddr = await usdt.getAddress();

    // Configure BNB cap = 1.0 BNB and USDT cap = 100 USDT
    await capVault.connect(deployer).configureToken(
      ethers.ZeroAddress, true,
      ethers.parseEther("0.01"), ethers.parseEther("1"), ethers.parseEther("2"), ethers.parseEther("1"),
      ethers.parseEther("0.002"), 15
    );
    await capVault.connect(deployer).configureToken(
      usdtAddr, true,
      ethers.parseEther("10"), ethers.parseEther("100"), ethers.parseEther("200"), ethers.parseEther("100"),
      ethers.parseEther("1"), 15
    );

    // (a) Attacker force-sends the ENTIRE 1.0 BNB cap via selfdestruct AND transfers 100 USDT directly!
    const ForceSender = await ethers.getContractFactory("MockForceSender");
    await ForceSender.connect(attacker).deploy(capVaultAddr, { value: ethers.parseEther("1") });
    await usdt.mint(attacker.address, ethers.parseEther("100"));
    await usdt.connect(attacker).transfer(capVaultAddr, ethers.parseEther("100"));

    // Raw vault balance is now 1.0 BNB & 100 USDT, yet outstandingDepositedWei is STILL 0!
    expect(await ethers.provider.getBalance(capVaultAddr)).to.equal(ethers.parseEther("1"));
    expect(await usdt.balanceOf(capVaultAddr)).to.equal(ethers.parseEther("100"));
    expect(await capVault.outstandingDepositedWei(ethers.ZeroAddress)).to.equal(0n);
    expect(await capVault.outstandingDepositedWei(usdtAddr)).to.equal(0n);

    // (b) Honest deposits STILL SUCCEED right up to the exact cap (1.0 BNB & 100 USDT)!
    await expect(
      capVault.connect(honestUser).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("1") })
    ).to.emit(capVault, "Deposited");
    await usdt.mint(honestUser.address, ethers.parseEther("200"));
    await usdt.connect(honestUser).approve(capVaultAddr, ethers.parseEther("200"));
    await expect(
      capVault.connect(honestUser).depositToken(usdtAddr, ethers.parseEther("100"), VALID_MAINNET_SIRIUS)
    ).to.emit(capVault, "Deposited");

    // (c) Direct depositBNB & depositToken above the cap STILL REVERT with TotalDepositCapExceeded!
    await expect(
      capVault.connect(honestUser).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.01") })
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");
    await expect(
      capVault.connect(honestUser).depositToken(usdtAddr, ethers.parseEther("10"), VALID_MAINNET_SIRIUS)
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");

    // (d) Withdrawal of 0.4 BNB frees up exact 0.4 BNB room (even though forced 1.0 BNB surplus is still in vault!)
    const blk = await ethers.provider.getBlock("latest");
    const deadline = BigInt(blk.timestamp + 3600);
    const wParams = {
      siriusTxHash: ethers.id("GRIEF_FREE_ROOM"),
      token: ethers.ZeroAddress,
      recipient: honestUser.address,
      amountWei: ethers.parseEther("0.4"),
      feeWei: ethers.parseEther("0.002"),
      deadline,
    };
    await capVault.withdraw(
      wParams.siriusTxHash, wParams.token, wParams.recipient, wParams.amountWei, wParams.feeWei, deadline,
      await signWithdraw([tv1, tv2], capVault, wParams)
    );
    expect(await capVault.outstandingDepositedWei(ethers.ZeroAddress)).to.equal(ethers.parseEther("0.6"));
    await expect(
      capVault.connect(honestUser).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.4") })
    ).to.emit(capVault, "Deposited");
    await expect(
      capVault.connect(honestUser).depositBNB(VALID_MAINNET_SIRIUS, { value: ethers.parseEther("0.01") })
    ).to.be.revertedWithCustomError(capVault, "TotalDepositCapExceeded");

    // (e) Reducer can still lower cap monotonically and cannot raise
    await expect(
      capVault.connect(multisig).emergencyLowerTotalDepositCap(ethers.ZeroAddress, ethers.parseEther("0.5"))
    ).to.emit(capVault, "EmergencyCapsLowered");
    await expect(
      capVault.connect(multisig).emergencyLowerTotalDepositCap(ethers.ZeroAddress, ethers.parseEther("2"))
    ).to.be.revertedWithCustomError(capVault, "InvalidTokenConfig");
  });

  it("25. rc-1.1 B-1(d): processedWithdrawals prevents double payment when both an old proof and a re-signed fresh-deadline proof exist", async function () {
    const depAmt = ethers.parseEther("100");
    await usdt.connect(user).approve(await vault.getAddress(), depAmt);
    await vault.connect(user).depositToken(await usdt.getAddress(), depAmt, VALID_TESTNET_SIRIUS);

    const latestBlock = await ethers.provider.getBlock("latest");
    const usdtAddr = await usdt.getAddress();
    const withdrawAmt = ethers.parseEther("20");
    const feeWei = await vault.quoteWithdrawFee(usdtAddr, withdrawAmt);

    // Case 1: Old proof executes first -> fresh re-signed proof for the same siriusTxHash MUST revert
    const hash1 = ethers.id("SIRIUS_RESIGN_DOUBLE_PAY_1");
    const oldDeadline1 = BigInt(latestBlock.timestamp + 1800);
    const newDeadline1 = BigInt(latestBlock.timestamp + 5400);
    const oldProof1 = { siriusTxHash: hash1, token: usdtAddr, recipient: user.address, amountWei: withdrawAmt, feeWei, deadline: oldDeadline1 };
    const newProof1 = { siriusTxHash: hash1, token: usdtAddr, recipient: user.address, amountWei: withdrawAmt, feeWei, deadline: newDeadline1 };
    const oldSigs1 = await signWithdraw([v1, v2], vault, oldProof1);
    const newSigs1 = await signWithdraw([v2, v3], vault, newProof1);

    const balBefore1 = await usdt.balanceOf(user.address);
    await expect(
      vault.connect(relayer).withdraw(hash1, usdtAddr, user.address, withdrawAmt, feeWei, oldDeadline1, oldSigs1)
    ).to.emit(vault, "Withdrawn");
    expect(await vault.processedWithdrawals(hash1)).to.equal(true);
    expect((await usdt.balanceOf(user.address)) - balBefore1).to.equal(withdrawAmt - feeWei);

    await expect(
      vault.connect(user).withdraw(hash1, usdtAddr, user.address, withdrawAmt, feeWei, newDeadline1, newSigs1)
    ).to.be.revertedWithCustomError(vault, "WithdrawalAlreadyProcessed");
    expect((await usdt.balanceOf(user.address)) - balBefore1).to.equal(withdrawAmt - feeWei);

    // Case 2: Fresh re-signed proof executes first -> old still-valid proof for the same siriusTxHash MUST revert
    const hash2 = ethers.id("SIRIUS_RESIGN_DOUBLE_PAY_2");
    const oldDeadline2 = BigInt(latestBlock.timestamp + 1800);
    const newDeadline2 = BigInt(latestBlock.timestamp + 5400);
    const oldProof2 = { siriusTxHash: hash2, token: usdtAddr, recipient: user.address, amountWei: withdrawAmt, feeWei, deadline: oldDeadline2 };
    const newProof2 = { siriusTxHash: hash2, token: usdtAddr, recipient: user.address, amountWei: withdrawAmt, feeWei, deadline: newDeadline2 };
    const oldSigs2 = await signWithdraw([v1, v3], vault, oldProof2);
    const newSigs2 = await signWithdraw([v1, v2], vault, newProof2);

    const balBefore2 = await usdt.balanceOf(user.address);
    await expect(
      vault.connect(relayer).withdraw(hash2, usdtAddr, user.address, withdrawAmt, feeWei, newDeadline2, newSigs2)
    ).to.emit(vault, "Withdrawn");
    expect(await vault.processedWithdrawals(hash2)).to.equal(true);
    expect((await usdt.balanceOf(user.address)) - balBefore2).to.equal(withdrawAmt - feeWei);

    await expect(
      vault.connect(user).withdraw(hash2, usdtAddr, user.address, withdrawAmt, feeWei, oldDeadline2, oldSigs2)
    ).to.be.revertedWithCustomError(vault, "WithdrawalAlreadyProcessed");
    expect((await usdt.balanceOf(user.address)) - balBefore2).to.equal(withdrawAmt - feeWei);
  });

  it("26. rc-13 (Astra M-01): on-chain NIST FIPS-202 SHA3-256 checksum rejects invalid-checksum & spoofed-netbyte Sirius addresses on Vault and Factory", async function () {
    // 1. Valid Testnet addresses pass on both Vault and Factory
    const validTestnet2 = "VC46DFR25R5EWJWR32E4TFOYC57VXFNPKAASJTLV";
    const fwdAddr = await factory.computeAddress(validTestnet2);
    expect(fwdAddr).to.match(/^0x[0-9a-fA-F]{40}$/);
    const txOk = await vault.connect(user).depositBNB(validTestnet2, { value: ethers.parseEther("0.05") });
    await expect(txOk).to.emit(vault, "Deposited");

    // 2. Single-character checksum flip (E -> F at char 40) MUST revert on Vault (BNB + USDT) AND Factory
    const flippedChecksum = "VB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F5WLG4XF";
    await expect(
      vault.connect(user).depositBNB(flippedChecksum, { value: ethers.parseEther("0.05") })
    ).to.be.revertedWithCustomError(vault, "InvalidSiriusAddress");
    await usdt.connect(user).approve(await vault.getAddress(), ethers.parseEther("20"));
    await expect(
      vault.connect(user).depositToken(await usdt.getAddress(), ethers.parseEther("20"), flippedChecksum)
    ).to.be.revertedWithCustomError(vault, "InvalidSiriusAddress");
    await expect(factory.computeAddress(flippedChecksum)).to.be.revertedWithCustomError(factory, "InvalidSiriusAddress");
    await expect(factory.deployForwarder(flippedChecksum)).to.be.revertedWithCustomError(factory, "InvalidSiriusAddress");

    // 3. All-A Base32 string starting with 'V' MUST revert
    const allATestnet = "VAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await expect(
      vault.connect(user).depositBNB(allATestnet, { value: ethers.parseEther("0.05") })
    ).to.be.revertedWithCustomError(vault, "InvalidSiriusAddress");
    await expect(factory.computeAddress(allATestnet)).to.be.revertedWithCustomError(factory, "InvalidSiriusAddress");

    // 4. Spoofed network byte 0xA9 (starts with 'V' in Base32 because top 5 bits are 10101, but byte0=0xA9 != 0xA8!)
    //    Even with a valid NIST SHA3-256 checksum over 0xA9 + payload, exact network byte check MUST reject it!
    const crypto = require("crypto");
    const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const encodeB32 = (buf25) => {
      let bits = 0, val = 0, out = "";
      for (const byte of buf25) {
        val = (val << 8) | byte;
        bits += 8;
        while (bits >= 5) {
          out += B32[(val >>> (bits - 5)) & 31];
          bits -= 5;
        }
      }
      return out;
    };
    const spoofBody = Buffer.alloc(21, 0x11);
    spoofBody[0] = 0xa9; // starts with 'V', NOT 0xA8!
    const spoofCsum = crypto.createHash("sha3-256").update(spoofBody).digest().subarray(0, 4);
    const spoofAddr = encodeB32(Buffer.concat([spoofBody, spoofCsum]));
    expect(spoofAddr[0]).to.equal("V");
    await expect(
      vault.connect(user).depositBNB(spoofAddr, { value: ethers.parseEther("0.05") })
    ).to.be.revertedWithCustomError(vault, "InvalidSiriusAddress");
    await expect(factory.computeAddress(spoofAddr)).to.be.revertedWithCustomError(factory, "InvalidSiriusAddress");

    // 5. EVM Keccak-256 forged checksum (wrong hash family!) MUST revert (proves NIST SHA3-256, NOT Keccak-256!)
    const kecBody = Buffer.alloc(21, 0x22);
    kecBody[0] = 0xa8;
    const kecCsum = Buffer.from(ethers.keccak256(kecBody).slice(2, 10), "hex");
    const kecAddr = encodeB32(Buffer.concat([kecBody, kecCsum]));
    await expect(
      vault.connect(user).depositBNB(kecAddr, { value: ethers.parseEther("0.05") })
    ).to.be.revertedWithCustomError(vault, "InvalidSiriusAddress");

    // 6. Mainnet vault ('X' / 0xB8): valid SDK Mainnet addresses pass, invalid checksums revert
    const Vault = await ethers.getContractFactory("SiriusBridgeVault");
    const Factory = await ethers.getContractFactory("DepositForwarderFactory");
    const mainVault = await Vault.deploy(
      admin.address,
      guardian.address,
      admin.address,
      ethers.toUtf8Bytes("X"),
      [v1.address, v2.address, v3.address],
      2
    );
    await mainVault.connect(admin).configureToken(
      ethers.ZeroAddress,
      true,
      ethers.parseEther("0.01"),
      ethers.parseEther("0.05"),
      ethers.parseEther("0.1"),
      ethers.parseEther("0.1"),
      ethers.parseEther("0.002"),
      15
    );
    const mainFactory = await Factory.deploy(await mainVault.getAddress());
    const validMainnet2 = "XARW26ZW24WKHUHWIX4YA4OZGTD2LJILR54ZH3I4";
    expect(await mainFactory.computeAddress(validMainnet2)).to.match(/^0x[0-9a-fA-F]{40}$/);
    await expect(
      mainVault.connect(user).depositBNB(validMainnet2, { value: ethers.parseEther("0.02") })
    ).to.emit(mainVault, "Deposited");
    // Invalid Mainnet checksum reverts
    await expect(
      mainVault.connect(user).depositBNB("XAOWUS66CI4S4FOUHCG3XPJZYWRQMW6KGJNLFXNG", { value: ethers.parseEther("0.02") })
    ).to.be.revertedWithCustomError(mainVault, "InvalidSiriusAddress");
    await expect(
      mainFactory.computeAddress("XAOWUS66CI4S4FOUHCG3XPJZYWRQMW6KGJNLFXNG")
    ).to.be.revertedWithCustomError(mainFactory, "InvalidSiriusAddress");

    // 7. Verify deployed bytecode sizes stay well under EIP-170 24,576-byte limit
    const vaultCodeBytes = (await ethers.provider.getCode(await mainVault.getAddress())).length / 2 - 1;
    const factoryCodeBytes = (await ethers.provider.getCode(await mainFactory.getAddress())).length / 2 - 1;
    expect(vaultCodeBytes).to.be.lessThan(24576);
    expect(factoryCodeBytes).to.be.lessThan(24576);
  });
});
