// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';

/// @notice TEST ONLY. Takes a deposit the way Aave's pool does and remembers whose it is.
contract AavePoolMock {
    mapping(address => mapping(address => uint256)) public supplied;
    bool public full;

    function setFull(bool v) external {
        full = v;
    }

    function supply(address asset, uint256 amount, address onBehalfOf, uint16) external {
        require(!full, '51');
        IERC20(asset).transferFrom(msg.sender, address(this), amount);
        supplied[asset][onBehalfOf] += amount;
    }
}
