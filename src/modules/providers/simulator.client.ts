import { createHmac, timingSafeEqual } from 'node:crypto';
import { callExternal } from '../../shared/errors/boundaries.js';
import { ExternalErrors } from '../../shared/errors/catalog.js';

export type PspCreatePaymentInput = {
  amount: string;
  callbackUrl: string;
  orderId: string;
};

export type PspCreatePaymentResult = {
  token: string;
  paymentUrl: string;
};

export type PspVerifyResult = {
  code?: string | number;
  status: string;
  amount: string;
  refId?: string;
};

export type PspPaymentStatus = {
  status: string;
  amount?: string;
  refId?: string;
  orderId?: string;
};

export type PayoutTransferInput = {
  requestId: string;
  type: 'IBAN' | 'CRYPTO';
  destination: string;
  amount: string;
  currency: 'IRR' | 'USDT';
};

export type PayoutTransferStatus = {
  requestId: string;
  status: string;
  refId?: string;
  trackingId?: string;
};

export interface ProviderClient {
  createPspPayment(input: PspCreatePaymentInput): Promise<PspCreatePaymentResult>;
  verifyPspPayment(token: string): Promise<PspVerifyResult>;
  getPspPayment(token: string): Promise<PspPaymentStatus>;
  submitPayout(input: PayoutTransferInput): Promise<PayoutTransferStatus>;
  getPayout(requestId: string): Promise<PayoutTransferStatus>;
}

export function verifyHmacSignature(rawBody: Buffer, signatureHeader: string | undefined, secret: string): boolean {
  if (!signatureHeader) return false;
  const cleaned = signatureHeader.trim().replace(/^sha256=/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeEqual(Buffer.from(cleaned, 'hex'), Buffer.from(expected, 'hex'));
}

async function requestJson<T>(service: 'psp' | 'payout', url: string, init: RequestInit): Promise<T> {
  return callExternal(service, async () => {
    const res = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: {
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
    });
    const text = await res.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        throw ExternalErrors.BAD_RESPONSE({ details: { service, status: res.status } });
      }
    }
    if (!res.ok) {
      if (res.status >= 500) {
        throw ExternalErrors.UNAVAILABLE({ statusCode: res.status, details: { service, status: res.status, body: parsed } });
      }
      throw ExternalErrors.BAD_RESPONSE({ statusCode: 502, details: { service, status: res.status, body: parsed } });
    }
    return parsed as T;
  });
}

export function createSimulatorClient(baseUrl: string): ProviderClient {
  const root = baseUrl.replace(/\/+$/, '');
  return {
    createPspPayment(input) {
      return requestJson<PspCreatePaymentResult>('psp', `${root}/psp/payments`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
    verifyPspPayment(token) {
      return requestJson<PspVerifyResult>('psp', `${root}/psp/verify`, {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
    },
    getPspPayment(token) {
      return requestJson<PspPaymentStatus>('psp', `${root}/psp/payments/${encodeURIComponent(token)}`, {
        method: 'GET',
      });
    },
    submitPayout(input) {
      return requestJson<PayoutTransferStatus>('payout', `${root}/payout/transfers`, {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
    getPayout(requestId) {
      return requestJson<PayoutTransferStatus>('payout', `${root}/payout/transfers/${encodeURIComponent(requestId)}`, {
        method: 'GET',
      });
    },
  };
}
