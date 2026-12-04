// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "@openzeppelin/contracts/governance/TimelockController.sol";

/**
 * @title BridgeTimelock
 * @notice OpenZeppelin TimelockController governing SiriusBridgeVault DEFAULT_ADMIN_ROLE
 *         (setValidatorSet, configureToken, claimFees).
 *         Deploy with admin = address(0) so the timelock is strictly self-administered
 *         and no deployer EOA retains override privileges.
 */
contract BridgeTimelock is TimelockController {
    constructor(
        uint256 minDelay,
        address[] memory proposers,
        address[] memory executors,
        address admin
    ) TimelockController(minDelay, proposers, executors, admin) {}
}
