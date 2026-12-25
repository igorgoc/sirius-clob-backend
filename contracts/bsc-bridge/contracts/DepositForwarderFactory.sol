// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import "./SiriusDepositForwarder.sol";
import "./SiriusAddressChecksum.sol";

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
        if (!SiriusAddressChecksum.isValidSiriusAddress(addr, siriusAddressPrefix)) {
            revert InvalidSiriusAddress();
        }
    }
}
