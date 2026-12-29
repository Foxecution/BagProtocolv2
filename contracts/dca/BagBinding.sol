// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ShortString, ShortStrings} from '@openzeppelin/contracts/utils/ShortStrings.sol';
import {Strings} from '@openzeppelin/contracts/utils/Strings.sol';

interface IDcaBagFactory {
    function bagOf(bytes32 bagId) external view returns (address);
}

interface IDcaBag {
    function version() external view returns (uint256);

    function compositionHash() external view returns (bytes32);
}

interface IDcaStrategyRegistry {
    function matches(bytes32 strategyId, uint32 version, bytes32 definitionHash) external view returns (bool);
}

/// @title BagBinding
/// @notice Ties a signed asset list to a registered BAG version, for the contracts that act on a standing
/// authorization (BagDcaExecutor, BagRebalanceExecutor). A real BAG id cannot travel with another token/weight
/// list, and a new version recorded by the creator stops every authorization for the old one.
abstract contract BagBinding {
    struct BagRef {
        bytes32 bagId;
        uint256 bagVersion;
        bytes32 compositionHash;
        bytes32 definitionHash;
        bytes32 strategyId;
        uint32 strategyVersion;
    }

    bytes32 public constant BAG_REF_TYPEHASH =
        keccak256('BagRef(bytes32 bagId,uint256 bagVersion,bytes32 compositionHash,bytes32 definitionHash,bytes32 strategyId,uint32 strategyVersion)');

    IDcaBagFactory public immutable bagFactory;
    /// @notice May be zero; then an authorization must not name a strategy.
    IDcaStrategyRegistry public immutable strategyRegistry;
    /// @dev The `chain` field of the BAG app's composition rows (e.g. "robinhood").
    ShortString private immutable _chainLabel;

    error ZeroAddress();
    error InvalidChainLabel();
    /// @dev The codes are listed in the contract that raises them; 13 (BAG hashes) and 14 (symbol) are raised here.
    error InvalidTerms(uint256 code);
    error UnknownBag(bytes32 bagId);
    error BagChanged(uint256 version, bytes32 compositionHash);
    error CompositionMismatch(bytes32 signedList, bytes32 registered);
    error StrategyNotRegistered(bytes32 strategyId, uint32 version);

    constructor(address bagFactory_, address strategyRegistry_, string memory chainLabel_) {
        if (bagFactory_ == address(0)) revert ZeroAddress();
        bytes memory label = bytes(chainLabel_);
        if (label.length == 0 || label.length > 31 || !_isRowField(label)) revert InvalidChainLabel();
        bagFactory = IDcaBagFactory(bagFactory_);
        strategyRegistry = IDcaStrategyRegistry(strategyRegistry_);
        _chainLabel = ShortStrings.toShortString(chainLabel_);
    }

    function chainLabel() external view returns (string memory) {
        return ShortStrings.toString(_chainLabel);
    }

    /// @dev The BAG must exist at the signed version and composition, and the signed asset list (`signedList`, the
    /// hash of its rows) must BE that composition.
    function _checkBag(BagRef calldata b, bytes32 signedList) internal view {
        if (b.definitionHash == bytes32(0) || b.compositionHash == bytes32(0)) revert InvalidTerms(13);
        address bag = bagFactory.bagOf(b.bagId);
        if (bag == address(0)) revert UnknownBag(b.bagId);
        uint256 version = IDcaBag(bag).version();
        bytes32 composition = IDcaBag(bag).compositionHash();
        if (version != b.bagVersion || composition != b.compositionHash) revert BagChanged(version, composition);
        if (signedList != composition) revert CompositionMismatch(signedList, composition);
        if (b.strategyId != bytes32(0)) {
            if (address(strategyRegistry) == address(0) || !strategyRegistry.matches(b.strategyId, b.strategyVersion, b.definitionHash)) {
                revert StrategyNotRegistered(b.strategyId, b.strategyVersion);
            }
        } else if (b.strategyVersion != 0) {
            revert InvalidTerms(13);
        }
    }

    /// @dev The BAG app's composition string (lib/domain/basket-protocol/version.ts): rows
    /// `chain:address:symbol:decimals:weightBps` (lowercase hex address) joined by `|`, in the caller's order (only
    /// the registered order reproduces the registered hash).
    function _appendRow(bytes memory rows, address asset, string calldata symbol, uint8 decimals, uint16 weightBps) internal view returns (bytes memory) {
        return
            abi.encodePacked(
                rows,
                rows.length == 0 ? bytes('') : bytes('|'),
                ShortStrings.toString(_chainLabel),
                ':',
                Strings.toHexString(asset),
                ':',
                symbol,
                ':',
                Strings.toString(decimals),
                ':',
                Strings.toString(weightBps)
            );
    }

    /// @dev A symbol that could forge a row separator is refused.
    function _checkSymbol(string calldata symbol) internal pure {
        bytes calldata s = bytes(symbol);
        if (s.length == 0 || s.length > 64 || !_isRowField(s)) revert InvalidTerms(14);
    }

    function _isRowField(bytes memory field) private pure returns (bool) {
        for (uint256 i = 0; i < field.length; i++) if (field[i] == ':' || field[i] == '|') return false;
        return true;
    }
}
