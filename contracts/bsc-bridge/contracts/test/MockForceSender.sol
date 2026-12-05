// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title MockForceSender
 * @notice Test-only helper that force-sends native BNB to any target via selfdestruct,
 *         bypassing receive()/fallback(), to verify SiriusBridgeVault is immune to cap griefing.
 */
contract MockForceSender {
    constructor(address payable target) payable {
        selfdestruct(target);
    }
}
