export type WmsErrorCode =
  | 'NOT_FOUND'
  | 'SHORTAGE'
  | 'PERIOD_CLOSED'
  | 'EXPIRED_LOT'
  | 'NEGATIVE_STOCK'
  | 'INVALID_STATE'
  | 'NO_DIFFERENCE'
  | 'INVALID_INPUT'
  | 'FORBIDDEN';

/** A business-rule violation. The message is shown to the AI, so it must say what to do next. */
export class WmsError extends Error {
  readonly code: WmsErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: WmsErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
