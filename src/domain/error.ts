export type DomainErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_DESTINATION'
  | 'INSUFFICIENT_FUNDS'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'BELOW_MINIMUM'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS'
  | 'IDEMPOTENCY_KEY_REQUIRED'
  | 'UNSUPPORTED_CURRENCY'
  | 'INVALID_REASON'
  | 'INVALID_SIGNATURE'
  | 'NOT_FOUND';

export class DomainError extends Error {
  constructor(readonly code: DomainErrorCode) {
    super(code);
  }
}
