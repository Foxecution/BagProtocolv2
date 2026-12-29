// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {IERC20} from '@openzeppelin/contracts/token/ERC20/IERC20.sol';
import {IERC20Metadata} from '@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol';

/// TEST ONLY. A swap adapter that trades any pair at settable USD prices, less `costBps`, from its own balance.
/// mode 0 honest, 1 leaves input behind, 2 pays one below the minimum, 3 pays nothing, 4 calls back into `target`,
/// 5 pushes a little hub token to the caller (a leftover).
contract RebalanceMockAdapter {
    address public immutable swapRouter;
    mapping(address => uint256) public price;
    uint256 public costBps;
    uint256 public mode;
    address public target;
    bytes public data;

    constructor(address router_) {
        swapRouter = router_;
    }

    function setPrice(address token, uint256 usd18) external {
        price[token] = usd18;
    }

    function setCost(uint256 bps) external {
        costBps = bps;
    }

    function setMode(uint256 mode_, address target_, bytes calldata data_) external {
        mode = mode_;
        target = target_;
        data = data_;
    }

    function swapExactIn(address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, address recipient, bytes calldata) external returns (uint256 out) {
        require(IERC20(tokenIn).transferFrom(msg.sender, address(this), mode == 1 ? amountIn - 1 : amountIn), 'pull');
        if (mode == 3) return minOut;
        if (mode == 4) {
            (bool ok, bytes memory ret) = target.call(data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
        out = (amountIn * price[tokenIn] * 10 ** IERC20Metadata(tokenOut).decimals()) / (price[tokenOut] * 10 ** IERC20Metadata(tokenIn).decimals());
        out = (out * (10_000 - costBps)) / 10_000;
        if (mode == 2) out = minOut - 1;
        require(IERC20(tokenOut).transfer(recipient, out), 'pay');
        if (mode == 5 && recipient != msg.sender) require(IERC20(tokenIn).transfer(msg.sender, 1), 'extra');
    }
}
