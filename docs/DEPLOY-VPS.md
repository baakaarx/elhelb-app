# النشر على VPS

النسخة النهائية تعمل كعملية Node واحدة دائمة: Express + Socket.IO + ملف SQLite على قرص ثابت.
هذا هو الشكل الذي بُني له التطبيق (بث لحظي حقيقي، جلسات في قاعدة البيانات، وبيانات لا تُصفَّر).

## ١) مواصفات السيرفر

| البند | الحد الأدنى | الموصى به |
| --- | --- | --- |
| المعالج | ١ vCPU | ٢ vCPU |
| الذاكرة | ١ جيجا | ٢ جيجا |
| القرص | ١٠ جيجا | ٢٥ جيجا (النسخ الاحتياطية تكبر مع الوقت) |
| النظام | Ubuntu 22.04 / 24.04 LTS | نفسه |
| الشبكة | IP عام + دومين | دومين (HTTPS تلقائي) |

## ٢) التحضير

```bash
sudo apt update && sudo apt install -y curl git ufw
# Node 24 LTS
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v   # v24.x
```

```bash
sudo useradd --system --create-home --shell /usr/sbin/nologin elhelp
sudo mkdir -p /var/lib/elhelp/backups
sudo chown -R elhelp:elhelp /var/lib/elhelp
# The clone must be owned by the service account, or `npm ci` cannot write node_modules.
sudo mkdir -p /opt/elhelp-app && sudo chown elhelp:elhelp /opt/elhelp-app
```

## ٣) الكود والبناء

```bash
sudo -u elhelp git clone https://github.com/baakaarx/elhelp-app.git /opt/elhelp-app
cd /opt/elhelp-app
sudo -u elhelp npm ci
sudo -u elhelp npm run build          # server/dist + dashboard/dist + mobile/dist
```

يُبنى موقع مهندس الميدان من Expo ويُقدَّم على `/app/` من العملية نفسها، بينما تظل لوحة المدير
على `/`. نسخة الويب تستخدم الـAPI من الأصل نفسه. لمهندسي iPhone، استخدم نطاقًا فرعيًا منفصلًا
(مثل `field.your-company.com`) بدل مجلد `/app` على نطاق المدير؛ تخزين الجلسة في المتصفح مرتبط
بالأصل، والنطاق المنفصل يمنع مشاركة التخزين المحلي مع جلسة المدير.

## ٤) الإعدادات

```bash
sudo -u elhelp cp /opt/elhelp-app/.env.example /opt/elhelp-app/server/.env
sudo -u elhelp nano /opt/elhelp-app/server/.env
```

```ini
NODE_ENV=production
PORT=3000
ADMIN_EMAIL=manager@your-company.com
ADMIN_PASSWORD=<١٢ حرفًا على الأقل، قيمة فريدة>
DB_PATH=/var/lib/elhelp/mandoub.db
RETENTION_DAYS=365
STALE_GPS_MINUTES=10
IDLE_REASON_MINUTES=60
TIMEZONE=Africa/Cairo
ALLOWED_ORIGINS=https://tracking.your-company.com
PRIVACY_CONTACT=privacy@your-company.com
# Caddy على نفس الجهاز: البورت المحلي بس هو اللي يحدّد IP الزائر الحقيقي.
TRUST_PROXY=loopback
```

```bash
sudo chmod 600 /opt/elhelp-app/server/.env
```

> **حجم البيانات مع `RETENTION_DAYS=365`**: كل مهندس بيبعت تقريبًا ٢٠٠٠–٤٠٠٠ نقطة في اليوم
> (نقطة كل ١٠–٣٠ ثانية). ٥ مهندسين × سنة ≈ ٤–٦ مليون نقطة ≈ **٦٠٠ ميجا–١ جيجا** لقاعدة البيانات
> مع الفهارس. احسب مساحة القرص على `/var/lib/elhelp` قبل التشغيل، وخد نسخة احتياطية (القسم ٧).

- أول تشغيل يُنشئ حساب المدير من `ADMIN_EMAIL` + `ADMIN_PASSWORD`. بعد ذلك لا يُعاد إنشاؤه،
  وتغيير كلمة المرور من داخل اللوحة (**هويتي ← كلمة المرور**) أو شاشة «حسابي» في التطبيق.
- `ALLOWED_ORIGINS` قائمة للأصول المتقاطعة فقط؛ لوحة المدير وموقع المهندس في هذا النشر يستخدم كل منهما API من أصله نفسه ولا يحتاجان إلى CORS. لا تضف نطاقًا لمجرد وجوده.
- `TRUST_PROXY`: اتركه `loopback` مع Caddy على نفس الجهاز. لو السيرفر خلف Docker أو Proxy آخر
  اضبطه على `1` أو نطاق الشبكة — بدونه كل الطلبات تظهر من `127.0.0.1` فيصطدم الفريق كله بحد
  محاولات الدخول معًا. راجع [`docs/SECURITY.md`](SECURITY.md).

## ٥) الخدمة (systemd)

```bash
sudo cp /opt/elhelp-app/deploy/elhelp.service /etc/systemd/system/elhelp.service
sudo systemctl daemon-reload
sudo systemctl enable --now elhelp
systemctl status elhelp --no-pager
curl -fsS http://127.0.0.1:3000/api/health
```

## ٦) HTTPS (Caddy)

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
sudo cp /opt/elhelp-app/deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile     # ضع الدومين
sudo systemctl reload caddy
```

الدومين لازم يكون `A record` على IP السيرفر قبل تشغيل Caddy، وإلا فشل إصدار الشهادة.

### نطاق منفصل لمهندسي iPhone (موصى به)

أضف `A record` ثانيًا لـ`field.your-company.com` على نفس الـVPS، ثم أضف هذا الموقع في
`/etc/caddy/Caddyfile` بجانب نطاق المدير. الجذر يحوّل إلى واجهة المهندس، وتبقى طلبات `/api`
والملفات تمر إلى Node على الجهاز نفسه:

```caddyfile
field.your-company.com {
    @root path /
    redir @root /app/ 308
    encode zstd gzip
    reverse_proxy 127.0.0.1:3000 {
        header_up X-Forwarded-Proto {scheme}
        header_up Host {host}
    }
    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "strict-origin-when-cross-origin"
        -Server
    }
}
```

بعدها أعد تحميل Caddy، واستخدم `https://field.your-company.com/app/` على iPhone.
لأن النطاق مختلف عن لوحة المدير، لا تتشارك الصفحتان رموز الجلسات المخزنة في المتصفح.

## ٧) الجدار الناري

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

المنفذ `3000` يبقى مغلقًا من الخارج: Caddy هو الواجهة الوحيدة.

## ٨) النسخ الاحتياطي

```bash
sudo cp /opt/elhelp-app/scripts/backup-sqlite.sh /usr/local/bin/elhelp-backup
sudo chmod +x /usr/local/bin/elhelp-backup
sudo DB_PATH=/var/lib/elhelp/mandoub.db /usr/local/bin/elhelp-backup   # تجربة يدوية
sudo crontab -e    # 30 2 * * * DB_PATH=/var/lib/elhelp/mandoub.db /usr/local/bin/elhelp-backup
```

النسخ تُحفظ مضغوطة، **وليست مشفّرة بالسكربت**، في `/var/lib/elhelp/backups`. احمِ المجلد والنسخ وشفر التخزين أو النسخ وفق سياسة المؤسسة، وراقب نجاح المهمة واختبر الاستعادة. الحذف الافتراضي يستهدف الملفات الأقدم من ١٤ يومًا عند تشغيل المهمة؛ لا يضمن مدة قصوى إذا توقفت أو فشلت.

> **اتأكد من النسخة الأولى بعينك** بعد تثبيت السكربت، وجرّب استعادتها إلى قاعدة اختبار معزولة (وليس قاعدة التشغيل). لا تستخدم نجمة مع `zcat`: قد تدمج عدة نسخ معًا في ملف غير صالح. اختر ملفًا واحدًا من القائمة:
>
> ```bash
> sudo ls -lh /var/lib/elhelp/backups
> # استبدل الاسم التالي باسم نسخة واحدة فعلية من القائمة
> sudo gzip -t /var/lib/elhelp/backups/mandoub-YYYY-MM-DD_HHMM-ID.db.gz
> ```
>
> اختبار الضغط لا يغني عن تجربة استعادة وفحص المحتوى دوريًا. أي نسخة مفكوكة تحتوي بيانات حساسة وتحتاج مكانًا خاصًا وصلاحيات محدودة وحذفًا آمنًا حسب سياسة المؤسسة.
**لا تنسخ ملف SQLite بـ`cp` أثناء العمل** — استخدم السكربت (`VACUUM INTO`) لضمان نسخة متسقة.

## ٩) التحديث

```bash
cd /opt/elhelp-app
sudo -u elhelp git pull
sudo -u elhelp npm ci
sudo -u elhelp npm run build
sudo systemctl restart elhelp
```

### المصادقة الثنائية للمدير (اختياري، مستحسن)

```bash
cd /opt/elhelp-app
npm run totp                       # يطبع ADMIN_TOTP_SECRET ولينك للمصادقة
sudo -u elhelp nano /opt/elhelp-app/server/.env   # الصق المفتاح في ADMIN_TOTP_SECRET
sudo systemctl restart elhelp
```

- بعدها دخول المدير من اللوحة بيطلب الستة أرقام من تطبيق المصادقة.
- **احتفظ بالمفتاح في مدير كلمات المرور:** لو ضاع، الحل الوحيد هو حذفه من `server/.env`
  وإعادة التشغيل من على السيرفر.
- الدخول بـGoogle/Apple للمدير مش بيطلب الرمز (حماية جوجل/آبل نفسها هي العامل التاني).

### التأكد بعد كل تحديث (١٣٥ فحصًا على السيرفر الحقيقي)

```bash
cd /opt/elhelp-app
BASE=https://tracking.your-company.com ADMIN_EMAIL=admin@your-company.com \
  ADMIN_PASSWORD='كلمة-مرور-المدير' npm run smoke
```

- بيفحص الخصوصية وCSP، الدخول والصلاحيات، ربط الجهاز، الوردية والزيارة والنتيجة المتأخرة،
  التقارير والتصدير، حذف الحساب، والقناة اللحظية — كله عبر HTTP زي التطبيقين بالظبط.
- وبيفحص **القائمة** اللي بنيناها الأسبوع ده: إن السعر وملاحظة المكتب **ما يوصلوش للتليفون أصلًا**
  (مفتاح `prices` مش موجود في الرد، مش فاضي)، إن الصنف الموقوف والموقوف عليه العميل **يخرجوا من
  قائمة الميدان حتى لو العميل طلب `includeInactive=1`**، وإن الزيارة **بتتسجل على `customerId` من القائمة** مش على اسم
  مكتوب بإيد المندوب. دي حاجات الداشبورد يقدر يصلحه حد بالرفريش، واللي اتقال من التليفون
  قدام العميل ما بيرجعش.
- **بيعمل حساب مهندس جديد في كل تشغيل** (بريد فيه التاريخ)، وكمان صنف وعميل باسم `smoke …` فيه التاريخ:
  الصنف بيتحذف في آخر الفحص، والعميل **بيتوقّف** مش بيتحذف (عليه زيارات الفحص، والحرس بيرفض حذف عميل
  عليه تاريخ — وده نفسه فحص في السكريبت) فالأفضل تشغّله على نسخة من قاعدة البيانات أو تمسح الحساب بعده؛
  ما بيمسحش أي بيانات تانية.
- لو فحص فشل، اسم الفحص هو التقرير: `FAIL ... → السبب` وبعدها `exit 1` (ينفع في cron/CI).

## ١٠) موقع مهندس iPhone

يُبنى تلقائيًا مع `npm run build` ويُقدَّم من `/app/`؛ استخدم النطاق المنفصل الموصى به أعلاه
(`https://field.your-company.com/app/`). صفحة المهندس تستخدم تسجيل الدخول كـ`rep`، وواجهات API
تظل محمية بالجلسة وصلاحية الدور نفسها المستخدمة في التطبيق الأصلي.

**قيد GPS في Safari:** الموقع الجغرافي يحتاج HTTPS وإذنًا صريحًا. iOS قد يوقف صفحة الويب عند
قفل الشاشة أو الانتقال لتطبيق آخر، لذلك يجب أن يظل Safari مفتوحًا والشاشة نشطة أثناء الوردية.
النسخة الويب لا تملك تتبعًا في الخلفية مكافئًا لتطبيق Android الأصلي؛ اختبرها على iPhone فعلي
قبل اعتماد سير العمل الميداني. شاشة بدء الوردية تعرض هذا القيد أيضًا.

## ١١) تطبيق Android (APK)

الدليل الكامل في [`BUILD-APK.md`](BUILD-APK.md). أسرع طريق:

```bash
cd mobile
echo "EXPO_PUBLIC_API_URL=https://tracking.your-company.com" > .env
cd .. && ./scripts/build-apk.sh https://tracking.your-company.com
# الناتج: mobile/dist-android/elhelp-engineer-1.0.0-release.apk
```

- العنوان بيتحرق وقت البناء، فلازم يكون الدومين النهائي (HTTPS) مش `localhost`.
- البناء بيربط عنوان http تلقائيًا كمسموح (cleartext) لو السيرفر لسه بدون شهادة؛ مع HTTPS
  الإعداد بيرجع للوضع الآمن.
- على الهاتف: اسمح بالموقع **«السماح دائمًا»**، ومن إعدادات البطارية اختر **«بدون قيود»**،
  وإلا سيوقف أندرويد التتبع في الخلفية.
