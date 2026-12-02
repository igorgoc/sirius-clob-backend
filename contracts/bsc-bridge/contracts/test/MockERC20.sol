// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/**
 * @title MockUSDT
 * @notice Standard 18-decimal BEP-20 USDT test token (BSC Mainnet USDT has 18 decimals).
 */
contract MockUSDT is ERC20 {
    constructor() ERC20("Tether USD (Test)", "USDT") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/**
 * @title MockFeeOnTransferToken
 * @notice Adversarial ERC-20 taking a 1% transfer tax to verify Vault measures actual received delta.
 */
contract MockFeeOnTransferToken is ERC20 {
    constructor() ERC20("Fee Token", "FEE") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 100;
            super._update(from, address(0xdead), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

/**
 * @title MaliciousReentrantRecipient
 * @notice Adversarial receiver attempting reentrancy during BNB withdraw payout.
 */
contract MaliciousReentrantRecipient {
    address public vault;
    bytes public attackCalldata;
    bool public attempted;

    function arm(address _vault, bytes calldata _calldata) external {
        vault = _vault;
        attackCalldata = _calldata;
        attempted = false;
    }

    receive() external payable {
        if (!attempted && attackCalldata.length > 0) {
            attempted = true;
            (bool ok, ) = vault.call(attackCalldata);
            ok; // Expected to fail due to ReentrancyGuard & processedWithdrawals
        }
    }
}
