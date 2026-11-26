# یادداشت‌های سرویس‌های بیرونی (`provider-notes.md`)

این سند قرارداد و رفتارهای مشاهده‌شدهٔ شبیه‌ساز `hamtapay/t103-simulator:1.0` را ثبت می‌کند.

## نحوهٔ راه‌اندازی و بارگذاری شبیه‌ساز

ایمیج شبیه‌ساز به صورت OCI layout در پوشهٔ `t103-simulator/` در روت پروژه قرار دارد. پس از روشن بودن Docker Daemon:

```sh
tar -cf - -C t103-simulator . | docker load
# یا اگر فایل فشرده را دارید:
# docker load -i t103-simulator.tar.gz

docker compose up --build
```

برای تست در حالت `hostile`:

```sh
SIM_CHAOS=hostile SIM_TIME_SCALE=10 docker compose up --build
```

## قراردادهای پیاده‌سازی‌شده در Adapter ([src/modules/providers/simulator.client.ts](../src/modules/providers/simulator.client.ts))

1. **درگاه پرداخت (PSP):**
   - `POST /psp/payments`: با `{ amount, callbackUrl, orderId }` فراخوانی می‌شود. واحد مبلغ از طریق `PSP_AMOUNT_UNIT` (`IRR` به عنوان پیش‌فرض با تبدیل تومان × ۱۰، یا `IRT`) قابل تنظیم است.
   - `POST /psp/verify`: پس از دریافت callback یا در چرخهٔ poll توسط Worker فراخوانی می‌شود. مبلغ تأییدشده با مبلغ سفارش تطبیق داده می‌شود؛ در صورت مغایرت، واریز به وضعیت `NEEDS_REVIEW` می‌رود و به کیف پول واریز نمی‌شود.
   - `GET /psp/payments/{token}`: برای استعلام وضعیت پرداخت.

2. **سرویس پرداخت (Payout):**
   - `POST /payout/transfers`: با `requestId` یکتا (۳۵ کاراکتر با پیشوند `wd_`)، `type: "IBAN"`، `currency: "IRR"` و مبلغ به ریال (`toRial(amount)`) فراخوانی می‌شود.
   - `GET /payout/transfers/{requestId}`: در صورت خطا یا timeout هنگام ارسال اولیه، Worker با همین `requestId` استعلام می‌گیرد.
   - **Webhook (`POST /webhooks/payout`):** امضای هدر `X-Signature` به صورت `hex(HMAC-SHA256(rawBody, WEBHOOK_SECRET))` روی بایت‌های خام بدنه بررسی می‌شود.

## مشاهدات اجرایی در حالت `default` و `hostile`

در اجرای زندهٔ سرویس با `hamtapay/t103-simulator:1.0` (هم در حالت `default` و هم در حالت `SIM_CHAOS=hostile SIM_TIME_SCALE=10`):
1. **تکرار هم‌زمان Callback درگاه پرداخت:** شبیه‌ساز در حالت `default` و `hostile` ممکن است برای یک پرداخت چند درخواست هم‌زمان `POST /webhooks/psp` ارسال کند (در تست زنده ۳ تا ۴ درخواست هم‌زمان در ~۱۹۰ میلی‌ثانیه مشاهده شد).
2. **وضعیت `ALREADY_VERIFIED` در `POST /psp/verify`:** در فراخوانی اول `status: "VERIFIED"` (`code: 100`) و در فراخوانی‌های هم‌زمان/بعدی `{"code":101,"status":"ALREADY_VERIFIED","amount":"...","refId":"..."}` برمی‌گرداند. بر اساس این مشاهده، `normalizePspStatus` در [deposit.service.ts](../src/modules/deposits/deposit.service.ts) طوری اصلاح شد که `ALREADY_VERIFIED` را نیز به عنوان موفقیت تأییدشده (با کنترل تطابق `amount`) بپذیرد.
3. **ارسال ناموفق یا گم‌شدن Webhook در `hostile` و فیلد `trackingId` در Payout:** در تست حالت `hostile`، یکی از برداشت‌ها در ارسال اولیه به `POST /payout/transfers` با خطای موقت مواجه شد و در وضعیت `RESERVED` ماند، در حالی که شبیه‌ساز آن را ثبت کرده بود و در `GET /payout/transfers/{requestId}` با بدنهٔ زیر پاسخ داد:
   `{"requestId":"wd_1280e6f2a74d468ba033c19c5428ecee","trackingId":"TRK11cd05af38360d56","status":"FAILED","reason":"INVALID_IBAN","amount":"1000000","currency":"IRR"}`
   بر اساس این مشاهده:
   - فیلد `trackingId` در کنار `refId` در کلاینت و کنترلر Webhook پشتیبانی شد.
   - در `submitOrPollWithdrawal` هنگام خطای ارسال اولیه (`RESERVED`) ابتدا `GET /payout/transfers/{requestId}` استعلام می‌شود و پس‌زدن با backoff نمایی (`10s * LEAST(attempts+1, 12)`) انجام می‌گیرد تا صف Worker قفل نشود.
4. **چرخهٔ کامل واریز، برداشت و تعدیل:** در حالت `hostile` هر ۳ واریز `200,000` تومانی با وجود callbackهای هم‌زمان دقیقاً یک بار شارژ شدند (`600,000` تومان) و برداشت ناموفق پس از دریافت نتیجهٔ `FAILED` به صورت خودکار آزاد (`RELEASE`) شد.
