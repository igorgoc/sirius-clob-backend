// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/**
 * @title TestSafeMultisig
 * @notice Minimal M-of-N multisig contract for BSC Testnet (chainId 97) governance rehearsals ONLY.
 *         Exposes Safe-compatible getOwners() and getThreshold() so deploy.js multisig checks
 *         can be rehearsed end-to-end on BSC Testnet where the hosted Safe web UI is unavailable.
 *         DO NOT USE ON MAINNET — use an official audited Gnosis Safe deployment on BSC Mainnet (56).
 */
contract TestSafeMultisig {
    address[] private _owners;
    mapping(address => bool) public isOwner;
    uint256 private _threshold;

    struct TxProposal {
        address to;
        uint256 value;
        bytes data;
        bool executed;
        uint256 approvals;
    }

    TxProposal[] public proposals;
    mapping(uint256 => mapping(address => bool)) public approvedBy;

    event Proposed(uint256 indexed txId, address indexed to, uint256 value, bytes data);
    event Approved(uint256 indexed txId, address indexed owner);
    event Executed(uint256 indexed txId, address indexed to, uint256 value);

    error NotOwner();
    error InvalidConfig();
    error AlreadyApproved();
    error AlreadyExecuted();
    error ThresholdNotMet();
    error CallFailed();
    error ForbiddenOnMainnet();

    constructor(address[] memory owners_, uint256 threshold_) {
        if (block.chainid == 56) revert ForbiddenOnMainnet();
        if (owners_.length < 2 || threshold_ < 2 || threshold_ > owners_.length) revert InvalidConfig();
        for (uint256 i = 0; i < owners_.length; ++i) {
            address o = owners_[i];
            if (o == address(0) || isOwner[o]) revert InvalidConfig();
            isOwner[o] = true;
            _owners.push(o);
        }
        _threshold = threshold_;
    }

    receive() external payable {}

    function getOwners() external view returns (address[] memory) {
        return _owners;
    }

    function getThreshold() external view returns (uint256) {
        return _threshold;
    }

    /// @notice Explicit marker so deploy.js and backend refuse this contract on BSC Mainnet (chainId 56).
    function isTestMultisig() external pure returns (bool) {
        return true;
    }

    function propose(address to, uint256 value, bytes calldata data) external returns (uint256 txId) {
        if (!isOwner[msg.sender]) revert NotOwner();
        txId = proposals.length;
        proposals.push(TxProposal({to: to, value: value, data: data, executed: false, approvals: 1}));
        approvedBy[txId][msg.sender] = true;
        emit Proposed(txId, to, value, data);
        emit Approved(txId, msg.sender);
    }

    function approve(uint256 txId) external {
        if (!isOwner[msg.sender]) revert NotOwner();
        TxProposal storage p = proposals[txId];
        if (p.executed) revert AlreadyExecuted();
        if (approvedBy[txId][msg.sender]) revert AlreadyApproved();
        approvedBy[txId][msg.sender] = true;
        p.approvals += 1;
        emit Approved(txId, msg.sender);
    }

    function execute(uint256 txId) external returns (bytes memory result) {
        if (!isOwner[msg.sender]) revert NotOwner();
        TxProposal storage p = proposals[txId];
        if (p.executed) revert AlreadyExecuted();
        if (p.approvals < _threshold) revert ThresholdNotMet();
        p.executed = true;
        (bool ok, bytes memory ret) = p.to.call{value: p.value}(p.data);
        if (!ok) revert CallFailed();
        emit Executed(txId, p.to, p.value);
        return ret;
    }
}
