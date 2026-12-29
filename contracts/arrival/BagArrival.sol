// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {BagComposer} from "../composer/BagComposer.sol";
import {Hop, IWrappedNative} from "../composer/BagSwapVenues.sol";

/// @notice Part of the arriving money, spent on `tokenOut`. A share kept in the arriving token has no hops.
struct ArrivalShare {
    uint256 bps;
    address tokenOut;
    uint256 minOut;
    Hop[] hops;
}

struct ArrivalOrder {
    /// Receives the basket, or the money if the purchase does not happen.
    address owner;
    address tokenIn;
    /// The purchase waits until at least this much has arrived. All of it is spent.
    uint256 minAmountIn;
    ArrivalShare[] shares;
    /// Unix seconds. After this only a refund is possible.
    uint256 deadline;
    /// Random, so that equal orders get different addresses.
    bytes32 nonce;
}

/// @notice Holds the money of one order between its arrival and its purchase. Only the BagArrival that deployed it
/// can call it, and it only ever pays the owner BagArrival names.
contract BagArrivalVault {
    using SafeERC20 for IERC20;

    uint256 private constant BPS = 10_000;
    address private immutable arrival = msg.sender;
    IWrappedNative private immutable weth = BagArrival(msg.sender).weth();

    error NotArrival();
    error BadShares();

    modifier onlyArrival() {
        if (msg.sender != arrival) revert NotArrival();
        _;
    }

    /// @dev Some bridges deliver native ETH. It is treated as WETH.
    receive() external payable {}

    function _wrap() private {
        if (address(this).balance > 0) weth.deposit{value: address(this).balance}();
    }

    function buy(BagComposer composer, ArrivalOrder calldata order) external onlyArrival {
        _wrap();
        uint256 amount = IERC20(order.tokenIn).balanceOf(address(this));
        uint256 swaps;
        uint256 totalBps;
        for (uint256 i = 0; i < order.shares.length; i++) {
            ArrivalShare calldata s = order.shares[i];
            // Native ETH is refused: an owner that cannot take ETH would block the whole order. Use WETH.
            if (s.bps == 0 || s.tokenOut == address(0)) revert BadShares();
            totalBps += s.bps;
            if (s.tokenOut != order.tokenIn) swaps++;
        }
        if (totalBps != BPS || swaps == 0) revert BadShares();

        BagComposer.Leg[] memory legs = new BagComposer.Leg[](swaps);
        uint256 spend;
        uint256 left = amount;
        uint256 next;
        for (uint256 i = 0; i < order.shares.length; i++) {
            ArrivalShare calldata s = order.shares[i];
            // The last share takes the rounding remainder.
            uint256 part = i == order.shares.length - 1 ? left : (amount * s.bps) / BPS;
            left -= part;
            if (s.tokenOut == order.tokenIn) continue;
            spend += part;
            legs[next++] = BagComposer.Leg(order.tokenIn, part, s.tokenOut, s.minOut, s.hops);
        }
        IERC20(order.tokenIn).forceApprove(address(composer), spend);
        composer.swap(legs, order.deadline);

        for (uint256 i = 0; i < order.shares.length; i++) _send(order.shares[i].tokenOut, order.owner);
        _send(order.tokenIn, order.owner);
    }

    function send(address token, address owner) external onlyArrival returns (uint256) {
        _wrap();
        return _send(token, owner);
    }

    function _send(address token, address owner) private returns (uint256 amount) {
        amount = IERC20(token).balanceOf(address(this));
        if (amount > 0) IERC20(token).safeTransfer(owner, amount);
    }
}

/// @title BagArrival
/// @notice Buys a basket with money that arrives from another chain. The EVM twin of stellar/contracts/arrival.
///
/// Every order has its own address, derived from the order's contents. The payer sends money there from any chain,
/// for example as the recipient of a CCTP transfer. Then anyone may call `execute`, which buys the basket and
/// delivers it to the order's owner. Whoever calls it can change nothing: another owner, route or minimum is another
/// order, with another address. If the purchase cannot happen in time, `refund` pays the owner.
///
/// No owner, no fee, no pause, no upgrade. NOT AUDITED.
contract BagArrival {
    BagComposer public immutable composer;
    IWrappedNative public immutable weth;

    error Expired();
    error NotArrived(uint256 balance, uint256 required);
    error NothingToRefund();
    error OnlyOwnerBeforeDeadline();

    event Executed(address indexed owner, address indexed vault);
    event Refunded(address indexed owner, address indexed vault, address indexed token, uint256 amount);

    constructor(BagComposer _composer) {
        // Fails on a wrong address, which could never be corrected later.
        weth = _composer.weth();
        composer = _composer;
    }

    /// @notice Where to send the money for this order. Nothing needs to exist there yet.
    function addressOf(ArrivalOrder calldata order) public view returns (address) {
        bytes32 codeHash = keccak256(type(BagArrivalVault).creationCode);
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(order), codeHash)))));
    }

    /// @notice Buys the basket for the order's owner. Anyone may call this.
    function execute(ArrivalOrder calldata order) external {
        if (block.timestamp > order.deadline) revert Expired();
        BagArrivalVault vault = _open(order);
        uint256 balance = IERC20(order.tokenIn).balanceOf(address(vault));
        if (order.tokenIn == address(weth)) balance += address(vault).balance;
        if (balance == 0 || balance < order.minAmountIn) revert NotArrived(balance, order.minAmountIn);
        vault.buy(composer, order);
        emit Executed(order.owner, address(vault));
    }

    /// @notice Sends the order's whole balance of `token` to its owner. ETH that arrived is paid as WETH. The owner may do this at any time, and anyone
    /// may do it for them after the deadline.
    function refund(ArrivalOrder calldata order, address token) external returns (uint256 amount) {
        if (block.timestamp <= order.deadline && msg.sender != order.owner) revert OnlyOwnerBeforeDeadline();
        BagArrivalVault vault = _open(order);
        amount = vault.send(token, order.owner);
        if (amount == 0) revert NothingToRefund();
        emit Refunded(order.owner, address(vault), token, amount);
    }

    function _salt(ArrivalOrder calldata order) private pure returns (bytes32) {
        return keccak256(abi.encode(order));
    }

    function _open(ArrivalOrder calldata order) private returns (BagArrivalVault) {
        address vault = addressOf(order);
        if (vault.code.length == 0) new BagArrivalVault{salt: _salt(order)}();
        return BagArrivalVault(payable(vault));
    }
}
