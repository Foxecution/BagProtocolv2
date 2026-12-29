// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @dev Mints what a CCTP V2 message says, once, to the recipient it names. Checks the caller it names, no signatures.
contract MessageTransmitterMock {
    IMintable public immutable usdc;
    mapping(bytes32 => bool) public used;

    constructor(IMintable _usdc) {
        usdc = _usdc;
    }

    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool) {
        require(attestation.length > 0, "Invalid attestation length");
        bytes32 caller = bytes32(message[108:140]);
        require(caller == bytes32(0) || caller == bytes32(uint256(uint160(msg.sender))), "Invalid caller for message");
        bytes32 id = keccak256(message);
        require(!used[id], "Nonce already used");
        used[id] = true;
        usdc.mint(address(uint160(uint256(bytes32(message[184:216])))), uint256(bytes32(message[216:248])));
        return true;
    }
}
