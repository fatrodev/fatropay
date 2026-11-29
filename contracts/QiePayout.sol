// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Forwards native QIE supplied by the caller and records a payout receipt.
contract QiePayout {
    error InvalidPayout();
    error DuplicatePayout();
    error TransferFailed();

    mapping(address payer => mapping(bytes32 payoutId => bool)) public paid;

    event Payout(bytes32 indexed payoutId, address indexed payer, address indexed recipient, uint256 amount);

    function pay(bytes32 payoutId, address payable recipient) external payable {
        if (payoutId == bytes32(0) || recipient == address(0) || recipient == address(this) || msg.value == 0) {
            revert InvalidPayout();
        }
        if (paid[msg.sender][payoutId]) revert DuplicatePayout();
        paid[msg.sender][payoutId] = true;
        (bool sent,) = recipient.call{value: msg.value}("");
        if (!sent) revert TransferFailed();
        emit Payout(payoutId, msg.sender, recipient, msg.value);
    }
}
