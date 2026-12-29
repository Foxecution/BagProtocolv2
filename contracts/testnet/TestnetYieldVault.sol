// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from '@openzeppelin/contracts/token/ERC20/ERC20.sol';
import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {ERC4626} from '@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol';
import {SafeERC20} from '@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol';

/// @title TestnetYieldVault
/// @notice TEST NETWORKS ONLY: the constructor reverts anywhere else. A plain ERC-4626 vault with
/// 18-decimal shares over a 6-decimal test token, for trying BAG's idle yield where no real lending
/// vault exists. It lends nothing. "Interest" is test money someone adds with `fund`, paid out
/// evenly over a chosen time. No owner and no way to take deposits out except by their holders.
contract TestnetYieldVault is ERC4626 {
    using SafeERC20 for IERC20;

    uint256 public constant MAX_DURATION = 365 days;

    uint256 private _locked;
    uint256 private _start;
    uint256 private _end;

    event Funded(address indexed from, uint256 amount, uint256 endsAt);

    error TestnetOnly(uint256 chainId);
    error BadFunding();

    constructor(IERC20 asset_) ERC20('BAG Testnet Yield Vault', 'tbYIELD') ERC4626(asset_) {
        uint256 id = block.chainid;
        // Hardhat, Base Sepolia, Arbitrum Sepolia, Robinhood Chain testnet
        if (id != 31337 && id != 84532 && id != 421614 && id != 46630) revert TestnetOnly(id);
    }

    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }

    /// @notice Adds test money as interest, released evenly over `duration` seconds together with what is left
    /// of earlier funding. Anyone may call it, so anyone can also stretch the release; it is a toy.
    function fund(uint256 amount, uint256 duration) external {
        if (amount == 0 || duration == 0 || duration > MAX_DURATION) revert BadFunding();
        _locked = unreleased() + amount;
        _start = block.timestamp;
        _end = block.timestamp + duration;
        IERC20(asset()).safeTransferFrom(msg.sender, address(this), amount);
        emit Funded(msg.sender, amount, _end);
    }

    function unreleased() public view returns (uint256) {
        if (block.timestamp >= _end) return 0;
        return (_locked * (_end - block.timestamp)) / (_end - _start);
    }

    function totalAssets() public view override returns (uint256) {
        return super.totalAssets() - unreleased();
    }
}
