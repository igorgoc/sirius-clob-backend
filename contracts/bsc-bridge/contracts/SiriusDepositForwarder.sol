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
        if (bal == 0) revert NothingToSweep();
        return ISiriusBridgeVault(vault).depositBNBFor{value: bal}(siriusAddress, payable(address(0)));
    }

    /// @notice Permissionless partial sweep of native BNB (allows sweeping in chunks when vault is near maxTotalDepositWei).
    function sweepBNBAmount(uint256 amount) external returns (uint256 depositId) {
        uint256 bal = address(this).balance;
        if (amount == 0 || amount > bal) revert NothingToSweep();
        return ISiriusBridgeVault(vault).depositBNBFor{value: amount}(siriusAddress, payable(address(0)));
    }

    /// @notice Permissionless sweep of an allowlisted BEP-20 token (e.g., USDT) into SiriusBridgeVault.
    function sweepToken(address token) external returns (uint256 depositId) {
        if (token == address(0)) revert InvalidToken();
        uint256 bal = IERC20(token).balanceOf(address(this));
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
