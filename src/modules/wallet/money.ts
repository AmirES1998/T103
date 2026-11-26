import { DomainError } from '../../domain/error.js';

export const MIN_IRT_WITHDRAWAL = 100_000n;
export const DAILY_IRT_WITHDRAWAL_LIMIT = 200_000_000n;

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

export function validateIban(destination: unknown): string {
  if (typeof destination !== 'string') throw new DomainError('INVALID_DESTINATION');
  const normalized = destination.trim().toUpperCase();
  if (!/^IR\d{24}$/.test(normalized)) {
    throw new DomainError('INVALID_DESTINATION');
  }
  return normalized;
}

export function tehranBusinessDate(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tehran',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}
