import { DomainError } from '../../domain/error.js';

// Public IRT amounts are whole tomans. The provider adapter owns IRR conversion.
export function parsePositiveToman(input: unknown): bigint {
  if (typeof input !== 'string' || input.length > 38 || !/^[0-9]+$/.test(input)) {
    throw new DomainError('INVALID_AMOUNT');
  }
  const amount = BigInt(input);
  if (amount === 0n) throw new DomainError('INVALID_AMOUNT');
  return amount;
}

export function toRial(toman: bigint): string {
  return (toman * 10n).toString();
}
