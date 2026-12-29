export type BridgeErrorCode = "INVALID_INPUT" | "NO_ROUTE" | "RECIPIENT_NOT_READY" | "MESSAGE_MISMATCH" | "ATTESTATION";

export class BridgeError extends Error {
  constructor(
    readonly code: BridgeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}
