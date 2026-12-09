// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "@openzeppelin/contracts/access/AccessControl.sol";
import "@openzeppelin/contracts/utils/Pausable.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/**
 * @title SiriusBridgeVault
 * @notice Non-upgradeable, 1:1 backed BSC <-> Sirius L1 Bridge Vault for Native BNB & BEP-20 USDT.
 *
 * Security invariants:
 *  1. Strict token allowlist (native BNB = address(0), plus explicit BEP-20 USDT).
 *  2. Exact 18 -> 6 decimal quantization (1e12 wei = 1 Sirius micro-unit); sub-micro dust is
 *     either refunded (direct deposit) or credited to accruedFees so reserves stay >= supply * 1e12.
 *  3. Withdrawals require M-of-N distinct sorted validator EIP-712 signatures bound to
 *     (chainId, verifyingContract, siriusTxHash, token, recipient, amountWei, feeWei, deadline).
 *  4. On-chain replay protection (processedWithdrawals[siriusTxHash]), per-tx ceilings, and
 *     rolling 24h outflow caps enforced directly in Solidity.
 *  5. Governance & Role Separation:
 *     - DEFAULT_ADMIN_ROLE (held by an OpenZeppelin TimelockController — 48h delay on Mainnet,
 *       300s on Testnet — controlled by a multisig with timelock admin = address(0)) gates
 *       setValidatorSet, configureToken, claimFees, and backing top-ups.
 *       IMPORTANT: DEFAULT_ADMIN_ROLE CAN rotate the validator set and adjust withdrawal caps
 *       after the timelock delay expires; user protection relies on the timelock delay,
 *       multisig governance, and active Watchtower alerting on Timelock/Vault events.
 *     - GUARDIAN_ROLE can ONLY pause() the vault in an emergency.
 *     - UNPAUSER_ROLE (held directly by the multisig) can unpause() without waiting for the
 *       timelock delay once an incident is resolved.
 *     - RISK_REDUCER_ROLE (held directly by the multisig, never the guardian; role admin is
 *       the Timelock) can execute strictly reduce-only emergency actions without delay:
 *       emergencyLowerCaps, emergencyDisableToken, and emergencyRemoveValidator.
 *     - claimFees() can only withdraw explicitly tracked accruedFees, not backing reserves.
 */
contract SiriusBridgeVault is EIP712, AccessControl, Pausable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    bytes32 public constant GUARDIAN_ROLE = keccak256("GUARDIAN_ROLE");
    bytes32 public constant UNPAUSER_ROLE = keccak256("UNPAUSER_ROLE");
    bytes32 public constant RISK_REDUCER_ROLE = keccak256("RISK_REDUCER_ROLE");

    uint256 public constant BSC_TO_SIRIUS_SCALE = 1e12; // 10^(18 - 6)
    uint16 public constant MAX_FEE_BPS = 500; // Hard ceiling: 5.00%
    uint256 public constant MAX_VALIDATORS = 15;

    bytes32 public constant WITHDRAW_TYPEHASH = keccak256(
        "Withdraw(bytes32 siriusTxHash,address token,address recipient,uint256 amountWei,uint256 feeWei,uint256 deadline)"
    );

    struct TokenConfig {
        bool enabled;
        uint256 minDepositWei;
        uint256 maxSingleWithdrawWei;
        uint256 maxDailyWithdrawWei;
        uint256 maxTotalDepositWei;
        uint256 minFeeWei;
        uint16 feeBps;
        uint256 windowStart;
        uint256 windowOutflowWei;
    }

    /// @notice Expected first ASCII character of valid Sirius addresses ('V' = Testnet 2, 'X' = Mainnet)
    bytes1 public immutable siriusAddressPrefix;

    uint256 public depositNonce;
    uint256 public validatorThreshold;
    uint256 public validatorCount;

    mapping(address => bool) public isValidator;
    address[] private _validatorList;

    mapping(address => TokenConfig) public tokenConfigs;
    mapping(bytes32 => bool) public processedWithdrawals;

    mapping(address => uint256) public accruedFees;
    mapping(address => uint256) public totalDepositedWei;
    mapping(address => uint256) public totalWithdrawnWei;

    event Deposited(
        uint256 indexed depositId,
        address indexed token,
        address indexed sender,
        uint256 amountWei,
        uint64 siriusAtomic,
        string siriusAddress
    );

    event Withdrawn(
        bytes32 indexed siriusTxHash,
        address indexed token,
        address indexed recipient,
        uint256 amountWei,
        uint256 feeWei,
        uint256 netPayoutWei,
        address relayer
    );

    event TokenConfigured(
        address indexed token,
        bool enabled,
        uint256 minDepositWei,
        uint256 maxSingleWithdrawWei,
        uint256 maxDailyWithdrawWei,
        uint256 maxTotalDepositWei,
        uint256 minFeeWei,
        uint16 feeBps
    );

    event ValidatorSetUpdated(address[] validators, uint256 threshold);
    event EmergencyCapsLowered(
        address indexed token,
        uint256 maxSingleWithdrawWei,
        uint256 maxDailyWithdrawWei,
        uint256 maxTotalDepositWei
    );
    event EmergencyTokenDisabled(address indexed token);
    event EmergencyValidatorRemoved(address indexed validator);
    event FeesClaimed(address indexed token, address indexed to, uint256 amountWei);
    event BackingToppedUp(address indexed token, address indexed sender, uint256 amountWei);

    error DirectTransferDisabled();
    error InvalidAddress();
    error InvalidSiriusAddress();
    error TokenNotEnabled(address token);
    error AmountBelowMinimum(uint256 amountWei, uint256 minWei);
    error AmountExceedsMaxUint64Atomic();
    error UnquantizedAmount(uint256 amountWei);
    error InvalidFee(uint256 feeWei, uint256 amountWei);
    error WithdrawalAlreadyProcessed(bytes32 siriusTxHash);
    error SignatureExpired(uint256 deadline, uint256 currentTime);
    error InsufficientSignatures(uint256 provided, uint256 required);
    error InvalidOrDuplicateSigner(address recovered);
    error SingleWithdrawCapExceeded(uint256 amountWei, uint256 maxWei);
    error DailyWithdrawCapExceeded(uint256 projectedWei, uint256 dailyCapWei);
    error TotalDepositCapExceeded(uint256 projectedReserveWei, uint256 maxTotalDepositWei);
    error InsufficientBackingReserve(uint256 availableWei, uint256 requestedWei);
    error InvalidValidatorConfig();
    error InvalidTokenConfig();
    error NativeTransferFailed();
    error NothingToClaim();

    constructor(
        address admin,
        address guardian,
        address unpauser,
        bytes1 _siriusAddressPrefix,
        address[] memory initialValidators,
        uint256 initialThreshold
    ) EIP712("SiriusBridgeVault", "1") {
        if (admin == address(0) || guardian == address(0) || unpauser == address(0)) {
            revert InvalidAddress();
        }
        if (_siriusAddressPrefix != bytes1("V") && _siriusAddressPrefix != bytes1("X")) {
            revert InvalidSiriusAddress();
        }
        siriusAddressPrefix = _siriusAddressPrefix;

        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(GUARDIAN_ROLE, guardian);
        _grantRole(UNPAUSER_ROLE, unpauser);
        _grantRole(RISK_REDUCER_ROLE, unpauser);

        _setValidatorSet(initialValidators, initialThreshold);
    }

    /// @dev Reject accidental direct BNB transfers lacking a Sirius destination address.
    receive() external payable {
        revert DirectTransferDisabled();
    }

    fallback() external payable {
        revert DirectTransferDisabled();
    }

    // =========================================================================
    // Deposits (BSC -> Sirius)
    // =========================================================================

    /**
     * @notice Deposit native BNB from MetaMask/EOA; any sub-1e12 dust is refunded to msg.sender.
     */
    function depositBNB(string calldata siriusAddress) external payable nonReentrant whenNotPaused returns (uint256 depositId) {
        return _depositBNB(siriusAddress, payable(msg.sender));
    }

    /**
     * @notice Deposit native BNB via keyless CREATE2 forwarder or relayer.
     * @param dustRefundTo Address to receive sub-1e12 dust, or address(0) to route dust to accruedFees.
     */
    function depositBNBFor(
        string calldata siriusAddress,
        address payable dustRefundTo
    ) external payable nonReentrant whenNotPaused returns (uint256 depositId) {
        return _depositBNB(siriusAddress, dustRefundTo);
    }

    function _depositBNB(string calldata siriusAddress, address payable dustRefundTo) internal returns (uint256 depositId) {
        _validateSiriusAddress(siriusAddress);
        TokenConfig storage cfg = tokenConfigs[address(0)];
        if (!cfg.enabled) revert TokenNotEnabled(address(0));

        // slither-disable-next-line divide-before-multiply -- intentional exact 1e12 wei -> 6-decimal Sirius quantization
        uint256 quantizedWei = (msg.value / BSC_TO_SIRIUS_SCALE) * BSC_TO_SIRIUS_SCALE;
        uint256 dustWei = msg.value - quantizedWei;

        if (quantizedWei < cfg.minDepositWei) {
            revert AmountBelowMinimum(quantizedWei, cfg.minDepositWei);
        }
        uint256 siriusAtomic256 = quantizedWei / BSC_TO_SIRIUS_SCALE;
        if (siriusAtomic256 > type(uint64).max) revert AmountExceedsMaxUint64Atomic();

        // Enforce on-chain TVL ceiling using internal accounting (outstanding credited deposits),
        // NOT raw address(this).balance — immune to forced BNB sends (selfdestruct) & admin top-ups.
        _enforceTotalDepositCap(address(0), quantizedWei, cfg.maxTotalDepositWei);

        depositId = ++depositNonce;
        totalDepositedWei[address(0)] += quantizedWei;

        if (dustWei > 0) {
            if (dustRefundTo != address(0)) {
                // Gas-capped dust refund prevents griefing by malicious receiver contracts
                (bool ok, ) = dustRefundTo.call{value: dustWei, gas: 10_000}("");
                if (!ok) {
                    accruedFees[address(0)] += dustWei;
                }
            } else {
                accruedFees[address(0)] += dustWei;
            }
        }

        emit Deposited(depositId, address(0), msg.sender, quantizedWei, uint64(siriusAtomic256), siriusAddress);
    }

    /**
     * @notice Deposit allowlisted BEP-20 token (e.g., USDT). Measures actual balance delta to stay
     *         immune to fee-on-transfer tokens and quantizes to exact 1e12 multiples.
     */
    function depositToken(
        address token,
        uint256 amount,
        string calldata siriusAddress
    ) external nonReentrant whenNotPaused returns (uint256 depositId) {
        if (token == address(0)) revert InvalidAddress();
        _validateSiriusAddress(siriusAddress);

        TokenConfig storage cfg = tokenConfigs[token];
        if (!cfg.enabled) revert TokenNotEnabled(token);

        uint256 balBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 balAfter = IERC20(token).balanceOf(address(this));
        uint256 received = balAfter - balBefore;

        // slither-disable-next-line divide-before-multiply -- intentional exact 1e12 wei -> 6-decimal Sirius quantization
        uint256 quantizedWei = (received / BSC_TO_SIRIUS_SCALE) * BSC_TO_SIRIUS_SCALE;
        uint256 dustWei = received - quantizedWei;

        if (quantizedWei < cfg.minDepositWei) {
            revert AmountBelowMinimum(quantizedWei, cfg.minDepositWei);
        }
        uint256 siriusAtomic256 = quantizedWei / BSC_TO_SIRIUS_SCALE;
        if (siriusAtomic256 > type(uint64).max) revert AmountExceedsMaxUint64Atomic();

        // Enforce on-chain TVL ceiling using internal accounting (outstanding credited deposits),
        // NOT raw balanceOf(this) — immune to direct ERC-20 transfers & admin top-ups.
        _enforceTotalDepositCap(token, quantizedWei, cfg.maxTotalDepositWei);

        depositId = ++depositNonce;
        totalDepositedWei[token] += quantizedWei;
        if (dustWei > 0) {
            accruedFees[token] += dustWei;
        }

        emit Deposited(depositId, token, msg.sender, quantizedWei, uint64(siriusAtomic256), siriusAddress);
    }

    /**
     * @notice Net outstanding credited deposits for a token (totalDepositedWei - totalWithdrawnWei).
     * @dev Used as the authoritative TVL cap numerator so unsolicited forced BNB (selfdestruct),
     *      direct ERC-20 transfers, sub-1e12 dust, withdrawal fees, and admin backing top-ups
     *      can NEVER grief or bypass maxTotalDepositWei.
     *      Any forced/donated surplus remains in the vault as extra over-collateralization.
     */
    function outstandingDepositedWei(address token) public view returns (uint256) {
        uint256 dep = totalDepositedWei[token];
        uint256 wit = totalWithdrawnWei[token];
        return dep > wit ? dep - wit : 0;
    }

    function _enforceTotalDepositCap(
        address token,
        uint256 quantizedWei,
        uint256 maxTotalDepositWei
    ) internal view {
        uint256 projectedOutstanding = outstandingDepositedWei(token) + quantizedWei;
        if (projectedOutstanding > maxTotalDepositWei) {
            revert TotalDepositCapExceeded(projectedOutstanding, maxTotalDepositWei);
        }
    }

    // =========================================================================
    // Withdrawals (Sirius -> BSC) — Permissionless Execution w/ M-of-N EIP-712
    // =========================================================================

    /**
     * @notice Release backed BNB or BEP-20 USDT on BSC using M-of-N validator EIP-712 signatures.
     *         Can be called by our relayer OR directly by the recipient as a censorship-resistant escape hatch.
     */
    function withdraw(
        bytes32 siriusTxHash,
        address token,
        address payable recipient,
        uint256 amountWei,
        uint256 feeWei,
        uint256 deadline,
        bytes[] calldata signatures
    ) external nonReentrant whenNotPaused {
        if (siriusTxHash == bytes32(0) || processedWithdrawals[siriusTxHash]) {
            revert WithdrawalAlreadyProcessed(siriusTxHash);
        }
        if (recipient == address(0)) revert InvalidAddress();
        if (block.timestamp > deadline) revert SignatureExpired(deadline, block.timestamp);

        _verifyValidatorSignatures(siriusTxHash, token, recipient, amountWei, feeWei, deadline, signatures);
        _validateAndRecordWithdraw(siriusTxHash, token, amountWei, feeWei);

        uint256 netPayoutWei = amountWei - feeWei;
        if (token == address(0)) {
            // slither-disable-next-line arbitrary-send-eth -- recipient & amount authorized by M-of-N EIP-712 validator quorum
            (bool ok, ) = recipient.call{value: netPayoutWei}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(recipient, netPayoutWei);
        }

        emit Withdrawn(siriusTxHash, token, recipient, amountWei, feeWei, netPayoutWei, msg.sender);
    }

    function _validateAndRecordWithdraw(
        bytes32 siriusTxHash,
        address token,
        uint256 amountWei,
        uint256 feeWei
    ) internal {
        TokenConfig storage cfg = tokenConfigs[token];
        if (!cfg.enabled) revert TokenNotEnabled(token);

        if (amountWei == 0 || (amountWei % BSC_TO_SIRIUS_SCALE) != 0) {
            revert UnquantizedAmount(amountWei);
        }
        if (feeWei >= amountWei || (feeWei % BSC_TO_SIRIUS_SCALE) != 0) {
            revert InvalidFee(feeWei, amountWei);
        }
        if (feeWei > quoteWithdrawFee(token, amountWei)) {
            revert InvalidFee(feeWei, amountWei);
        }

        if (amountWei > cfg.maxSingleWithdrawWei) {
            revert SingleWithdrawCapExceeded(amountWei, cfg.maxSingleWithdrawWei);
        }

        // Linearly-refilling leaky-bucket 24h outflow cap (eliminates fixed-window 2x boundary bursts)
        uint256 effectiveOutflow = _currentLeakyOutflow(cfg);
        uint256 projectedDaily = effectiveOutflow + amountWei;
        if (projectedDaily > cfg.maxDailyWithdrawWei) {
            revert DailyWithdrawCapExceeded(projectedDaily, cfg.maxDailyWithdrawWei);
        }

        uint256 rawBal = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        uint256 availableReserve = rawBal > accruedFees[token] ? rawBal - accruedFees[token] : 0;
        if (availableReserve < amountWei) {
            revert InsufficientBackingReserve(availableReserve, amountWei);
        }

        processedWithdrawals[siriusTxHash] = true;
        cfg.windowStart = block.timestamp;
        cfg.windowOutflowWei = projectedDaily;
        totalWithdrawnWei[token] += amountWei;
        if (feeWei > 0) {
            accruedFees[token] += feeWei;
        }
    }

    function _currentLeakyOutflow(TokenConfig storage cfg) internal view returns (uint256) {
        if (cfg.windowOutflowWei == 0 || cfg.maxDailyWithdrawWei == 0) return 0;
        uint256 elapsed = block.timestamp > cfg.windowStart ? block.timestamp - cfg.windowStart : 0;
        if (elapsed >= 1 days) return 0;
        uint256 refilled = (cfg.maxDailyWithdrawWei * elapsed) / 1 days;
        return cfg.windowOutflowWei > refilled ? cfg.windowOutflowWei - refilled : 0;
    }

    function _verifyValidatorSignatures(
        bytes32 siriusTxHash,
        address token,
        address recipient,
        uint256 amountWei,
        uint256 feeWei,
        uint256 deadline,
        bytes[] calldata signatures
    ) internal view {
        uint256 req = validatorThreshold;
        if (signatures.length < req) {
            revert InsufficientSignatures(signatures.length, req);
        }

        bytes32 structHash = keccak256(
            abi.encode(WITHDRAW_TYPEHASH, siriusTxHash, token, recipient, amountWei, feeWei, deadline)
        );
        bytes32 digest = _hashTypedDataV4(structHash);

        address lastSigner = address(0);
        for (uint256 i = 0; i < signatures.length; ++i) {
            // slither-disable-next-line unused-return -- 3rd tuple field (error arg) intentionally ignored; err is checked below
            (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(digest, signatures[i]);
            if (err != ECDSA.RecoverError.NoError || !isValidator[recovered] || recovered <= lastSigner) {
                revert InvalidOrDuplicateSigner(recovered);
            }
            lastSigner = recovered;
        }
    }

    // =========================================================================
    // Governance & Guardian Controls
    // =========================================================================

    function pause() external onlyRole(GUARDIAN_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(UNPAUSER_ROLE) {
        _unpause();
    }

    /**
     * @notice Strictly reduce-only emergency cap lowering (bypasses timelock; raising caps stays timelocked).
     */
    function emergencyLowerCaps(
        address token,
        uint256 newMaxSingleWithdrawWei,
        uint256 newMaxDailyWithdrawWei
    ) external onlyRole(RISK_REDUCER_ROLE) {
        TokenConfig storage cfg = tokenConfigs[token];
        if (!cfg.enabled) revert TokenNotEnabled(token);
        if (
            newMaxSingleWithdrawWei == 0 ||
            newMaxSingleWithdrawWei > cfg.maxSingleWithdrawWei ||
            newMaxDailyWithdrawWei > cfg.maxDailyWithdrawWei ||
            newMaxDailyWithdrawWei < newMaxSingleWithdrawWei
        ) {
            revert InvalidTokenConfig();
        }
        cfg.maxSingleWithdrawWei = newMaxSingleWithdrawWei;
        cfg.maxDailyWithdrawWei = newMaxDailyWithdrawWei;

        emit EmergencyCapsLowered(token, newMaxSingleWithdrawWei, newMaxDailyWithdrawWei, cfg.maxTotalDepositWei);
        emit TokenConfigured(
            token,
            cfg.enabled,
            cfg.minDepositWei,
            cfg.maxSingleWithdrawWei,
            cfg.maxDailyWithdrawWei,
            cfg.maxTotalDepositWei,
            cfg.minFeeWei,
            cfg.feeBps
        );
    }

    /**
     * @notice Strictly reduce-only emergency total deposit TVL cap lowering (raising stays timelocked).
     */
    function emergencyLowerTotalDepositCap(
        address token,
        uint256 newMaxTotalDepositWei
    ) external onlyRole(RISK_REDUCER_ROLE) {
        TokenConfig storage cfg = tokenConfigs[token];
        if (!cfg.enabled) revert TokenNotEnabled(token);
        if (
            newMaxTotalDepositWei == 0 ||
            (newMaxTotalDepositWei % BSC_TO_SIRIUS_SCALE) != 0 ||
            newMaxTotalDepositWei > cfg.maxTotalDepositWei
        ) {
            revert InvalidTokenConfig();
        }
        cfg.maxTotalDepositWei = newMaxTotalDepositWei;

        emit EmergencyCapsLowered(token, cfg.maxSingleWithdrawWei, cfg.maxDailyWithdrawWei, newMaxTotalDepositWei);
        emit TokenConfigured(
            token,
            cfg.enabled,
            cfg.minDepositWei,
            cfg.maxSingleWithdrawWei,
            cfg.maxDailyWithdrawWei,
            cfg.maxTotalDepositWei,
            cfg.minFeeWei,
            cfg.feeBps
        );
    }

    /**
     * @notice Strictly reduce-only emergency token disable (re-enabling stays timelocked via configureToken).
     */
    function emergencyDisableToken(address token) external onlyRole(RISK_REDUCER_ROLE) {
        TokenConfig storage cfg = tokenConfigs[token];
        if (!cfg.enabled) revert TokenNotEnabled(token);
        cfg.enabled = false;

        emit EmergencyTokenDisabled(token);
        emit TokenConfigured(
            token,
            false,
            cfg.minDepositWei,
            cfg.maxSingleWithdrawWei,
            cfg.maxDailyWithdrawWei,
            cfg.maxTotalDepositWei,
            cfg.minFeeWei,
            cfg.feeBps
        );
    }

    /**
     * @notice Strictly reduce-only emergency validator removal (bypasses timelock; adding/changing threshold stays timelocked).
     *         Does NOT change validatorThreshold; enforces floor (newLen >= threshold, and >= 3 on Mainnet 'X').
     */
    function emergencyRemoveValidator(address validator) external onlyRole(RISK_REDUCER_ROLE) {
        if (!isValidator[validator]) revert InvalidValidatorConfig();
        uint256 len = _validatorList.length;
        uint256 newLen = len - 1;
        if (newLen < validatorThreshold) revert InvalidValidatorConfig();
        if (siriusAddressPrefix == bytes1("X") && newLen < 3) revert InvalidValidatorConfig();

        isValidator[validator] = false;
        for (uint256 i = 0; i < len; ++i) {
            if (_validatorList[i] == validator) {
                if (i != newLen) {
                    _validatorList[i] = _validatorList[newLen];
                }
                _validatorList.pop();
                break;
            }
        }
        validatorCount = newLen;

        emit EmergencyValidatorRemoved(validator);
        emit ValidatorSetUpdated(_validatorList, validatorThreshold);
    }

    function configureToken(
        address token,
        bool enabled,
        uint256 minDepositWei,
        uint256 maxSingleWithdrawWei,
        uint256 maxDailyWithdrawWei,
        uint256 maxTotalDepositWei,
        uint256 minFeeWei,
        uint16 feeBps
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        if (feeBps > MAX_FEE_BPS) revert InvalidTokenConfig();
        if (enabled) {
            if (
                minDepositWei == 0 ||
                (minDepositWei % BSC_TO_SIRIUS_SCALE) != 0 ||
                (minFeeWei % BSC_TO_SIRIUS_SCALE) != 0 ||
                maxSingleWithdrawWei == 0 ||
                maxDailyWithdrawWei < maxSingleWithdrawWei ||
                maxTotalDepositWei == 0 ||
                (maxTotalDepositWei % BSC_TO_SIRIUS_SCALE) != 0
            ) {
                revert InvalidTokenConfig();
            }
        }

        TokenConfig storage cfg = tokenConfigs[token];
        cfg.enabled = enabled;
        cfg.minDepositWei = minDepositWei;
        cfg.maxSingleWithdrawWei = maxSingleWithdrawWei;
        cfg.maxDailyWithdrawWei = maxDailyWithdrawWei;
        cfg.maxTotalDepositWei = maxTotalDepositWei;
        cfg.minFeeWei = minFeeWei;
        cfg.feeBps = feeBps;
        if (cfg.windowStart == 0) {
            cfg.windowStart = block.timestamp;
        }

        emit TokenConfigured(
            token,
            enabled,
            minDepositWei,
            maxSingleWithdrawWei,
            maxDailyWithdrawWei,
            maxTotalDepositWei,
            minFeeWei,
            feeBps
        );
    }

    function setValidatorSet(
        address[] calldata newValidators,
        uint256 newThreshold
    ) external onlyRole(DEFAULT_ADMIN_ROLE) {
        _setValidatorSet(newValidators, newThreshold);
    }

    function _setValidatorSet(address[] memory newValidators, uint256 newThreshold) internal {
        uint256 len = newValidators.length;
        if (len == 0 || len > MAX_VALIDATORS || newThreshold == 0 || newThreshold > len) {
            revert InvalidValidatorConfig();
        }
        if (siriusAddressPrefix == bytes1("X") && (len < 3 || newThreshold < 2)) {
            revert InvalidValidatorConfig();
        }
        // Clear old set
        for (uint256 i = 0; i < _validatorList.length; ++i) {
            isValidator[_validatorList[i]] = false;
        }
        delete _validatorList;

        for (uint256 i = 0; i < len; ++i) {
            address v = newValidators[i];
            if (v == address(0) || isValidator[v]) revert InvalidValidatorConfig();
            isValidator[v] = true;
            _validatorList.push(v);
        }
        validatorCount = len;
        validatorThreshold = newThreshold;
        emit ValidatorSetUpdated(newValidators, newThreshold);
    }

    /**
     * @notice Claim strictly accrued protocol/gas fees ONLY. Admin can NEVER withdraw user backing reserves.
     */
    function claimFees(address token, address payable to) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 amt = accruedFees[token];
        if (amt == 0) revert NothingToClaim();
        accruedFees[token] = 0;

        if (token == address(0)) {
            // slither-disable-next-line arbitrary-send-eth -- gated by timelocked DEFAULT_ADMIN_ROLE; withdraws accruedFees only
            (bool ok, ) = to.call{value: amt}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20(token).safeTransfer(to, amt);
        }
        emit FeesClaimed(token, to, amt);
    }

    /**
     * @notice Optional admin backing top-up (does not mint Sirius tokens; strictly increases reserve coverage).
     */
    function topUpBackingBNB() external payable onlyRole(DEFAULT_ADMIN_ROLE) {
        if (msg.value == 0) revert AmountBelowMinimum(0, 1);
        emit BackingToppedUp(address(0), msg.sender, msg.value);
    }

    function topUpBackingToken(address token, uint256 amount) external onlyRole(DEFAULT_ADMIN_ROLE) nonReentrant {
        if (token == address(0)) revert InvalidAddress();
        if (amount == 0) revert AmountBelowMinimum(0, 1);
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        emit BackingToppedUp(token, msg.sender, amount);
    }

    // =========================================================================
    // View Helpers (Watchtower, Relayer & Proof-of-Reserves UI)
    // =========================================================================

    function getValidators() external view returns (address[] memory) {
        return _validatorList;
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    /**
     * @notice Deterministic quantized withdrawal fee: max(minFeeWei, ceil_1e12(amountWei * feeBps / 10000))
     */
    function quoteWithdrawFee(address token, uint256 amountWei) public view returns (uint256) {
        TokenConfig storage cfg = tokenConfigs[token];
        uint256 pctFeeRaw = (amountWei * cfg.feeBps) / 10_000;
        // Round up to nearest 1e12 multiple so feeWei stays cleanly quantized
        // slither-disable-next-line divide-before-multiply -- intentional ceiling quantization to 1e12 multiples
        uint256 pctFeeQuantized = ((pctFeeRaw + BSC_TO_SIRIUS_SCALE - 1) / BSC_TO_SIRIUS_SCALE) * BSC_TO_SIRIUS_SCALE;
        uint256 fee = pctFeeQuantized > cfg.minFeeWei ? pctFeeQuantized : cfg.minFeeWei;
        return fee;
    }

    function getReserveSnapshot(address token)
        external
        view
        returns (
            uint256 totalBalanceWei,
            uint256 accruedFeesWei,
            uint256 backingReserveWei,
            uint256 backingReserveSiriusAtomic,
            uint256 remainingDailyCapWei,
            bool isPaused
        )
    {
        TokenConfig storage cfg = tokenConfigs[token];
        totalBalanceWei = token == address(0) ? address(this).balance : IERC20(token).balanceOf(address(this));
        accruedFeesWei = accruedFees[token];
        backingReserveWei = totalBalanceWei > accruedFeesWei ? totalBalanceWei - accruedFeesWei : 0;
        backingReserveSiriusAtomic = backingReserveWei / BSC_TO_SIRIUS_SCALE;

        uint256 usedDaily = _currentLeakyOutflow(cfg);
        remainingDailyCapWei = cfg.maxDailyWithdrawWei > usedDaily ? cfg.maxDailyWithdrawWei - usedDaily : 0;
        isPaused = paused();
    }

    /**
     * @dev Validates Sirius Base32 plain address format: 40 chars, starts with 'V' (Testnet 2) or 'X' (Mainnet),
     *      remaining 39 chars in [A-Z, 2-7]. Full SHA3-256 checksum is additionally verified by validators.
     */
    function _validateSiriusAddress(string calldata addr) internal view {
        bytes memory b = bytes(addr);
        if (b.length != 40) revert InvalidSiriusAddress();
        if (b[0] != siriusAddressPrefix) revert InvalidSiriusAddress();
        for (uint256 i = 1; i < 40; ++i) {
            bytes1 c = b[i];
            bool isUpper = (c >= 0x41 && c <= 0x5A); // A-Z
            bool isBase32Digit = (c >= 0x32 && c <= 0x37); // 2-7
            if (!isUpper && !isBase32Digit) revert InvalidSiriusAddress();
        }
    }
}
