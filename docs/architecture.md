# سند طراحی و معماری سرویس کیف پول همتاپی (T-103)

## ۱. مرز سرویس‌ها و ماژول‌ها
کل سیستم در یک اپلیکیشن ماژولار (`src/main.ts`) روی NestJS (آداپتر Fastify)، PostgreSQL و یک Worker استعلامی داخلی اجرا می‌شود:
- **Wallet & Ledger (`src/modules/wallet/`):** تنها نویسندهٔ مانده و اسناد دفتر کل دوتایی؛ ساخت خودکار حساب در اولین استفاده، کنترل تراز، تاریخچهٔ صفحه‌بندی‌شده با Cursor و تعدیل دستی عملیات (`POST /internal/adjustments`).
- **Deposits (`src/modules/deposits/`):** مدیریت چرخهٔ واریز، صدور لینک پرداخت، دریافت callback درگاه (`POST /webhooks/psp`)، فراخوانی `verify` و تطبیق مبلغ.
- **Withdrawals (`src/modules/withdrawals/`):** اعتبارسنجی شبا و حداقل برداشت، بررسی اتمی مانده و سقف روزانه، رزرو وجه، ارسال به Payout و پردازش webhook امضادار (`POST /webhooks/payout`).
- **Idempotency (`src/modules/idempotency/`):** تضمین یکتایی همهٔ درخواست‌های `POST` مالی با کلید `(endpoint, key)` و اثرانگشت SHA-256 بدنه.
- **Provider Adapter (`src/modules/providers/simulator.client.ts`):** تنها لایهٔ HTTP بیرونی، تبدیل واحد تومان به ریال (`×۱۰`) و بررسی امضای `HMAC-SHA256` روی بایت‌های خام بدنه.
- **Reconcile Worker (`src/modules/worker/reconcile.worker.ts`):** claim و استعلام دوره‌ای عملیات باز با `FOR UPDATE SKIP LOCKED` و lease مدت‌دار (`locked_until`).

## ۲. مدل داده (PostgreSQL — `migrations/001_init.sql`)
- **`accounts`:** کلید اصلی `id (UUID)`، کلید یکتا `(owner, currency, purpose)`؛ مقادیر `purpose` شامل `AVAILABLE`، `RESERVED`، `PSP_CLEARING`، `PAYOUT_CLEARING`، `ADJUSTMENT_OFFSET` و `FEE_REVENUE`. قید `CHECK` ماندهٔ کاربر (`AVAILABLE` و `RESERVED`) را همیشه `>= 0` نگه می‌دارد.
- **`journals`:** کلید اصلی `id (UUID)`، کلید یکتا `(operation_type, operation_id, posting_kind)` برای جلوگیری از ثبت سند تکراری.
- **`entries`:** کلید اصلی `id (BIGSERIAL)`، `journal_id`، `account_id`، `amount (NUMERIC(38,0) <> 0)`. ایندکس `(account_id, created_at DESC, id DESC)` برای تاریخچهٔ سریع میلیون‌ها سند. تریگر `prevent_ledger_mutation` هرگونه `UPDATE` یا `DELETE` روی `journals` و `entries` را مسدود می‌کند.
- **`daily_usage`:** کلید اصلی `(user_id, business_date, currency)` بر مبنای تقویم تهران (`Asia/Tehran`).
- **`deposits` و `withdrawals`:** کلید اصلی `id (UUID)`، مرجع یکتای بیرونی (`psp_token` / `request_id`)، وضعیت، `next_poll_at` و `locked_until` همراه با Partial Index روی وضعیت‌های باز.
- **`idempotency_keys`:** کلید اصلی `(endpoint, key)`، `request_hash`، `status (IN_PROGRESS | COMPLETED)` و پاسخ ذخیره‌شده.

## ۳. چرخهٔ وضعیت (State Machine) و حالت‌های خطا
- **واریز:** `CREATED → AWAITING_PAYMENT → VERIFYING → SUCCEEDED | FAILED | NEEDS_REVIEW`
  - خطا در ساخت لینک (`POST /psp/payments`): گذار به `FAILED` بدون تغییر مانده.
  - تأخیر یا گم شدن callback / خطای موقت `verify`: ماندن در `AWAITING_PAYMENT` / `VERIFYING` و پیگیری توسط Worker.
  - مغایرت مبلغ تاییدشده با مبلغ سفارش: گذار به `NEEDS_REVIEW` بدون واریز اعتبار به کیف پول.
- **برداشت:** `RESERVED → PENDING → SUCCEEDED | FAILED | NEEDS_REVIEW`
  - خطاهای پیش از رزرو: `400 INVALID_DESTINATION`، `422 BELOW_MINIMUM`، `422 INSUFFICIENT_FUNDS`، `422 DAILY_LIMIT_EXCEEDED` (بدون ایجاد سند).
  - خطا یا timeout هنگام ارسال به Payout: ماندن در `RESERVED` و تلاش مجدد/استعلام توسط Worker با همان `requestId` ثابت.
  - شکست قطعی (`FAILED`): سند آزادسازی `RESERVED → AVAILABLE` و بازگرداندن مصرف روزانه در `daily_usage`.
  - موفقیت قطعی (`SUCCEEDED`): سند تسویه `RESERVED → PAYOUT_CLEARING`.

## ۴. فرضیات و تصمیم‌های معماری (ADR)
- **فرضیات:** حداقل برداشت ریالی `100,000` تومان (بر مبنای متن بخش چهارم؛ مثال `50,000` در پیوست خطاها لحاظ نشد)، سقف روزانه `200,000,000` تومان بر مبنای نیمه‌شب تهران (`00:00 Asia/Tehran`)، شکست قطعی به سقف روزانه برمی‌گردد و احراز هویت در لایهٔ بالادستی (Gateway) انجام می‌شود.
- **ADR-1 — قفل سطر PostgreSQL به جای قفل توزیع‌شدهٔ Redis:**
  - *گزینه‌ها:* الف) قفل توزیع‌شده در Redis (Redlock)؛ ب) رزرو ماندگار و قفل سطر (`FOR UPDATE`) با ترتیب ثابت در PostgreSQL.
  - *انتخاب:* گزینهٔ ب.
  - *هزینهٔ انتخاب:* افزایش زمان انتظار سطری برای درخواست‌های هم‌زمان روی یک کیف پول؛ در مقابل، صحت مالی کاملاً مستقل از TTL یا از کار افتادن Redis است.
- **ADR-2 — یک اپلیکیشن واحد به جای چند میکروسرویس مجزا در فاز پایه:**
  - *گزینه‌ها:* الف) ۴ سرویس مستقل با ارتباط شبکه/پیام؛ ب) ماژولار منولیت واحد (`src/main.ts`) روی یک PostgreSQL مشترک با قابلیت جداسازی Worker via `WORKER_ENABLED`.
  - *انتخاب:* گزینهٔ ب.
  - *هزینهٔ انتخاب:* مقیاس‌پذیری مستقل هر ماژول در فاز اول کمتر است، اما پیچیدگی استقرار، تراکنش توزیع‌شده و ناسازگاری مسیر Webhook در این مقیاس حذف می‌شود.
- **ADR-3 — Worker استعلامی با Lease در کنار Webhook:**
  - *گزینه‌ها:* الف) اتکا به Webhook/Callback؛ ب) ترکیب Webhook + Worker دوره‌ای با `FOR UPDATE SKIP LOCKED` و `locked_until`.
  - *انتخاب:* گزینهٔ ب.
  - *هزینهٔ انتخاب:* سربار polling روی دیتابیس و نیاز به پایش عملیات باز؛ در مقابل، در حالت `hostile` و گم شدن پیام‌ها هیچ واریز یا برداشتی بلاتکلیف نمی‌ماند.
