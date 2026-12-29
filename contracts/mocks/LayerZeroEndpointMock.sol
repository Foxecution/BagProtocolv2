// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ILayerZeroEndpoint} from "../arrival/BagCourier.sol";

/// @dev Test only. Reads BagCourier's options the way LayerZero documents them, charges 20% on top plus a fixed fee,
/// and delivers at once on the same chain, message first or not at all.
contract LayerZeroEndpointMock {
    uint256 public constant BASE_FEE = 1e14;
    uint256 public constant LIMIT = 1 ether;

    constructor() payable {}

    function _drop(bytes calldata o) private pure returns (uint256 amount, address to) {
        require(o.length == 74 && bytes2(o[0:2]) == 0x0003, "options");
        require(o[2] == 0x01 && uint16(bytes2(o[3:5])) == 17 && o[5] == 0x01 && uint128(bytes16(o[6:22])) > 0, "receive option");
        require(o[22] == 0x01 && uint16(bytes2(o[23:25])) == 49 && o[25] == 0x02, "drop option");
        amount = uint128(bytes16(o[26:42]));
        to = address(uint160(uint256(bytes32(o[42:74]))));
    }

    function quote(ILayerZeroEndpoint.MessagingParams calldata p, address) public pure returns (ILayerZeroEndpoint.MessagingFee memory) {
        (uint256 amount, ) = _drop(p.options);
        require(amount <= LIMIT, "too much");
        return ILayerZeroEndpoint.MessagingFee(BASE_FEE + (amount * 12) / 10, 0);
    }

    function send(ILayerZeroEndpoint.MessagingParams calldata p, address) external payable returns (ILayerZeroEndpoint.MessagingReceipt memory r) {
        r.fee = quote(p, msg.sender);
        require(msg.value == r.fee.nativeFee, "fee");
        (uint256 amount, address to) = _drop(p.options);
        (bool ok, ) = to.call{value: amount}("");
        require(ok, "drop");
        r.guid = keccak256(p.message);
        r.nonce = 1;
    }
}
