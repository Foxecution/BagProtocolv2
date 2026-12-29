// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ILeanSphincs} from './lean-sphincs/ILeanSphincs.sol';
import {LeanSphincs} from './lean-sphincs/LeanSphincs.sol';

/// ERC-4337 (EntryPoint v0.7 and later).
struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits;
    uint256 preVerificationGas;
    bytes32 gasFees;
    bytes paymasterAndData;
    bytes signature;
}

/// @title QuantumAccount
/// @notice Test-network trial: an account whose only key is a post-quantum, hash-based leanSPHINCS key.
/// @dev Whoever submits the operation still signs an ordinary ECDSA transaction, but can do nothing the owner did
///      not sign. Not for real money: the scheme is still under audit, a lost key means lost funds, and the key
///      cannot be changed.
contract QuantumAccount {
    struct Call {
        address target;
        uint256 value;
        bytes data;
    }

    /// Keeps a signature made for this account from meaning anything elsewhere. Fills the 40-byte message.
    bytes8 public constant DOMAIN = 'BAG-UOP1';

    address public immutable entryPoint;
    ILeanSphincs public immutable verifier;
    bytes20 private immutable keySeed;
    bytes20 private immutable keyRoot;

    error NotEntryPoint();
    error BadPublicKey();

    /// @param verifier_ must hold exactly the pinned upstream verifier.
    constructor(address entryPoint_, address verifier_, bytes memory publicKey) {
        if (publicKey.length != LeanSphincs.PUBLIC_KEY_BYTES) revert BadPublicKey();
        entryPoint = entryPoint_;
        verifier = LeanSphincs.requireValidVerifier(verifier_);
        bytes20 seed;
        bytes20 root;
        assembly {
            seed := mload(add(publicKey, 32))
            root := mload(add(publicKey, 52))
        }
        keySeed = seed;
        keyRoot = root;
    }

    receive() external payable {}

    modifier onlyEntryPoint() {
        if (msg.sender != entryPoint) revert NotEntryPoint();
        _;
    }

    function owner() public view returns (bytes memory) {
        return abi.encodePacked(keySeed, keyRoot);
    }

    /// @param opHash made by the EntryPoint; commits to the operation, its nonce, this account and the chain.
    /// @return 0 when the owner signed, 1 (SIG_VALIDATION_FAILED) otherwise.
    function validateUserOp(PackedUserOperation calldata op, bytes32 opHash, uint256 missingFunds)
        external
        onlyEntryPoint
        returns (uint256)
    {
        // The verifier reverts on any other length.
        if (op.signature.length != LeanSphincs.SIGNATURE_BYTES) return 1;
        if (!verifier.verify(owner(), abi.encodePacked(DOMAIN, opHash), op.signature)) return 1;
        if (missingFunds != 0) {
            // The EntryPoint checks that it was paid.
            (bool paid, ) = msg.sender.call{value: missingFunds}('');
            paid;
        }
        return 0;
    }

    /// @notice Runs the calls in order. If one fails, all are undone.
    function execute(Call[] calldata calls) external onlyEntryPoint {
        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory result) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!ok) {
                assembly {
                    revert(add(result, 32), mload(result))
                }
            }
        }
    }
}
