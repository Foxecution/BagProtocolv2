// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IPoolManager, PoolKey} from "../composer/BagSwapVenues.sol";

/// TEST ONLY. Wrapped ETH.
contract TestWETH is ERC20("Wrapped Ether", "WETH") {
    receive() external payable {
        _mint(msg.sender, msg.value);
    }

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }

    function withdraw(uint256 amount) external {
        _burn(msg.sender, amount);
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "eth");
    }
}

interface IMintablePool {
    function mint(address recipient, int24 lower, int24 upper, uint128 amount, bytes calldata data) external returns (uint256, uint256);
    function token0() external view returns (address);
    function token1() external view returns (address);
}

interface ILiquidityManager {
    struct ModifyLiquidityParams {
        int24 tickLower;
        int24 tickUpper;
        int256 liquidityDelta;
        bytes32 salt;
    }

    function modifyLiquidity(PoolKey memory key, ModifyLiquidityParams memory params, bytes calldata hookData)
        external
        returns (int256 callerDelta, int256 feesAccrued);
}

/// TEST ONLY. Adds liquidity to real Uniswap v3 and v4 pools from its own balance.
contract TestLiquidity {
    IPoolManager public immutable manager;

    constructor(IPoolManager _manager) {
        manager = _manager;
    }

    receive() external payable {}

    function addV3(address pool, int24 lower, int24 upper, uint128 liquidity) external {
        IMintablePool(pool).mint(address(this), lower, upper, liquidity, "");
    }

    function uniswapV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata) external {
        if (owed0 > 0) IERC20(IMintablePool(msg.sender).token0()).transfer(msg.sender, owed0);
        if (owed1 > 0) IERC20(IMintablePool(msg.sender).token1()).transfer(msg.sender, owed1);
    }

    function addV4(PoolKey calldata key, int24 lower, int24 upper, int256 liquidity) external {
        manager.unlock(abi.encode(key, lower, upper, liquidity));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (PoolKey memory key, int24 lower, int24 upper, int256 liquidity) = abi.decode(data, (PoolKey, int24, int24, int256));
        (int256 delta, ) = ILiquidityManager(address(manager)).modifyLiquidity(
            key, ILiquidityManager.ModifyLiquidityParams(lower, upper, liquidity, bytes32(0)), ""
        );
        _pay(key.currency0, uint256(-int256(int128(delta >> 128))));
        _pay(key.currency1, uint256(-int256(int128(delta))));
        return "";
    }

    function _pay(address currency, uint256 amount) private {
        manager.sync(currency);
        if (currency == address(0)) {
            manager.settle{value: amount}();
        } else {
            IERC20(currency).transfer(address(manager), amount);
            manager.settle();
        }
    }
}

/// TEST ONLY. A tick-spacing keyed factory over v3-style pools, the way Slipstream looks its pools up.
contract TestTickSpacingFactory {
    mapping(bytes32 => address) private pools;

    function set(address a, address b, int24 tickSpacing, address pool) external {
        pools[keccak256(abi.encode(a, b, tickSpacing))] = pool;
        pools[keccak256(abi.encode(b, a, tickSpacing))] = pool;
    }

    function getPool(address a, address b, int24 tickSpacing) external view returns (address) {
        return pools[keccak256(abi.encode(a, b, tickSpacing))];
    }
}

/// TEST ONLY. Calls `target` with `data` while receiving ETH, to try re-entering.
contract TestReentrantReceiver {
    address public target;
    bytes public data;
    bool public reentered;

    function arm(address _target, bytes calldata _data) external {
        target = _target;
        data = _data;
    }

    function run(address to, bytes calldata callData) external payable {
        (bool ok, bytes memory ret) = to.call{value: msg.value}(callData);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    receive() external payable {
        if (target != address(0)) (reentered, ) = target.call(data);
    }
}
