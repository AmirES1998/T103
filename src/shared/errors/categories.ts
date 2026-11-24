export const ERROR_CATEGORIES = [
  'VALIDATION',
  'AUTHENTICATION',
  'AUTHORIZATION',
  'NOT_FOUND',
  'CONFLICT',
  'BUSINESS_RULE',
  'RATE_LIMIT',
  'EXTERNAL_SERVICE',
  'DATABASE',
  'INTERNAL',
] as const;

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number];

export type CategoryMeta = {
  defaultStatus: number;
  defaultRetryable: boolean;
  defaultExpose: boolean;
  logLevel: 'warn' | 'error';
  message: string;
};

export const CATEGORY_META: Record<ErrorCategory, CategoryMeta> = {
  VALIDATION: { defaultStatus: 400, defaultRetryable: false, defaultExpose: true, logLevel: 'warn', message: 'اطلاعات ارسالی معتبر نمی‌باشد' },
  AUTHENTICATION: { defaultStatus: 401, defaultRetryable: false, defaultExpose: true, logLevel: 'warn', message: 'احراز هویت نامعتبر است یا منقضی شده است' },
  AUTHORIZATION: { defaultStatus: 403, defaultRetryable: false, defaultExpose: true, logLevel: 'warn', message: 'شما دسترسی لازم برای انجام این عملیات را ندارید' },
  NOT_FOUND: { defaultStatus: 404, defaultRetryable: false, defaultExpose: true, logLevel: 'warn', message: 'مورد درخواستی یافت نشد' },
  CONFLICT: { defaultStatus: 409, defaultRetryable: false, defaultExpose: true, logLevel: 'warn', message: 'این مورد قبلاً ثبت شده یا با وضعیت فعلی تداخل دارد' },
  BUSINESS_RULE: { defaultStatus: 422, defaultRetryable: false, defaultExpose: true, logLevel: 'warn', message: 'عملیات درخواستی با قوانین سیستم همخوانی ندارد' },
  RATE_LIMIT: { defaultStatus: 429, defaultRetryable: true, defaultExpose: true, logLevel: 'warn', message: 'تعداد درخواست‌های شما بیش از حد مجاز است؛ لطفاً کمی بعد دوباره تلاش کنید' },
  EXTERNAL_SERVICE: { defaultStatus: 502, defaultRetryable: true, defaultExpose: false, logLevel: 'error', message: 'سرویس بیرونی در حال حاضر پاسخگو نیست؛ لطفاً دقایقی دیگر تلاش کنید' },
  DATABASE: { defaultStatus: 503, defaultRetryable: true, defaultExpose: false, logLevel: 'error', message: 'خطایی در ذخیره‌سازی یا بازیابی اطلاعات رخ داد؛ لطفاً دوباره تلاش کنید' },
  INTERNAL: { defaultStatus: 500, defaultRetryable: false, defaultExpose: false, logLevel: 'error', message: 'خطای داخلی سرور رخ داده است' },
};

export function inferCategoryFromStatus(status: number): ErrorCategory {
  switch (status) {
    case 400: return 'VALIDATION';
    case 401: return 'AUTHENTICATION';
    case 403: return 'AUTHORIZATION';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    case 422: return 'BUSINESS_RULE';
    case 429: return 'RATE_LIMIT';
    case 502:
    case 504: return 'EXTERNAL_SERVICE';
    case 503: return 'DATABASE';
    default: return status >= 400 && status < 500 ? 'BUSINESS_RULE' : 'INTERNAL';
  }
}
