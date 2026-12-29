// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ArrivalOrder, BagArrival} from "./BagArrival.sol";

/// @dev Circle's MessageTransmitterV2.
interface IMessageTransmitter {
    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool);
}

/// @title BagLanding
/// @notice Delivers a CCTP payment and buys the basket it is for, in one transaction. Circle's delivery service calls
/// `execute` when the payer has paid for that, so the payer signs nothing on this network and needs no ETH here.
///
/// The payer's burn names this contract as the only one that may deliver, the address of the BagArrival order as the
/// recipient, and carries the order. Anyone may call `execute`, so nobody can hold a payment back. If the basket
/// cannot be bought, the USDC still arrives at the order's address, where the owner can take a refund.
///
/// Never holds money. No owner, no fee, no pause, no upgrade. NOT AUDITED.
contract BagLanding {
    // Where the hooks start in a CCTP V2 message.
    uint256 private constant HOOKS = 376;
    uint256 private constant HEADER = 32;
    /// More could make a payment impossible to deliver.
    uint256 private constant MAX_GAS = 10_000_000;
    bytes24 private constant ORDER_FRAME = "bag-order";

    IMessageTransmitter public immutable transmitter;
    BagArrival public immutable arrival;

    error NotDelivered();
    error MoreGasNeeded(uint256 required);

    /// The money is at the order's address, but the basket could not be bought.
    event PurchaseFailed(bytes32 indexed messageHash, bytes reason);

    constructor(IMessageTransmitter _transmitter, BagArrival _arrival) {
        // Fails on a wrong address, which could never be corrected later.
        _arrival.composer();
        if (address(_transmitter).code.length == 0) revert NotDelivered();
        transmitter = _transmitter;
        arrival = _arrival;
    }

    function execute(bytes calldata message, bytes calldata attestation) external {
        if (!transmitter.receiveMessage(message, attestation)) revert NotDelivered();

        // The payer says how much gas the purchase gets, since an empty pool would burn all there is. Insisting on it
        // keeps a gas estimate from settling where only the delivery succeeds. One 64th stays behind in every call.
        bytes calldata order = _order(message);
        uint256 forPurchase = order.length < 4 ? 0 : uint32(bytes4(order[:4]));
        if (forPurchase > MAX_GAS) forPurchase = MAX_GAS;
        uint256 required = forPurchase + forPurchase / 32 + 50_000;
        if (gasleft() < required) revert MoreGasNeeded(required);
        // Only this contract can deliver, so nothing in the order may stop it from doing so.
        try this.buy{gas: forPurchase}(message) {} catch (bytes memory reason) {
            emit PurchaseFailed(keccak256(message), reason);
        }
    }

    /// @notice Buys the basket named in a payment that has been delivered. The same as calling BagArrival.
    function buy(bytes calldata message) external {
        arrival.execute(abi.decode(_order(message)[4:], (ArrivalOrder)));
    }

    /// @dev Hooks are frames: 24 bytes of name, 4 of version, 4 of length, then the content. The content here is the gas
    /// for the purchase in 4 bytes and the encoded order. Empty when there is none.
    function _order(bytes calldata message) private pure returns (bytes calldata) {
        uint256 at = HOOKS;
        while (message.length >= at + HEADER) {
            uint256 end = at + HEADER + uint32(bytes4(message[at + 28:at + HEADER]));
            if (end > message.length) break;
            if (bytes24(message[at:at + 24]) == ORDER_FRAME) return message[at + HEADER:end];
            at = end;
        }
        return message[:0];
    }
}
