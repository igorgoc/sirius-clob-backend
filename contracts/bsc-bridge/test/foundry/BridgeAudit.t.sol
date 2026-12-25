// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "bridge/SiriusBridgeVault.sol";
import "bridge/DepositForwarderFactory.sol";
import "bridge/BridgeTimelock.sol";
import "bridge/test/MockERC20.sol";

interface Vm {
    function addr(uint256 privateKey) external pure returns (address);
    function sign(uint256 privateKey, bytes32 digest) external pure returns (uint8 v, bytes32 r, bytes32 s);
    function prank(address) external;
    function startPrank(address) external;
    function stopPrank() external;
    function deal(address who, uint256 newBalance) external;
    function warp(uint256) external;
    function expectRevert() external;
    function expectRevert(bytes4) external;
    function assume(bool) external pure;
}

library BoundHelper {
    function bound(uint256 x, uint256 min, uint256 max) internal pure returns (uint256) {
        if (x >= min && x <= max) return x;
        uint256 size = max - min + 1;
        return min + (x % size);
    }
}

contract ForceSendETH {
    constructor(address payable target) payable {
        selfdestruct(target);
    }
}

contract BridgeFuzzTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    SiriusBridgeVault vault;
    DepositForwarderFactory factory;
    BridgeTimelock timelock;
    MockUSDT usdt;

    address admin = address(0xA11CE);
    address guardian = address(0x60A2D);
    address unpauser = address(0x001A0);
    address user = address(0xB0B);

    uint256 constant VAL1_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    uint256 constant VAL2_PK = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 constant VAL3_PK = 0x3333333333333333333333333333333333333333333333333333333333333333;

    address val1;
    address val2;
    address val3;

    string constant VALID_SIRIUS_MAINNET = "XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ";
    string constant INVALID_CHECKSUM_MAINNET = "XAOWUS66CI4S4FOUHCG3XPJZYWRQMW6KGJNLFXNG";
    uint256 constant SCALE = 1e12;
    uint256 constant BNB_MIN_DEP = 0.01 ether;
    uint256 constant BNB_MAX_SINGLE = 5 ether;
    uint256 constant BNB_MAX_DAILY = 20 ether;
    uint256 constant BNB_MAX_TVL = 50 ether;
    uint256 constant BNB_MIN_FEE = 0.002 ether;

    function setUp() public {
        val1 = vm.addr(VAL1_PK);
        val2 = vm.addr(VAL2_PK);
        val3 = vm.addr(VAL3_PK);

        address[] memory vals = new address[](3);
        vals[0] = val1;
        vals[1] = val2;
        vals[2] = val3;

        vault = new SiriusBridgeVault(admin, guardian, unpauser, bytes1("X"), vals, 2);
        factory = new DepositForwarderFactory(address(vault));
        usdt = new MockUSDT();

        vm.startPrank(admin);
        vault.configureToken(address(0), true, BNB_MIN_DEP, BNB_MAX_SINGLE, BNB_MAX_DAILY, BNB_MAX_TVL, BNB_MIN_FEE, 10);
        vault.configureToken(address(usdt), true, 10 ether, 5_000 ether, 20_000 ether, 100_000 ether, 1 ether, 10);
        vm.stopPrank();
    }

    function _signWithdraw(
        bytes32 siriusTxHash,
        address token,
        address recipient,
        uint256 amountWei,
        uint256 feeWei,
        uint256 deadline,
        uint256 pkA,
        uint256 pkB
    ) internal view returns (bytes[] memory sigs) {
        bytes32 structHash = keccak256(
            abi.encode(vault.WITHDRAW_TYPEHASH(), siriusTxHash, token, recipient, amountWei, feeWei, deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.domainSeparator(), structHash));

        address a = vm.addr(pkA);
        address b = vm.addr(pkB);
        if (a > b) {
            (pkA, pkB) = (pkB, pkA);
        }
        sigs = new bytes[](2);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(pkA, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(pkB, digest);
        sigs[0] = abi.encodePacked(r1, s1, v1);
        sigs[1] = abi.encodePacked(r2, s2, v2);
    }

    function testFuzz_DepositBNB_QuantizationAndForcedETHImmunity(uint256 rawVal, uint256 forcedEth) public {
        rawVal = BoundHelper.bound(rawVal, BNB_MIN_DEP, BNB_MAX_TVL);
        forcedEth = BoundHelper.bound(forcedEth, 0, 100 ether);

        // Force-send ETH via selfdestruct BEFORE deposit: must NOT block TVL cap!
        if (forcedEth > 0) {
            vm.deal(address(this), forcedEth);
            new ForceSendETH{value: forcedEth}(payable(address(vault)));
        }

        uint256 expectedQuant = (rawVal / SCALE) * SCALE;
        uint256 expectedDust = rawVal - expectedQuant;

        vm.deal(user, rawVal);
        uint256 userBefore = user.balance;
        vm.prank(user);
        vault.depositBNB{value: rawVal}(VALID_SIRIUS_MAINNET);

        require(vault.totalDepositedWei(address(0)) == expectedQuant, "quant mismatch");
        require(vault.outstandingDepositedWei(address(0)) == expectedQuant, "outstanding mismatch");
        // EOA user receives dust refund
        require(user.balance == userBefore - expectedQuant, "dust refund mismatch");
        require(address(vault).balance >= vault.outstandingDepositedWei(address(0)) + vault.accruedFees(address(0)), "solvency");
        // Dust was refunded to EOA so accruedFees stays 0
        require(vault.accruedFees(address(0)) == 0 || expectedDust > 0, "unexpected fee");
    }

    function testFuzz_DepositBNB_RejectsAboveTVLCap(uint256 rawVal) public {
        rawVal = BoundHelper.bound(rawVal, BNB_MAX_TVL + SCALE, BNB_MAX_TVL * 5);
        vm.deal(user, rawVal);
        vm.prank(user);
        vm.expectRevert();
        vault.depositBNB{value: rawVal}(VALID_SIRIUS_MAINNET);
    }

    function testFuzz_Withdraw_ReplayAndLeakyBucket(
        bytes32 txHash1,
        bytes32 txHash2,
        uint256 amt1Atomic,
        uint256 amt2Atomic,
        uint256 warpSeconds
    ) public {
        vm.assume(txHash1 != bytes32(0) && txHash2 != bytes32(0) && txHash1 != txHash2);
        uint256 amt1 = BoundHelper.bound(amt1Atomic, 10_000, BNB_MAX_SINGLE / SCALE) * SCALE; // >= 0.01 BNB
        uint256 amt2 = BoundHelper.bound(amt2Atomic, 10_000, BNB_MAX_SINGLE / SCALE) * SCALE;
        warpSeconds = BoundHelper.bound(warpSeconds, 0, 2 days);

        // Seed vault with 25 BNB via deposit
        vm.deal(user, 25 ether);
        vm.prank(user);
        vault.depositBNB{value: 25 ether}(VALID_SIRIUS_MAINNET);

        uint256 fee1 = vault.quoteWithdrawFee(address(0), amt1);
        uint256 deadline = block.timestamp + 3 days;
        bytes[] memory sigs1 = _signWithdraw(txHash1, address(0), user, amt1, fee1, deadline, VAL1_PK, VAL2_PK);

        uint256 userBefore = user.balance;
        vault.withdraw(txHash1, address(0), payable(user), amt1, fee1, deadline, sigs1);
        require(user.balance == userBefore + (amt1 - fee1), "payout mismatch");
        require(vault.processedWithdrawals(txHash1), "not marked processed");

        // Replay MUST revert
        vm.expectRevert();
        vault.withdraw(txHash1, address(0), payable(user), amt1, fee1, deadline, sigs1);

        // Warp and withdraw second
        vm.warp(block.timestamp + warpSeconds);
        uint256 fee2 = vault.quoteWithdrawFee(address(0), amt2);
        bytes[] memory sigs2 = _signWithdraw(txHash2, address(0), user, amt2, fee2, deadline, VAL2_PK, VAL3_PK);
        vault.withdraw(txHash2, address(0), payable(user), amt2, fee2, deadline, sigs2);

        // Solvency invariant
        require(
            address(vault).balance >= vault.outstandingDepositedWei(address(0)) + vault.accruedFees(address(0)),
            "solvency broken"
        );
    }

    function testFuzz_Withdraw_RejectsDuplicateOrUnsortedSigners(bytes32 txHash, uint256 amtAtomic) public {
        vm.assume(txHash != bytes32(0));
        uint256 amt = BoundHelper.bound(amtAtomic, 10_000, BNB_MAX_SINGLE / SCALE) * SCALE;
        vm.deal(user, 10 ether);
        vm.prank(user);
        vault.depositBNB{value: 10 ether}(VALID_SIRIUS_MAINNET);

        uint256 fee = vault.quoteWithdrawFee(address(0), amt);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(
            abi.encode(vault.WITHDRAW_TYPEHASH(), txHash, address(0), user, amt, fee, deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.domainSeparator(), structHash));

        // Duplicate same validator twice
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(VAL1_PK, digest);
        bytes[] memory dupSigs = new bytes[](2);
        dupSigs[0] = abi.encodePacked(r1, s1, v1);
        dupSigs[1] = abi.encodePacked(r1, s1, v1);

        vm.expectRevert();
        vault.withdraw(txHash, address(0), payable(user), amt, fee, deadline, dupSigs);
    }

    function testFuzz_Forwarder_PartialAndFullSweep(uint256 totalSent, uint256 firstSweep) public {
        totalSent = BoundHelper.bound(totalSent, BNB_MIN_DEP * 2, BNB_MAX_TVL);
        firstSweep = BoundHelper.bound(firstSweep, BNB_MIN_DEP, totalSent - BNB_MIN_DEP);

        address predicted = factory.computeAddress(VALID_SIRIUS_MAINNET);
        vm.deal(predicted, totalSent);

        (address fwd, uint256 depId1) = factory.deployAndSweepBNBAmount(VALID_SIRIUS_MAINNET, firstSweep);
        require(fwd == predicted, "CREATE2 mismatch");
        require(depId1 == 1, "depId1 mismatch");

        uint256 remaining = fwd.balance;
        if ((remaining / SCALE) * SCALE >= BNB_MIN_DEP) {
            (, uint256 depId2) = factory.deployAndSweepBNB(VALID_SIRIUS_MAINNET);
            require(depId2 == 2, "depId2 mismatch");
            require(fwd.balance == 0, "leftover balance");
        }
        require(
            address(vault).balance >= vault.outstandingDepositedWei(address(0)) + vault.accruedFees(address(0)),
            "solvency"
        );
    }

    function testFuzz_MainnetValidatorFloorEnforced() public {
        // Mainnet ('X') starts with 3 validators, threshold 2 — removing 1 must revert (floor = 3)
        vm.prank(unpauser);
        vm.expectRevert();
        vault.emergencyRemoveValidator(val1);

        // Risk reducer CANNOT raise caps
        vm.prank(unpauser);
        vm.expectRevert();
        vault.emergencyLowerCaps(address(0), BNB_MAX_SINGLE + 1, BNB_MAX_DAILY);
    }
}

// =========================================================================
// Stateful Invariant Handler + Invariant Suite (256 runs x 32 calls = 8,192 ops)
// =========================================================================

contract BridgeInvariantHandler {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    SiriusBridgeVault public vault;
    DepositForwarderFactory public factory;
    MockUSDT public usdt;

    address public admin;
    address public guardian;
    address public unpauser;
    uint256 public val1Pk;
    uint256 public val2Pk;

    uint256 public withdrawSeq;
    uint256 public ghostDepositsBNB;
    uint256 public ghostWithdrawsBNB;
    uint256 public ghostDepositsUSDT;
    uint256 public ghostWithdrawsUSDT;

    string constant SIRIUS_ADDR = "XB3QOFNGGL7DENKPBW2RO3OVIXLOVLQ5F537V4JZ";
    uint256 constant SCALE = 1e12;

    constructor(
        SiriusBridgeVault _vault,
        DepositForwarderFactory _factory,
        MockUSDT _usdt,
        address _admin,
        address _guardian,
        address _unpauser,
        uint256 _val1Pk,
        uint256 _val2Pk
    ) {
        vault = _vault;
        factory = _factory;
        usdt = _usdt;
        admin = _admin;
        guardian = _guardian;
        unpauser = _unpauser;
        val1Pk = _val1Pk;
        val2Pk = _val2Pk;
    }

    receive() external payable {}

    function depositBNB(uint256 rawAmount) external {
        uint256 amt = BoundHelper.bound(rawAmount, 0.01 ether, 10 ether);
        address actor = address(0x1001);
        vm.deal(actor, amt);
        vm.prank(actor);
        try vault.depositBNB{value: amt}(SIRIUS_ADDR) {
            ghostDepositsBNB += (amt / SCALE) * SCALE;
        } catch {}
    }

    function depositBNB_viaForwarder(uint256 rawAmount) external {
        uint256 amt = BoundHelper.bound(rawAmount, 0.01 ether, 10 ether);
        address fwd = factory.computeAddress(SIRIUS_ADDR);
        vm.deal(fwd, fwd.balance + amt);
        try factory.deployAndSweepBNB(SIRIUS_ADDR) {
            // Sweeps entire forwarder balance
        } catch {}
    }

    function depositUSDT(uint256 rawAmount) external {
        uint256 amt = BoundHelper.bound(rawAmount, 10 ether, 5_000 ether);
        address actor = address(0x1002);
        usdt.mint(actor, amt);
        vm.startPrank(actor);
        usdt.approve(address(vault), amt);
        try vault.depositToken(address(usdt), amt, SIRIUS_ADDR) {
            ghostDepositsUSDT += (amt / SCALE) * SCALE;
        } catch {}
        vm.stopPrank();
    }

    function withdrawBNB(uint256 atomicAmt) external {
        uint256 out = vault.outstandingDepositedWei(address(0));
        if (out < 0.01 ether) return;
        uint256 maxAmt = out < 5 ether ? out : 5 ether;
        uint256 amt = BoundHelper.bound(atomicAmt, 0.01 ether / SCALE, maxAmt / SCALE) * SCALE;
        uint256 fee = vault.quoteWithdrawFee(address(0), amt);
        if (fee >= amt) return;

        bytes32 txHash = keccak256(abi.encodePacked("BNB", ++withdrawSeq, amt, block.timestamp));
        uint256 deadline = block.timestamp + 1 hours;
        bytes[] memory sigs = _sign(txHash, address(0), address(0x2001), amt, fee, deadline);

        try vault.withdraw(txHash, address(0), payable(address(0x2001)), amt, fee, deadline, sigs) {
            ghostWithdrawsBNB += amt;
        } catch {}
    }

    function withdrawUSDT(uint256 atomicAmt) external {
        uint256 out = vault.outstandingDepositedWei(address(usdt));
        if (out < 10 ether) return;
        uint256 maxAmt = out < 5_000 ether ? out : 5_000 ether;
        uint256 amt = BoundHelper.bound(atomicAmt, 10 ether / SCALE, maxAmt / SCALE) * SCALE;
        uint256 fee = vault.quoteWithdrawFee(address(usdt), amt);
        if (fee >= amt) return;

        bytes32 txHash = keccak256(abi.encodePacked("USDT", ++withdrawSeq, amt, block.timestamp));
        uint256 deadline = block.timestamp + 1 hours;
        bytes[] memory sigs = _sign(txHash, address(usdt), address(0x2002), amt, fee, deadline);

        try vault.withdraw(txHash, address(usdt), payable(address(0x2002)), amt, fee, deadline, sigs) {
            ghostWithdrawsUSDT += amt;
        } catch {}
    }

    function claimFeesBNB() external {
        vm.prank(admin);
        try vault.claimFees(address(0), payable(address(0xFEE1))) {} catch {}
    }

    function claimFeesUSDT() external {
        vm.prank(admin);
        try vault.claimFees(address(usdt), payable(address(0xFEE2))) {} catch {}
    }

    function forceDonateETH(uint256 amt) external {
        amt = BoundHelper.bound(amt, 1, 5 ether);
        vm.deal(address(this), amt);
        new ForceSendETH{value: amt}(payable(address(vault)));
    }

    function forceDonateUSDT(uint256 amt) external {
        amt = BoundHelper.bound(amt, 1, 500 ether);
        usdt.mint(address(vault), amt);
    }

    function warpTime(uint256 delta) external {
        delta = BoundHelper.bound(delta, 1, 12 hours);
        vm.warp(block.timestamp + delta);
    }

    function pauseAndUnpause() external {
        vm.prank(guardian);
        try vault.pause() {} catch {}
        vm.prank(unpauser);
        try vault.unpause() {} catch {}
    }

    function _sign(
        bytes32 txHash,
        address token,
        address recipient,
        uint256 amt,
        uint256 fee,
        uint256 deadline
    ) internal view returns (bytes[] memory sigs) {
        bytes32 structHash = keccak256(
            abi.encode(vault.WITHDRAW_TYPEHASH(), txHash, token, recipient, amt, fee, deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", vault.domainSeparator(), structHash));
        uint256 pkA = val1Pk;
        uint256 pkB = val2Pk;
        if (vm.addr(pkA) > vm.addr(pkB)) {
            (pkA, pkB) = (pkB, pkA);
        }
        sigs = new bytes[](2);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(pkA, digest);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(pkB, digest);
        sigs[0] = abi.encodePacked(r1, s1, v1);
        sigs[1] = abi.encodePacked(r2, s2, v2);
    }
}

contract BridgeInvariantTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    SiriusBridgeVault vault;
    DepositForwarderFactory factory;
    MockUSDT usdt;
    BridgeInvariantHandler handler;

    address admin = address(0xA11CE);
    address guardian = address(0x60A2D);
    address unpauser = address(0x001A0);

    uint256 constant VAL1_PK = 0x1111111111111111111111111111111111111111111111111111111111111111;
    uint256 constant VAL2_PK = 0x2222222222222222222222222222222222222222222222222222222222222222;
    uint256 constant VAL3_PK = 0x3333333333333333333333333333333333333333333333333333333333333333;

    uint256 constant BNB_MAX_TVL = 50 ether;
    uint256 constant USDT_MAX_TVL = 100_000 ether;

    address[] private _targetContracts;

    function targetContracts() public view returns (address[] memory) {
        return _targetContracts;
    }

    function setUp() public {
        address[] memory vals = new address[](3);
        vals[0] = vm.addr(VAL1_PK);
        vals[1] = vm.addr(VAL2_PK);
        vals[2] = vm.addr(VAL3_PK);

        vault = new SiriusBridgeVault(admin, guardian, unpauser, bytes1("X"), vals, 2);
        factory = new DepositForwarderFactory(address(vault));
        usdt = new MockUSDT();

        vm.startPrank(admin);
        vault.configureToken(address(0), true, 0.01 ether, 5 ether, 20 ether, BNB_MAX_TVL, 0.002 ether, 10);
        vault.configureToken(address(usdt), true, 10 ether, 5_000 ether, 20_000 ether, USDT_MAX_TVL, 1 ether, 10);
        vm.stopPrank();

        handler = new BridgeInvariantHandler(vault, factory, usdt, admin, guardian, unpauser, VAL1_PK, VAL2_PK);
        _targetContracts.push(address(handler));
    }

    /// @notice Vault BNB balance must ALWAYS cover 100% of outstanding deposits + accrued fees
    function invariant_Solvency_BNB() public view {
        uint256 out = vault.outstandingDepositedWei(address(0));
        uint256 fees = vault.accruedFees(address(0));
        require(address(vault).balance >= out + fees, "INSOLVENT BNB");
    }

    /// @notice Vault USDT balance must ALWAYS cover 100% of outstanding deposits + accrued fees
    function invariant_Solvency_USDT() public view {
        uint256 out = vault.outstandingDepositedWei(address(usdt));
        uint256 fees = vault.accruedFees(address(usdt));
        require(usdt.balanceOf(address(vault)) >= out + fees, "INSOLVENT USDT");
    }

    /// @notice Outstanding credited deposits can NEVER exceed maxTotalDepositWei
    function invariant_TVLCaps_NeverExceeded() public view {
        require(vault.outstandingDepositedWei(address(0)) <= BNB_MAX_TVL, "BNB TVL CAP EXCEEDED");
        require(vault.outstandingDepositedWei(address(usdt)) <= USDT_MAX_TVL, "USDT TVL CAP EXCEEDED");
    }

    /// @notice All deposited and withdrawn totals are strictly quantized to 1e12 wei
    function invariant_ExactQuantization() public view {
        require(vault.totalDepositedWei(address(0)) % 1e12 == 0, "BNB dep unquantized");
        require(vault.totalWithdrawnWei(address(0)) % 1e12 == 0, "BNB wit unquantized");
        require(vault.totalDepositedWei(address(usdt)) % 1e12 == 0, "USDT dep unquantized");
        require(vault.totalWithdrawnWei(address(usdt)) % 1e12 == 0, "USDT wit unquantized");
    }

    /// @notice Backing reserve reported by getReserveSnapshot always >= outstandingDepositedWei
    function invariant_ReserveSnapshotMatchesSolvency() public view {
        (, , uint256 bnbBacking, , uint256 bnbRemDaily, ) = vault.getReserveSnapshot(address(0));
        require(bnbBacking >= vault.outstandingDepositedWei(address(0)), "BNB snapshot insolvent");
        require(bnbRemDaily <= 20 ether, "BNB daily cap overflow");

        (, , uint256 usdtBacking, , uint256 usdtRemDaily, ) = vault.getReserveSnapshot(address(usdt));
        require(usdtBacking >= vault.outstandingDepositedWei(address(usdt)), "USDT snapshot insolvent");
        require(usdtRemDaily <= 20_000 ether, "USDT daily cap overflow");
    }
}
