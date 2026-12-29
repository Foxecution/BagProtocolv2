// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {BagComposer} from "../composer/BagComposer.sol";

/// @dev The parts of LayerZero's EndpointV2 used here.
interface ILayerZeroEndpoint {
    struct MessagingParams {
        uint32 dstEid;
        bytes32 receiver;
        bytes message;
        bytes options;
        bool payInLzToken;
    }

    struct MessagingFee {
        uint256 nativeFee;
        uint256 lzTokenFee;
    }

    struct MessagingReceipt {
        bytes32 guid;
        uint64 nonce;
        MessagingFee fee;
    }

    struct Origin {
        uint32 srcEid;
        bytes32 sender;
        uint64 nonce;
    }

    function quote(MessagingParams calldata params, address sender) external view returns (MessagingFee memory);
    function send(MessagingParams calldata params, address refundAddress) external payable returns (MessagingReceipt memory);
}

/// @title BagCourier
/// @notice Pays for a BagArrival order on a network that Circle does not serve, such as Robinhood Chain. It sells the
/// payer's token for ETH through BagComposer and has LayerZero deliver ETH to the order's address there.
///
/// The ETH is paid out by LayerZero's executor, which charges for it (about a fifth on top) and has an upper limit
/// per transfer. The message itself only carries the order's hash and the receiving side does nothing with it, so a
/// forged message can move nothing. That is why no list of trusted senders, and no owner, is needed.
///
/// Holds nothing between transactions. No owner, no fee, no pause, no upgrade. NOT AUDITED.
contract BagCourier is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// Gas for `lzReceive`, which does nothing.
    uint128 private constant RECEIVE_GAS = 30_000;

    ILayerZeroEndpoint public immutable endpoint;
    BagComposer public immutable composer;

    error NothingToDeliver();
    error BadLeg();
    error NotEnough(uint256 available, uint256 required);
    error RefundFailed();
    error OnlyComposer();

    /// @param order The encoded order, kept in the log so that this transaction's hash is enough to find it again.
    event Sent(address indexed payer, address indexed to, bytes32 indexed guid, uint32 dstEid, uint256 amount, bytes order);

    constructor(ILayerZeroEndpoint _endpoint, BagComposer _composer) {
        // Fails on a wrong address, which could never be corrected later.
        _composer.weth();
        if (address(_endpoint).code.length == 0) revert BadLeg();
        endpoint = _endpoint;
        composer = _composer;
    }

    receive() external payable {
        if (msg.sender != address(composer)) revert OnlyComposer();
    }

    /// @notice What `amount` of ETH at `to` costs here, in ETH, the amount included.
    /// @param courier The BagCourier on the destination network.
    function quote(uint32 dstEid, address courier, address to, uint128 amount, bytes calldata order) public view returns (uint256) {
        return endpoint.quote(_params(dstEid, courier, to, amount, order), address(this)).nativeFee;
    }

    /// @notice Pays with a token. `leg` sells it for ETH; the ETH left after the cost goes back to the caller.
    /// Send ETH along if the sale alone does not cover the cost.
    function sendToken(uint32 dstEid, address courier, address to, uint128 amount, bytes calldata order, BagComposer.Leg calldata leg, uint256 deadline)
        external
        payable
        nonReentrant
    {
        if (leg.tokenIn == address(0) || leg.tokenOut != address(0)) revert BadLeg();
        IERC20(leg.tokenIn).safeTransferFrom(msg.sender, address(this), leg.amountIn);
        IERC20(leg.tokenIn).forceApprove(address(composer), leg.amountIn);
        BagComposer.Leg[] memory legs = new BagComposer.Leg[](1);
        legs[0] = leg;
        composer.swap(legs, deadline);
        _send(dstEid, courier, to, amount, order);
    }

    /// @notice Pays with ETH. What is left after the cost goes back to the caller.
    function sendNative(uint32 dstEid, address courier, address to, uint128 amount, bytes calldata order) external payable nonReentrant {
        _send(dstEid, courier, to, amount, order);
    }

    function _send(uint32 dstEid, address courier, address to, uint128 amount, bytes calldata order) private {
        if (amount == 0 || to == address(0) || courier == address(0)) revert NothingToDeliver();
        ILayerZeroEndpoint.MessagingParams memory params = _params(dstEid, courier, to, amount, order);
        uint256 cost = endpoint.quote(params, address(this)).nativeFee;
        uint256 available = address(this).balance;
        if (available < cost) revert NotEnough(available, cost);
        bytes32 guid = endpoint.send{value: cost}(params, msg.sender).guid;
        emit Sent(msg.sender, to, guid, dstEid, amount, order);
        if (available > cost) {
            (bool ok, ) = msg.sender.call{value: available - cost}("");
            if (!ok) revert RefundFailed();
        }
    }

    /// @dev LayerZero "type 3" options: gas for `lzReceive`, then a native drop of `amount` at `to`.
    function _params(uint32 dstEid, address courier, address to, uint128 amount, bytes calldata order)
        private
        pure
        returns (ILayerZeroEndpoint.MessagingParams memory)
    {
        bytes memory options = abi.encodePacked(
            hex"0003", hex"01", uint16(17), uint8(1), RECEIVE_GAS, hex"01", uint16(49), uint8(2), amount, bytes32(uint256(uint160(to)))
        );
        return ILayerZeroEndpoint.MessagingParams(dstEid, bytes32(uint256(uint160(courier))), abi.encode(keccak256(order)), options, false);
    }

    // ---- Receiving side. LayerZero requires these; the money does not pass through here. ----

    function allowInitializePath(ILayerZeroEndpoint.Origin calldata) external pure returns (bool) {
        return true;
    }

    function nextNonce(uint32, bytes32) external pure returns (uint64) {
        return 0;
    }

    function lzReceive(ILayerZeroEndpoint.Origin calldata, bytes32, bytes calldata, address, bytes calldata) external payable {
        if (msg.value > 0) revert NothingToDeliver();
    }
}
