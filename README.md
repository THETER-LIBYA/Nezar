# NIZAR QUANT SCALPER — Adaptive Mathematical Futures Engine

نظام تداول كمي متكامل (Production-Grade) مخصص لعقود **Binance USDⓈ-M Futures**، يجمع بين قراءة السيولة متعددة الأطر الزمنية، وتحليل تدفق الأوامر (`Order Flow & Microstructure`)، ونماذج التعلم الآلي المعايرة (`GBDT + Platt Scaling + Purged Walk-Forward Validation`)، وإدارة المخاطر الصارمة، والتنفيذ الذري المتكرر-الآمن (`Idempotent Order Execution`)، مع لوحة تحكم عربية خفيفة بصيغة **PWA**.

---

## 1. المعمارية وفصل المهام (Architecture)

```text
┌──────────────────────────────┐        HTTPS (/api/*)        ┌──────────────────────────────┐
│   Vercel — Frontend & PWA    │ ───────────────────────────▶ │  Railway — Background Engine │
│  Next.js 15 + React 19 (RTL) │ ◀─────── /state & /control ─ │  Node.js/TS Daemon (/engine) │
└──────────────┬───────────────┘                              └──────────────┬───────────────┘
               │                                                             │
               │ Service Role (Server Only)                                  │ WebSocket + Signed REST
               ▼                                                             ▼
┌──────────────────────────────┐                              ┌──────────────────────────────┐
│   Supabase (PostgreSQL+RLS)  │                              │   Binance USDⓈ-M Futures     │
│  21 Tables + Audit + Models  │                              │ fapi.binance.com / fstream   │
└──────────────────────────────┘                              └──────────────────────────────┘
```

- **الواجهة الأمامية وواجهات API القصيرة (Vercel):** `/app/`, `/components/`, `/hooks/`, `/public/` — خفيفة، تعرض حالات `SCANNING` و`READY` و`TRADING` الحقيقية وتفاصيل الجاهزية (`Readiness Checks`) وإدارة الصفقات الذكية.
- **محرك التداول الخلفي المستمر (Railway):** `/engine/` — يدير **Continuous Market Intelligence** (يعمل الماسح وWebSocket وOrder Flow وخرائط السيولة باستمرار حتى عند إيقاف التداول)، بوابة الجاهزية الصارمة `READY` قبل السماح بـ `TRADING`، **PositionIntelligenceManager** لتتبع الذروة وحماية الأرباح والخروج المبكر متعدد الإشارات، معيرة تكلفة التنفيذ `ExecutionCostCalibrator`، وإعادة المزامنة وتحديث وقف الخسارة دون فجوة زمنية (`Zero-Gap SL Update`).
- **قاعدة البيانات (Supabase):** `/supabase/migrations/001_nizar_quant_scalper.sql` — 22 جدولاً مؤمناً بسياسات RLS لحفظ الإعدادات، المفاتيح المشفرة، الصفقات، الأوامر، الميزات، النماذج، الإشعارات، وأحداث إدارة الصفقات الذكية (`position_management_events`).

---

## 2. الذكاء المستمر وإدارة الصفقات التكيفية (Continuous & Adaptive Engine)

1. **فصل حالات التشغيل (`SCANNING` vs `READY` vs `TRADING`):**
   - تستمر WebSockets والماسح وتحديث الشموع وتدفق الأوامر بالعمل حتى عند إيقاف التداول.
   - لا ينتقل المحرك إلى `READY` ولا يسمح ببدء `TRADING` (يرفض `POST /control` بـ HTTP 409) إلا بعد تحقق 9 فحوصات حقيقية: REST, Universe, Candles, Orderbook L2, Market WS, Account API, User Data Stream, Reconciled Positions, ووجود نموذج ML مدرب نشط.
   - عند الضغط على `START TRADING` يبدأ فوراً من الحالة الدافئة دون تصفير البيانات أو WebSockets.
2. **PositionIntelligenceManager (`/engine/execution/position-intelligence.ts`):**
   - يعيد تقييم كل صفقة مفتوحة كل ~1 ثانية (عند `aggTrade`/`markPrice` و عند إغلاق كل شمعة `1m` وبدورية 5 ثوانٍ).
   - يدمج 9+ إشارات مستقلة (دلتا التداول، اختلال L5/L20، الامتصاص الاتجاهي `absorptionBias`، سحب السيولة الفجائي `suddenLiquidityRemoval` المتوافق مع حجم الصفقات، رفض الذيول، `MICRO_CHOCH_BREAK`، تلاشي الزخم، اتجاه 5m/15m وVWAP، وتكلفة الإغلاق الحقيقية `estimateRealCloseCost`).
   - **Noise Guard:** لا يخرج مبكراً بسبب شمعة معاكسة واحدة؛ يتطلب 3+ إشارات متوافقة أو اختراق حاجز حماية الأرباح.
   - **Dynamic Profit Protection:** يسجل `peakGrossPnl` و`peakNetPnl` بعد الرسوم والانزلاق والتمويل ويفعّل `PROFIT_PROTECT` متكيفاً مع ATR والتقلب والاتجاه.
   - **Zero-Gap SL Update & Spread-Spike Deferral:** يضع وقف الخسارة الجديد قبل إلغاء القديم مع حماية `exitOrderInFlight` وإعادة حساب TP1/TP2 عند التنفيذ الجزئي للدخول (`Partial Entry Fill`).

---

## 3. هيكل الملفات (Project Structure)

```text
├── app/
│   ├── api/
│   │   ├── binance/verify/route.ts   # التحقق الفعلي من مفاتيح Binance وحفظها مشفرة بـ AES-256-GCM
│   │   ├── dashboard/route.ts        # جلب بيانات اللوحة (من Railway Engine أو Binance/Supabase مباشرة)
│   │   ├── engine/control/route.ts   # تشغيل (مع بوابة الجاهزية 409) / إيقاف / إيقاف طارئ / إغلاق صفقة
│   │   ├── health/route.ts           # فحص الجاهزية والاتصال الحقيقي
│   │   ├── ml/route.ts               # تدريب Walk-Forward + تغذية الصفقات الحقيقية + Paper Replay Backtest + Rollback
│   │   ├── push/route.ts             # تسجيل اشتراكات Web Push (VAPID)
│   │   └── settings/route.ts         # حفظ إعدادات المخاطر والاستراتيجية
│   ├── globals.css
│   ├── layout.tsx
│   └── page.tsx
├── components/                       # مكونات الواجهة (RTL Arabic Mobile-First PWA)
├── engine/
│   ├── backtest/                     # Historical Backtest & Purged Walk-Forward Paper Replay Simulator
│   ├── binance/                      # REST client (HMAC-SHA256 + Rate-Limit), WS manager, OrderBook
│   ├── data/                         # جلب بيانات الشموع التاريخية الحقيقية من Binance
│   ├── execution/                    # OrderExecutionManager (Zero-Gap SL, Partial Fills) + PositionIntelligenceManager
│   ├── ml/                           # GBDT + Platt + Strategy-Specific Labeling + Segmented OOS Evaluation
│   ├── notifications/                # خدمة إشعارات Web Push الحقيقية
│   ├── risk/                         # حاسبة الحجم، ExecutionCostCalibrator، تكاليف الإغلاق، والقواطع
│   ├── scanner/                      # فرز أزواج USDⓈ-M Futures
│   ├── strategy/                     # Liquidity Mapper + Order Flow + Momentum Harvest + Reversal
│   ├── utils/                        # Structured Redacted Logger
│   └── index.ts                      # نقطة تشغيل المحرك الخلفي + خادم /health /state /control
├── scripts/
│   └── run-backtest.ts               # تشغيل Backtest & Walk-Forward Paper Replay على بيانات Binance التاريخية
├── lib/
│   ├── crypto/secrets.ts             # تشفير/فك تشفير AES-256-GCM وإخفاء الأسرار في السجلات
│   ├── server/binance-resolver.ts    # استرجاع مفاتيح Binance من البيئة أو Supabase المشفر
│   └── supabase/                     # عميل Supabase للخادم والمتصفح
├── supabase/migrations/
│   └── 001_nizar_quant_scalper.sql   # المخطط النهائي الكامل (22 جدول + فهارس + ALTER ترقية تلقائي + Triggers + RLS)
├── deploy/
│   ├── vercel.env.example            # قالب متغيرات البيئة للواجهة (Vercel)
│   └── railway.env.example           # قالب متغيرات البيئة للمحرك الخلفي (Railway)
├── tests/                            # اختبارات Vitest شاملة (بما فيها 9 سيناريوهات إدارة الصفقات وأمان التنفيذ)
├── Dockerfile                        # حاوية تشغيل المحرك الخلفي على Railway
├── railway.toml                      # إعدادات البناء وفحص الصحة /health على Railway
└── .env.example                      # القالب الشامل الموحّد لمتغيرات البيئة
```

---

## 4. إعداد قاعدة البيانات (Supabase SQL)

ملف الترحيل `/supabase/migrations/001_nizar_quant_scalper.sql` نهائي وقابل لإعادة التشغيل بأمان (`Idempotent`)، ويحتوي على:
- الجداول الـ 22 الكاملة (تشمل `position_management_events` + أعمدة `readiness_checks`, `peak_net_pnl`, `trailing_floor_net_pnl`, `protected_pnl`, `left_on_table_pnl`, `segment_metrics`).
- مقطع ترقية آمن (`ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) لتحديث قواعد البيانات القائمة دون فقدان بيانات.
- الدوال والزنادات (`set_updated_at`, `cleanup_ephemeral_market_data`).
- العرض الآمن `ml_models_summary` (`security_invoker = true`).
- تفعيل `RLS` على كافة الجداول ومنع وصول `anon` و`authenticated` إلى الجداول الحساسة (`exchange_connections`, `push_subscriptions`, `system_logs`).

**خطوة التنفيذ:**
1. افتح مشروعك في **Supabase -> SQL Editor**.
2. انسخ كامل محتوى `supabase/migrations/001_nizar_quant_scalper.sql` وشغّله مرة واحدة (Run).

---

## 5. تنظيم متغيرات البيئة (الواجهة + الخلفية)

تم فصل وتنظيم متغيرات البيئة بالكامل في ثلاثة ملفات:
- `.env.example` (القالب المرجعي الكامل مقسم بوضوح)
- `deploy/vercel.env.example` (مخصص للواجهة على Vercel)
- `deploy/railway.env.example` (مخصص للمحرك الخلفي على Railway)

### أ) متغيرات الواجهة الأمامية (Vercel)

| المتغير | النطاق | الوصف |
| :--- | :--- | :--- |
| `NEXT_PUBLIC_SUPABASE_URL` | المتصفح (`Client`) | رابط مشروع Supabase العام |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | المتصفح (`Client`) | المفتاح العام `anon` (محمي عبر RLS) |
| `NEXT_PUBLIC_VAPID_PUBLIC_KEY` | المتصفح (`Client`) | مفتاح Web Push العام للاشتراك من المتصفح |
| `APP_URL` | خادم Vercel | رابط التطبيق المنشور |
| `SUPABASE_URL` | خادم Vercel فقط | رابط Supabase (سري للخادم) |
| `SUPABASE_SERVICE_ROLE_KEY` | خادم Vercel فقط | مفتاح `service_role` لصلاحيات API routes |
| `ENCRYPTION_KEY` | خادم Vercel فقط | مفتاح تشفير `AES-256-GCM` (32 بايت hex) — **يجب أن يطابق Railway** |
| `ENGINE_URL` | خادم Vercel فقط | رابط خدمة Railway (مثل `https://xxx.up.railway.app`) |
| `ENGINE_API_KEY` | خادم Vercel فقط | رمز Bearer للمصادقة بين Vercel وRailway — **يجب أن يطابق Railway** |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | خادم Vercel فقط | مفاتيح إرسال إشعارات Web Push |
| `BINANCE_API_KEY` / `BINANCE_API_SECRET` *(اختياري)* | خادم Vercel فقط | احتياطي في حال عدم حفظ المفاتيح مشفرة عبر شاشة الإعدادات |

### ب) متغيرات المحرك الخلفي (Railway Background Engine)

| المتغير | الوصف |
| :--- | :--- |
| `ENGINE_PORT` | منفذ خادم التحكم والفحص المحلي (الافتراضي `4000` أو `PORT` من Railway) |
| `ENGINE_API_KEY` | نفس الرمز المستخدم في Vercel لحماية `/state` و`/control` |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | اتصال المحرك المباشر بـ Supabase |
| `ENCRYPTION_KEY` | نفس مفتاح التشفير في Vercel لفك تشفير مفاتيح Binance المحفوظة من الواجهة |
| `BINANCE_API_KEY` / `BINANCE_API_SECRET` *(اختياري)* | مفاتيح Binance (أو تُقرأ تلقائياً من Supabase المشفر) |
| `BINANCE_BASE_URL` | `https://fapi.binance.com` |
| `BINANCE_WS_URL` | `wss://fstream.binance.com` |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | لإرسال إشعارات الدخول والخروج والأخطاء مباشرة من المحرك |

### توليد المفاتيح المطلوبة محلياً
```bash
# توليد مفتاح التشفير ENCRYPTION_KEY (64 محرف hex)
openssl rand -hex 32

# توليد رمز المصادقة ENGINE_API_KEY
openssl rand -hex 32

# توليد مفاتيح Web Push (VAPID)
npx web-push generate-vapid-keys
```

---

## 6. النشر والتشغيل (Deployment & Local Dev)

### التشغيل المحلي
```bash
npm install

# 1) تشغيل واجهة Next.js على المنفذ 3000
npm run dev

# 2) تشغيل المحرك الخلفي في نافذة طرفية ثانية
npm run engine:dev
```

---

## 7. الاختبارات والتحقق واختبار الأداء التاريخي (Verification & Backtest)

```bash
npm run typecheck   # التحقق الصارم من TypeScript
npm run lint        # فحص ESLint
npm test            # تشغيل جميع اختبارات Vitest (المخاطر، ML، التنفيذ، إدارة الصفقات التكيفية، الأمان)
npm run backtest    # تشغيل Historical Backtest + Walk-Forward Paper Replay على شموع Binance الفعلية
npm run build       # بناء Next.js للإنتاج
```

---

## 8. الضمانات الأمنية والتنفيذية
- **لا توجد أي بيانات وهمية أو أرصدة تجريبية أو محاكاة أرباح** في أي مسار.
- يتم رفض أي مفتاح Binance مفعّل عليه صلاحية **السحب (`canWithdraw: true`)**.
- جميع المفاتيح تُشفّر عبر `AES-256-GCM` ولا تُرجع أبداً من أي endpoint في المتصفح (يُعرض فقط `api_key_masked`).
- أوامر Binance تُنفّذ مع فحص فلاتر `tickSize` و`stepSize` و`MIN_NOTIONAL` ومزامنة الوقت `serverTime` ووقف الخسارة الحقيقي `STOP_MARKET` على المنصة.
