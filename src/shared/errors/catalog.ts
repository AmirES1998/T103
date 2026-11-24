import { AppError, type AppErrorOptions, type FieldIssue } from './app-error.js';
import { CATEGORY_META, type ErrorCategory } from './categories.js';

export type ErrorOverrides = {
  message?: string;
  details?: Record<string, unknown>;
  fields?: FieldIssue[];
  cause?: unknown;
  statusCode?: number;
  retryable?: boolean;
  retryAfterSec?: number;
  expose?: boolean;
};

type ErrorDef = {
  category: ErrorCategory;
  message: string;
  statusCode?: number;
  retryable?: boolean;
  expose?: boolean;
  details?: Record<string, unknown>;
};

export type ErrorFactory = {
  (overrides?: ErrorOverrides): AppError;
  readonly code: string;
};

const SEGMENT = /^[A-Z][A-Z0-9_]*$/;

function assign<K extends keyof AppErrorOptions>(options: AppErrorOptions, key: K, value: AppErrorOptions[K] | undefined) {
  if (value !== undefined) options[key] = value;
}

export function defineErrors<T extends Record<string, ErrorDef>>(domain: string, definitions: T) {
  if (!SEGMENT.test(domain)) throw new Error(`Invalid error domain "${domain}"`);
  const catalog = {} as { [K in keyof T]: ErrorFactory };
  for (const [key, def] of Object.entries(definitions) as [keyof T & string, ErrorDef][]) {
    if (!SEGMENT.test(key)) throw new Error(`Invalid error key "${key}" in domain "${domain}"`);
    const code = `${domain}.${key}`;
    const meta = CATEGORY_META[def.category];
    const factory = ((overrides?: ErrorOverrides) => {
      const options: AppErrorOptions = {
        code,
        category: def.category,
        statusCode: overrides?.statusCode ?? def.statusCode ?? meta.defaultStatus,
        message: overrides?.message ?? def.message,
        retryable: overrides?.retryable ?? def.retryable ?? meta.defaultRetryable,
      };
      assign(options, 'expose', overrides?.expose ?? def.expose);
      assign(options, 'details', overrides?.details ?? def.details);
      assign(options, 'fields', overrides?.fields);
      assign(options, 'cause', overrides?.cause);
      assign(options, 'retryAfterSec', overrides?.retryAfterSec);
      return new AppError(options);
    }) as ErrorFactory;
    Object.defineProperty(factory, 'code', { value: code });
    catalog[key] = factory;
  }
  return catalog;
}

export const ValidationErrors = defineErrors('VALIDATION', {
  FAILED: { category: 'VALIDATION', message: 'اطلاعات ارسالی معتبر نمی‌باشد' },
  PAYLOAD_TOO_LARGE: { category: 'VALIDATION', statusCode: 413, message: 'حجم اطلاعات ارسالی بیش از حد مجاز است' },
  REFERENCE_INVALID: { category: 'VALIDATION', message: 'موجودیت ارجاع‌شده یافت نشد یا معتبر نیست' },
});

export const ResourceErrors = defineErrors('RESOURCE', {
  NOT_FOUND: { category: 'NOT_FOUND', message: 'مورد درخواستی یافت نشد' },
  ALREADY_EXISTS: { category: 'CONFLICT', message: 'این مورد قبلاً در سیستم ثبت شده است' },
  STATE_CONFLICT: { category: 'CONFLICT', message: 'عملیات با وضعیت فعلی منبع تداخل دارد' },
});

export const ExternalErrors = defineErrors('EXTERNAL', {
  TIMEOUT: { category: 'EXTERNAL_SERVICE', statusCode: 504, message: 'پاسخ سرویس بیرونی با تاخیر مواجه شد؛ لطفاً دوباره تلاش کنید' },
  UNAVAILABLE: { category: 'EXTERNAL_SERVICE', statusCode: 503, message: 'سرویس بیرونی موقتاً در دسترس نیست؛ لطفاً دقایقی دیگر تلاش کنید' },
  BAD_RESPONSE: { category: 'EXTERNAL_SERVICE', statusCode: 502, retryable: false, message: 'پاسخ نامعتبری از سرویس بیرونی دریافت شد' },
});

export const DatabaseErrors = defineErrors('DATABASE', {
  QUERY_FAILED: { category: 'DATABASE', statusCode: 500, retryable: false, message: 'خطایی در پردازش اطلاعات رخ داده است' },
  TIMEOUT: { category: 'DATABASE', statusCode: 504, message: 'پاسخ پایگاه داده بیش از حد طول کشید؛ لطفاً دوباره تلاش کنید' },
  TRANSACTION_CONFLICT: { category: 'DATABASE', statusCode: 503, message: 'تداخل موقت در پردازش همزمان رخ داد؛ لطفاً دوباره تلاش کنید' },
  UNAVAILABLE: { category: 'DATABASE', statusCode: 503, message: 'سرویس پایگاه داده موقتاً در دسترس نیست؛ لطفاً دوباره تلاش کنید' },
});

export const InternalErrors = defineErrors('INTERNAL', {
  UNEXPECTED: { category: 'INTERNAL', message: 'خطای داخلی سرور رخ داده است' },
});

export const RateLimitErrors = defineErrors('RATE_LIMIT', {
  EXCEEDED: { category: 'RATE_LIMIT', message: 'تعداد درخواست‌های شما بیش از حد مجاز است؛ لطفاً کمی بعد دوباره تلاش کنید' },
});
