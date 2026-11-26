# سرویس کیف پول همتاپی (T-103)

سرویس کیف پول و دفتر کل دوتایی با **NestJS (Fastify)**، **TypeScript** و **PostgreSQL** برای پروژهٔ `T-103`. طراحی مرزهای دامنه، مدل داده، چرخهٔ واریز و برداشت و تصمیم‌های هم‌زمانی در [سند معماری](docs/architecture.md) و قرارداد API در [OpenAPI](docs/openapi.yaml) آمده است.

## اجرای کامل با Docker Compose (شامل شبیه‌ساز)

ابتدا ایمیج شبیه‌ساز را از پوشهٔ `t103-simulator/` در Docker بارگذاری کنید:

```sh
tar -cf - -C t103-simulator . | docker load
```

سپس کل سیستم (`app` روی پورت `3000`، `simulator` روی `8080` و `db` روی `5432`) را بالا بیاورید:

```sh
docker compose up --build
```

برای اجرای شبیه‌ساز در حالت `hostile`:

```sh
SIM_CHAOS=hostile SIM_TIME_SCALE=10 docker compose up --build
```

Migrationهای PostgreSQL ([migrations/001_init.sql](migrations/001_init.sql)) هنگام راه‌اندازی اپلیکیشن به صورت خودکار و با قفل `pg_advisory_xact_lock` اجرا می‌شوند.

## اجرای محلی (توسعه)

با Node.js 22.9 یا جدیدتر اجرا کنید:

```sh
npm ci
cp .env.example .env
docker compose up -d db simulator
npm run dev
```

برای بررسی تایپ، بیلد و اجرای نسخهٔ کامپایل‌شده:

```sh
npm run typecheck
npm run build
npm start
```

## اجرای تست‌ها

```sh
# تست‌های واحد
npm test

# تست‌های واحد + تست یکپارچگی و هم‌زمانی ۱۰۰ برداشت روی PostgreSQL واقعی
TEST_DATABASE_URL=postgresql://wallet:local_wallet@127.0.0.1:5432/wallet npm test
```

## ساختار پروژه و مستندات

- `src/main.ts` و `src/platform/boot.ts`: نقطهٔ ورود واحد و راه‌اندازی ماژول‌ها، Worker و graceful shutdown.
- `src/app.ts`: اتصال NestJS/Fastify، `rawBody` برای بررسی امضای Webhook، لاگ درخواست، و پاکت خطا.
- `src/platform/database.ts` و `migrations/`: Pool، `withTransaction` (با `lock_timeout` و `statement_timeout`) و migrationهای نسخه‌دار.
- `src/modules/wallet/`: دفتر کل دوتایی غیرقابل تغییر (`ledger.service.ts`)، توابع خالص مبلغ `bigint` (`money.ts`)، مانده، تاریخچهٔ Cursor-based و تعدیل دستی (`POST /internal/adjustments`).
- `src/modules/deposits/`: ثبت واریز، دریافت لینک از PSP، callback (`POST /webhooks/psp`)، تأیید و تطبیق مبلغ.
- `src/modules/withdrawals/`: ثبت برداشت ریالی (حداقل ۱۰۰٬۰۰۰ تومان، سقف روزانهٔ ۲۰۰ میلیون تومان بر مبنای تاریخ تهران)، رزرو اتمی، ارسال به Payout و وب‌هوک با امضای `HMAC-SHA256` (`POST /webhooks/payout`).
- `src/modules/idempotency/`: پشتیبانی از `Idempotency-Key` روی درخواست‌های `POST`.
- `src/modules/worker/reconcile.worker.ts`: Worker استعلامی با `FOR UPDATE SKIP LOCKED` و lease.
- مستندات الزامی و تحلیلی در پوشهٔ `docs/`: [architecture.md](docs/architecture.md)، [incident-analysis.md](docs/incident-analysis.md)، [intentional-ambiguities.md](docs/intentional-ambiguities.md)، [provider-notes.md](docs/provider-notes.md)، [scalability-analysis.md](docs/scalability-analysis.md) و [openapi.yaml](docs/openapi.yaml).

## وضعیت بخش‌های امتیازی

بخش‌های امتیازی (نگهداری و برداشت `USDT` روی `TRC20`، انتقال داخلی `/transfers`، انتشار رخداد روی Message Broker و مغایرت‌گیری `/reconciliation/run`) در این نسخه پیاده‌سازی نشده‌اند. پیاده‌سازی آن‌ها روی همین زیرساخت با افزودن ردیف/فیلد کارمزد در `postJournal`، ثبت `Outbox` در همان تراکنش و جدول گزارش مغایرت‌گیری انجام می‌شود.

## قرارداد عملیاتی

- `GET /health/live` زنده بودن فرایند و `GET /health/ready` آمادگی سرویس (با `SELECT 1` روی PostgreSQL) را برمی‌گرداند.
- `GET /metrics` متریک‌های Prometheus را ارائه می‌دهد.
- لاگ JSON با `pino` و حذف فیلدهای حساس (`token`، `secret` و ...) نوشته می‌شود.
- خطاهای دامنه با کدهای استاندارد پیوست «الف» (`INSUFFICIENT_FUNDS`، `DAILY_LIMIT_EXCEEDED`، `BELOW_MINIMUM`، `INVALID_DESTINATION`، `IDEMPOTENCY_KEY_REUSED`، `IDEMPOTENCY_IN_PROGRESS`) برگردانده می‌شوند.
