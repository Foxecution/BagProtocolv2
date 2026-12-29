// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from '@openzeppelin/contracts/token/ERC20/ERC20.sol';
import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {ERC4626} from '@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol';

/// @notice TEST ONLY. An ERC-4626 vault with 18-decimal shares over a 6-decimal token (the shape
/// of a Morpho vault) that can be made illiquid, dishonest or reentrant.
contract YieldVaultMock is ERC4626 {
    uint256 public liquidity = type(uint256).max;
    uint256 public shortPay;
    uint256 public extraShares;
    address public hookTarget;
    bytes public hookData;

    error NotEnoughLiquidity();

    constructor(IERC20 asset_) ERC20('Vault', 'vUSD') ERC4626(asset_) {}

    function _decimalsOffset() internal pure override returns (uint8) {
        return 12;
    }

    function setLiquidity(uint256 v) external {
        liquidity = v;
    }

    function setDishonest(uint256 shortPay_, uint256 extraShares_) external {
        shortPay = shortPay_;
        extraShares = extraShares_;
    }

    function setHook(address target, bytes calldata data) external {
        hookTarget = target;
        hookData = data;
    }

    /// @dev Bad debt: part of the vault's money disappears.
    function lose(uint256 assets) external {
        IERC20(asset()).transfer(address(0xdead), assets);
    }

    function _withdraw(address caller, address receiver, address owner, uint256 assets, uint256 shares) internal override {
        if (assets > liquidity) revert NotEnoughLiquidity();
        if (hookTarget != address(0)) {
            (bool ok, bytes memory ret) = hookTarget.call(hookData);
            if (!ok) assembly { revert(add(ret, 32), mload(ret)) }
        }
        super._withdraw(caller, receiver, owner, assets - shortPay, shares);
        if (extraShares != 0) _burn(owner, extraShares);
    }
}
