export type DomainErrorCode =
  | 'INVALID_AMOUNT'
  | 'INVALID_DESTINATION'
  | 'INSUFFICIENT_FUNDS'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'BELOW_MINIMUM'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'IDEMPOTENCY_IN_PROGRESS';

export class DomainError extends Error {
  constructor(readonly code: DomainErrorCode) {
    super(code);
  }
}
