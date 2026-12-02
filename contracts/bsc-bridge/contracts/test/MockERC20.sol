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

/**
 * @title MockVoidReturnUSDT
 * @notice Non-standard USDT-style token whose approve/transfer/transferFrom return void (no bool)
 *         and require allowance reset to 0 before setting non-zero allowance.
 */
contract MockVoidReturnUSDT {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external {
        require(amount == 0 || allowance[msg.sender][spender] == 0, "USDT: reset to 0 first");
        allowance[msg.sender][spender] = amount;
    }

    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "USDT: balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }

    function transferFrom(address from, address to, uint256 amount) external {
        require(balanceOf[from] >= amount, "USDT: balance");
        require(allowance[from][msg.sender] >= amount, "USDT: allowance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
    }
}

/**
 * @title MockGasBurnerDepositor
 * @notice Adversarial contract that consumes excessive gas in receive() when refunded dust.
 */
contract MockGasBurnerDepositor {
    uint256 public counter;

    function doDeposit(address vault, string calldata siriusAddr) external payable {
        (bool ok, ) = vault.call{value: msg.value}(
            abi.encodeWithSignature("depositBNB(string)", siriusAddr)
        );
        require(ok, "deposit failed");
    }

    receive() external payable {
        // Burn way more than 10,000 gas
        for (uint256 i = 0; i < 500; i++) {
            counter += i;
        }
    }
}
