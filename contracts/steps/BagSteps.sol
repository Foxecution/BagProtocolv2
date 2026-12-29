// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {BagComposer} from "../composer/BagComposer.sol";
import {Hop, IWrappedNative} from "../composer/BagSwapVenues.sol";

interface IAavePool {
    function supply(address asset, uint256 amount, address onBehalfOf, uint16 referralCode) external;
}

/// @title BagSteps
/// @notice Several steps in one transaction, each spending what the one before produced: swap, buy a basket, lend on
/// Aave, deposit into a vault. All of it happens or none.
///
/// Why it is safe to approve:
///  - Money is only pulled from `msg.sender`, and everything it buys, lends or leaves over goes to `msg.sender`.
///  - No arbitrary call: it calls BagComposer, one Aave pool and the vaults fixed when it was deployed, WETH, and the
///    tokens the caller names.
///  - It holds nothing between transactions, and there is no owner, no fee, no pause and no upgrade.
/// Bridges are not a step here: a transfer is sent by the user's own wallet, so that it is in their name everywhere.
/// NOT AUDITED.
contract BagSteps is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Kind {
        /// All the money becomes one other token, and the next step spends that.
        SWAP,
        /// Tokens for the caller.
        BUY,
        /// A deposit in Aave in the caller's name.
        LEND,
        /// A deposit in one of the fixed vaults, shares to the caller.
        VAULT
    }

    /// @notice A part of what a step spends. `weight` is relative to the step's other trades; the last one takes the
    /// rounding remainder. Without hops, `tokenOut` must be the money itself, which is then handed over as is.
    struct Trade {
        uint256 weight;
        address tokenOut;
        uint256 minOut;
        Hop[] hops;
    }

    struct Step {
        Kind kind;
        /// Share of the money at hand, the rest stays for the next step. Always 10000 for a SWAP.
        uint256 bps;
        /// VAULT only: which one, and the fewest shares to accept.
        address vault;
        uint256 minShares;
        /// SWAP and BUY only.
        Trade[] trades;
    }

    uint256 private constant BPS = 10_000;
    address public constant NATIVE = address(0);

    BagComposer public immutable composer;
    IWrappedNative public immutable weth;
    /// @notice Zero where there is no Aave.
    IAavePool public immutable aave;
    mapping(address => bool) public isVault;
    address[] private _vaults;

    error Expired();
    error NoSteps();
    error ZeroAmount();
    error BadStep(uint256 index);
    error WrongNativeValue(uint256 sent, uint256 required);
    error TooFewShares(uint256 received, uint256 minimum);
    error NativeTransferFailed();
    error UnexpectedNative();

    event Bought(address indexed user, address indexed token, uint256 amount);
    event Deposited(address indexed user, address indexed place, address indexed token, uint256 amount);
    event Returned(address indexed user, address indexed token, uint256 amount);

    constructor(BagComposer composer_, IAavePool aave_, address[] memory vaults_) {
        composer = composer_;
        weth = composer_.weth();
        aave = aave_;
        _vaults = vaults_;
        for (uint256 i = 0; i < vaults_.length; i++) isVault[vaults_[i]] = true;
    }

    receive() external payable {
        if (msg.sender != address(weth)) revert UnexpectedNative();
    }

    function vaults() external view returns (address[] memory) {
        return _vaults;
    }

    /// @notice Runs the steps in order on `amountIn` of `tokenIn` (NATIVE for ETH, which is held as WETH on the way).
    /// @param nativeOut Whether WETH that is left at the end is returned as ETH.
    /// @return left What the steps did not spend, already returned to the caller, in the last money token.
    function run(address tokenIn, uint256 amountIn, Step[] calldata steps, bool nativeOut, uint256 deadline)
        external
        payable
        nonReentrant
        returns (uint256 left)
    {
        if (block.timestamp > deadline) revert Expired();
        if (steps.length == 0) revert NoSteps();
        address money;
        (money, left) = _takeIn(tokenIn, amountIn);
        for (uint256 i = 0; i < steps.length; i++) {
            Step calldata s = steps[i];
            if (s.bps == 0 || s.bps > BPS) revert BadStep(i);
            uint256 amount = (left * s.bps) / BPS;
            if (amount == 0) revert ZeroAmount();
            left -= amount;
            if (s.kind == Kind.SWAP) {
                (money, left) = _swap(i, money, amount, s);
            } else if (s.kind == Kind.BUY) {
                _buy(i, money, amount, s.trades);
            } else {
                _deposit(i, money, amount, s);
            }
        }
        if (left > 0) _giveBack(money, left, nativeOut);
    }

    /// @dev Returns what arrived, not what was asked for: some tokens round a transfer down.
    function _takeIn(address tokenIn, uint256 amountIn) private returns (address, uint256) {
        if (amountIn == 0) revert ZeroAmount();
        uint256 required = tokenIn == NATIVE ? amountIn : 0;
        if (msg.value != required) revert WrongNativeValue(msg.value, required);
        if (tokenIn == NATIVE) {
            weth.deposit{value: amountIn}();
            return (address(weth), amountIn);
        }
        uint256 before = IERC20(tokenIn).balanceOf(address(this));
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        return (tokenIn, IERC20(tokenIn).balanceOf(address(this)) - before);
    }

    function _swap(uint256 index, address money, uint256 amount, Step calldata s) private returns (address out, uint256 received) {
        if (s.bps != BPS || s.trades.length == 0) revert BadStep(index);
        out = s.trades[0].tokenOut;
        for (uint256 i = 0; i < s.trades.length; i++) {
            Trade calldata t = s.trades[i];
            if (t.tokenOut != out || out == money || out == NATIVE) revert BadStep(index);
        }
        uint256[] memory got = _trade(index, money, amount, s.trades);
        for (uint256 i = 0; i < got.length; i++) received += got[i];
    }

    function _buy(uint256 index, address money, uint256 amount, Trade[] calldata trades) private {
        if (trades.length == 0) revert BadStep(index);
        uint256[] memory got = _trade(index, money, amount, trades);
        for (uint256 i = 0; i < trades.length; i++) {
            IERC20(trades[i].tokenOut).safeTransfer(msg.sender, got[i]);
            emit Bought(msg.sender, trades[i].tokenOut, got[i]);
        }
    }

    /// @dev Splits `amount` over the trades and lets BagComposer run the ones that are swaps. Each minimum is checked there.
    function _trade(uint256 index, address money, uint256 amount, Trade[] calldata trades) private returns (uint256[] memory got) {
        got = new uint256[](trades.length);
        uint256 total;
        uint256 swaps;
        for (uint256 i = 0; i < trades.length; i++) {
            if (trades[i].weight == 0 || trades[i].tokenOut == NATIVE) revert BadStep(index);
            if ((trades[i].tokenOut == money) != (trades[i].hops.length == 0)) revert BadStep(index);
            total += trades[i].weight;
            if (trades[i].hops.length > 0) swaps++;
        }
        BagComposer.Leg[] memory legs = new BagComposer.Leg[](swaps);
        uint256 left = amount;
        uint256 spend;
        uint256 at;
        for (uint256 i = 0; i < trades.length; i++) {
            Trade calldata t = trades[i];
            uint256 part = i == trades.length - 1 ? left : (amount * t.weight) / total;
            left -= part;
            got[i] = part;
            if (t.hops.length == 0) continue;
            spend += part;
            legs[at++] = BagComposer.Leg(money, part, t.tokenOut, t.minOut, t.hops);
        }
        if (swaps == 0) return got;
        IERC20(money).forceApprove(address(composer), spend);
        uint256[] memory out = composer.swap(legs, block.timestamp);
        at = 0;
        for (uint256 i = 0; i < trades.length; i++) {
            if (trades[i].hops.length > 0) got[i] = out[at++];
        }
    }

    function _deposit(uint256 index, address money, uint256 amount, Step calldata s) private {
        if (s.trades.length != 0) revert BadStep(index);
        address place = s.kind == Kind.LEND ? address(aave) : s.vault;
        if (s.kind == Kind.LEND ? place == address(0) : !isVault[place]) revert BadStep(index);
        IERC20(money).forceApprove(place, amount);
        if (s.kind == Kind.LEND) {
            aave.supply(money, amount, msg.sender, 0);
        } else {
            uint256 before = IERC20(place).balanceOf(msg.sender);
            IERC4626(place).deposit(amount, msg.sender);
            uint256 shares = IERC20(place).balanceOf(msg.sender) - before;
            if (shares == 0 || shares < s.minShares) revert TooFewShares(shares, s.minShares);
        }
        emit Deposited(msg.sender, place, money, amount);
    }

    function _giveBack(address money, uint256 amount, bool nativeOut) private {
        if (nativeOut && money == address(weth)) {
            weth.withdraw(amount);
            (bool ok, ) = msg.sender.call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
            emit Returned(msg.sender, NATIVE, amount);
        } else {
            IERC20(money).safeTransfer(msg.sender, amount);
            emit Returned(msg.sender, money, amount);
        }
    }
}
