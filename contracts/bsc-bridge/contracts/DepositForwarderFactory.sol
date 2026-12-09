// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface ISiriusBridgeVault {
    function siriusAddressPrefix() external view returns (bytes1);
    function depositBNBFor(string calldata siriusAddress, address payable dustRefundTo) external payable returns (uint256);
    function depositToken(address token, uint256 amount, string calldata siriusAddress) external returns (uint256);
}

/**
 * @title SiriusDepositForwarder
 * @notice Keyless, immutable CREATE2 personal deposit address for a single Sirius wallet.
 *         Users can send BNB or BEP-20 USDT directly from Binance, Trust Wallet, OKX, or any
 *         wallet without MetaMask or memos. Funds can ONLY be swept into SiriusBridgeVault for
 *         the hard-baked siriusAddress — zero private keys, zero admin, zero other destinations.
 */
contract SiriusDepositForwarder {
    using SafeERC20 for IERC20;

    address public immutable vault;
    string public siriusAddress;

    error NothingToSweep();
    error InvalidToken();

    constructor(address _vault, string memory _siriusAddress) {
        vault = _vault;
        siriusAddress = _siriusAddress;
    }

    /// @notice Accepts plain native BNB transfers from CEX withdrawals and mobile wallets.
    receive() external payable {}

    /// @notice Permissionless sweep of all native BNB into SiriusBridgeVault for siriusAddress.
    function sweepBNB() external returns (uint256 depositId) {
        uint256 bal = address(this).balance;
        // slither-disable-next-line incorrect-equality -- zero-balance guard before sweeping all held BNB
        if (bal == 0) revert NothingToSweep();
        // slither-disable-next-line arbitrary-send-eth -- immutable hard-baked SiriusBridgeVault destination only
        return ISiriusBridgeVault(vault).depositBNBFor{value: bal}(siriusAddress, payable(address(0)));
    }

    /// @notice Permissionless partial sweep of native BNB (allows sweeping in chunks when vault is near maxTotalDepositWei).
    function sweepBNBAmount(uint256 amount) external returns (uint256 depositId) {
        uint256 bal = address(this).balance;
        if (amount == 0 || amount > bal) revert NothingToSweep();
        // slither-disable-next-line arbitrary-send-eth -- immutable hard-baked SiriusBridgeVault destination only
        return ISiriusBridgeVault(vault).depositBNBFor{value: amount}(siriusAddress, payable(address(0)));
    }

    /// @notice Permissionless sweep of an allowlisted BEP-20 token (e.g., USDT) into SiriusBridgeVault.
    function sweepToken(address token) external returns (uint256 depositId) {
        if (token == address(0)) revert InvalidToken();
        uint256 bal = IERC20(token).balanceOf(address(this));
        // slither-disable-next-line incorrect-equality -- zero-balance guard before sweeping all held token balance
        if (bal == 0) revert NothingToSweep();
        IERC20(token).forceApprove(vault, bal);
        return ISiriusBridgeVault(vault).depositToken(token, bal, siriusAddress);
    }

    /// @notice Permissionless partial sweep of an allowlisted BEP-20 token (allows sweeping in chunks when vault is near maxTotalDepositWei).
    function sweepTokenAmount(address token, uint256 amount) external returns (uint256 depositId) {
        if (token == address(0)) revert InvalidToken();
        uint256 bal = IERC20(token).balanceOf(address(this));
        if (amount == 0 || amount > bal) revert NothingToSweep();
        IERC20(token).forceApprove(vault, amount);
        return ISiriusBridgeVault(vault).depositToken(token, amount, siriusAddress);
    }
}

/**
 * @title DepositForwarderFactory
 * @notice Deterministic CREATE2 factory computing and sweeping keyless personal deposit addresses.
 */
contract DepositForwarderFactory {
    address public immutable vault;
    bytes1 public immutable siriusAddressPrefix;

    event ForwarderDeployed(address indexed forwarder, string siriusAddress, bytes32 indexed salt);

    error InvalidVault();
    error InvalidSiriusAddress();

    constructor(address _vault) {
        if (_vault == address(0)) revert InvalidVault();
        vault = _vault;
        siriusAddressPrefix = ISiriusBridgeVault(_vault).siriusAddressPrefix();
    }

    function computeSalt(string calldata siriusAddress) public pure returns (bytes32) {
        return keccak256(bytes(siriusAddress));
    }

    function computeAddress(string calldata siriusAddress) public view returns (address) {
        _validateSiriusAddress(siriusAddress);
        bytes32 salt = keccak256(bytes(siriusAddress));
        bytes memory initCode = abi.encodePacked(
            type(SiriusDepositForwarder).creationCode,
            abi.encode(vault, siriusAddress)
        );
        bytes32 hash = keccak256(
            abi.encodePacked(bytes1(0xff), address(this), salt, keccak256(initCode))
        );
        return address(uint160(uint256(hash)));
    }

    function deployForwarder(string calldata siriusAddress) public returns (address forwarder) {
        _validateSiriusAddress(siriusAddress);
        address predicted = computeAddress(siriusAddress);
        if (predicted.code.length > 0) {
            if (SiriusDepositForwarder(payable(predicted)).vault() != vault) revert InvalidVault();
            return predicted;
        }
        bytes32 salt = keccak256(bytes(siriusAddress));
        forwarder = address(new SiriusDepositForwarder{salt: salt}(vault, siriusAddress));
        emit ForwarderDeployed(forwarder, siriusAddress, salt);
    }

    /**
     * @notice Atomically deploy (if first deposit) and sweep native BNB into SiriusBridgeVault.
     */
    function deployAndSweepBNB(string calldata siriusAddress) external returns (address forwarder, uint256 depositId) {
        forwarder = deployForwarder(siriusAddress);
        depositId = SiriusDepositForwarder(payable(forwarder)).sweepBNB();
    }

    /**
     * @notice Atomically deploy (if first deposit) and partially sweep native BNB into SiriusBridgeVault.
     */
    function deployAndSweepBNBAmount(
        string calldata siriusAddress,
        uint256 amount
    ) external returns (address forwarder, uint256 depositId) {
        forwarder = deployForwarder(siriusAddress);
        depositId = SiriusDepositForwarder(payable(forwarder)).sweepBNBAmount(amount);
    }

    /**
     * @notice Atomically deploy (if first deposit) and sweep BEP-20 USDT into SiriusBridgeVault.
     */
    function deployAndSweepToken(
        string calldata siriusAddress,
        address token
    ) external returns (address forwarder, uint256 depositId) {
        forwarder = deployForwarder(siriusAddress);
        depositId = SiriusDepositForwarder(payable(forwarder)).sweepToken(token);
    }

    /**
     * @notice Atomically deploy (if first deposit) and partially sweep BEP-20 USDT into SiriusBridgeVault.
     */
    function deployAndSweepTokenAmount(
        string calldata siriusAddress,
        address token,
        uint256 amount
    ) external returns (address forwarder, uint256 depositId) {
        forwarder = deployForwarder(siriusAddress);
        depositId = SiriusDepositForwarder(payable(forwarder)).sweepTokenAmount(token, amount);
    }

    function _validateSiriusAddress(string calldata addr) internal view {
        bytes memory b = bytes(addr);
        if (b.length != 40) revert InvalidSiriusAddress();
        if (b[0] != siriusAddressPrefix) revert InvalidSiriusAddress();
        for (uint256 i = 1; i < 40; ++i) {
            bytes1 c = b[i];
            bool isUpper = (c >= 0x41 && c <= 0x5A);
            bool isBase32Digit = (c >= 0x32 && c <= 0x37);
            if (!isUpper && !isBase32Digit) revert InvalidSiriusAddress();
        }
    }
}
