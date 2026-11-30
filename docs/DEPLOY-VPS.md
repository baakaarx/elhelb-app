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
- قاعدة الإنتاج الجديدة تبدأ بمدير فقط: لا تُنشأ أنواع أسعار أو عملاء أو أصناف افتراضية. أضف
  أنواع الأسعار وبيانات النشاط من اللوحة بعد النشر؛ إعادة تشغيل السيرفر لا تمسح بيانات قائمة.
- `ALLOWED_ORIGINS` قائمة للأصول المتقاطعة فقط؛ لوحة المدير وموقع المهندس في هذا النشر يستخدم كل منهما API من أصله نفسه ولا يحتاجان إلى CORS. لا تضف نطاقًا لمجرد وجوده.
- `TRUST_PROXY`: اتركه `loopback` مع Caddy على نفس الجهاز. لو السيرفر خلف Docker أو Proxy آخر
  اضبطه على `1` أو نطاق الشبكة — بدونه كل الطلبات تظهر من `127.0.0.1` فيصطدم الفريق كله بحد
  محاولات الدخول معًا. راجع [`docs/SECURITY.md`](SECURITY.md).

### مراقبة تنظيف السجلات

`RETENTION_DAYS` يحدد مدة السجلات المشمولة بالتنظيف، ومنها الموقع والتقارير والزيارات؛ الافتراضي ٣٦٥ يومًا. **سجل التدقيق لا يُحذف تلقائيًا** وقد يتضمن إحداثيات وبيانات حساسة: راقب نمو قاعدة البيانات، قيّد الوصول وراجع الالتزامات القانونية وسياسة الخصوصية مع المختص. التغيير لا يستعيد سجلات حُذفت سابقًا، ولا يحمي من تشغيل إصدار قديم ما زال ينظفها؛ حدّث كل عمليات السيرفر قبل الاعتماد عليه. الإعداد ليس سياسة للدفتر المالي أو الطلبيات أو النسخ الاحتياطية. راجع المدة مع مسؤول الخصوصية والامتثال قبل تعديلها، ولا تحذف سجلات يدويًا لتجاوز مشكلة دون قرار ونسخة احتياطية مجرّبة.

يُنفّذ التنظيف عند بدء السيرفر ثم كل ساعة. فشل البداية يمنع التشغيل؛ أما فشل دورة لاحقة فيُسجَّل ويبقي السيرفر يعمل، وقد تكون بعض خطوات الدورة اكتملت وأخرى لم تكتمل، وبالتالي قد تبقى بيانات بعد المدة. لوحة المدير تعرض تحذيرًا عند فشل آخر دورة، ويختفي فقط بعد نجاح دورة لاحقة. الحالة في ذاكرة عملية السيرفر الحالية فقط، وليست سجل مراقبة دائمًا أو ضمانًا لحالة كل العمليات في نشر متعدد العمليات؛ راقب سجلات كل عملية مستقلًا.

عند ظهور التحذير، اطلب من فريق التشغيل مراجعة سجل `[cleanup]`، مساحة القرص والأذونات وأقفال قاعدة البيانات، وإصلاح السبب ثم التحقق من نجاح المحاولة التالية. لا تعرض تفاصيل السجلات للعموم؛ اختبر الاستعادة على نسخة معزولة قبل أي إجراء على قاعدة الإنتاج. النسخ الاحتياطية لها سياسة ومراقبة منفصلتان في القسم ٧.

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

## ٨) النسخ الاحتياطي اليومي والشهري

المطلوب نسختان مستقلتان: **نسخة يومية تُحفظ ٣٠ يومًا**، و**نسخة شهرية تُحفظ ١٢ شهرًا تقويميًا** (الشهر الحالي و١١ شهرًا قبله). السكربت لا يفعّل نفسه: بعد تجهيز السيرفر يجب على مسؤول التشغيل إعداد الجدولة والتحقق من نتيجتها. لا تستخدم قاعدة التشغيل للاختبارات أو للاستعادة التجريبية.

```bash
# على السيرفر بعد ضبط DB_PATH ومجلد النسخ على قرص دائم وحماية صلاحياته:
sudo DB_PATH=/var/lib/elhelp/mandoub.db BACKUP_ROOT=/var/lib/elhelp/backups /opt/elhelp-app/scripts/backup-scheduled.sh daily
sudo DB_PATH=/var/lib/elhelp/mandoub.db BACKUP_ROOT=/var/lib/elhelp/backups /opt/elhelp-app/scripts/backup-scheduled.sh monthly
sudo crontab -e
# أضف السطرين الآتيين بعد التحقق من مسار node وflock والمنطقة الزمنية للسيرفر:
# 30 2 * * * DB_PATH=/var/lib/elhelp/mandoub.db BACKUP_ROOT=/var/lib/elhelp/backups /opt/elhelp-app/scripts/backup-scheduled.sh daily >> /var/log/elhelp-backup.log 2>&1
# 45 2 1 * * DB_PATH=/var/lib/elhelp/mandoub.db BACKUP_ROOT=/var/lib/elhelp/backups /opt/elhelp-app/scripts/backup-scheduled.sh monthly >> /var/log/elhelp-backup.log 2>&1
```

كل فشل مجدول يكتب سطرًا منظمًا مثل `backup_failed mode=daily status=1 at=...` إلى stderr؛ إعادة توجيه cron أعلاه تحفظه في `/var/log/elhelp-backup.log`، ورمز الخروج غير الصفري يظل ظاهرًا لمشغّل الجدولة. راجع السجل بعد التشغيل، ونبّه فريق التشغيل عبر آلية مراقبة السجلات الموجودة لديكم إن كانت مهيأة. **لا يرسل التطبيق بريدًا أو Push عند فشل النسخ، ولا توجد مراقبة تلقائية لتوقف cron**؛ لا تعتبر `/api/health` فحصًا للنسخ، فهو يؤكد فقط أن API يرد. كذلك توقف الخادم نفسه لا يستطيع تنبيه المدير من داخله: استخدم حالة `systemd` وفحص HTTP الحالي، وأي تنبيه خارجي يتطلب إعدادًا منفصلًا من مسؤول التشغيل.

أوقات cron أعلاه **حسب ساعة السيرفر**؛ تحقق من إعداد المنطقة الزمنية والساعة قبل التفعيل. أسماء النسخ تستخدم `Africa/Cairo` افتراضيًا؛ يمكن ضبط `BACKUP_TIMEZONE` لمنطقة زمنية أخرى متوافقة مع جدول السيرفر. يلزم Node 22.13+ و`gzip` و`flock`. القفل يمنع تشغيل نسختين معًا؛ فشل القفل أو النسخ يرجع خطأ ويحتاج تنبيهًا ومتابعة، ولا يُعاد تشغيله تلقائيًا بالسكربت.

كل مهمة تكتب في مجلدها `daily` أو `monthly`. تُنشأ نسخة SQLite متسقة بـ`VACUUM INTO` وتُفحص سلامتها والضغط قبل نشرها، ثم فقط تُحذف النسخ الأقدم حسب سياسة مجلدها. الاحتفاظ الشهري محسوب بالأشهر التقويمية، لا بعدد الملفات؛ لو تكررت المحاولة تبقى كل نسخ الأشهر المسموحة. إذا توقفت المهمة أو فشلت فقد تتجاوز النسخ مدة الاحتفاظ ولا تُنشأ نسخة جديدة؛ راقب نجاح كل تشغيل ومساحة القرص وساعة السيرفر. الاستدعاء القديم المباشر لـ`backup-sqlite.sh` يبقى مستقلًا ويستخدم `KEEP_DAYS` الافتراضي ١٤، فلا تخلطه مع مجلدي الجدولة.

**النسخ مضغوطة وليست مشفرة، وتبقى على السيرفر نفسه افتراضيًا.** لحماية بيانات الشركة من فقد السيرفر أو سرقتها، يجب على IT إعداد نسخ خارجي مستقل ومشفّر بصلاحيات محدودة، ومراقبة نجاح نقله، وسياسة حفظ مفاتيح آمنة؛ لم يُنفذ نقل خارجي أو تشفير هنا. بعد أول نسخة وبصورة دورية، اختر ملفًا واحدًا واختبر ضغطه ثم استعده إلى قاعدة اختبار معزولة وافحص سلامته ومحتواه، لا فوق قاعدة التشغيل:

```bash
sudo ls -lh /var/lib/elhelp/backups/daily /var/lib/elhelp/backups/monthly
# استبدل الاسم بنسخة واحدة فعلية؛ لا تستخدم نجمة مع gzip.
sudo gzip -t /var/lib/elhelp/backups/daily/mandoub-YYYY-MM-DD_HHMM-ID.db.gz
```

اختبار الضغط وحده لا يكفي للاستعادة. أي قاعدة مفكوكة تحتوي بيانات حساسة وتحتاج مسارًا خاصًا وصلاحيات محدودة وحذفًا آمنًا حسب سياسة المؤسسة. لا تنسخ ملف SQLite الحي بـ`cp`.

## ٩) التحديث

```bash
cd /opt/elhelp-app
sudo -u elhelp git pull
sudo -u elhelp npm ci
sudo -u elhelp npm run build
sudo systemctl restart elhelp
```

بعد التحديث، تقبل واجهة السيرفر الزيارات ونتائجها والطلبيات المتأخرة حتى ٧ أيام (١٦٨ ساعة) من وقت كل عملية. يجب أن تقع بداية الزيارة داخل وردية مسجلة لصاحبها، وقد يغلق السيرفر الوردية بعد ١٨ ساعة صمت. مدة الجلسة وقواعدها لم تتغير؛ عند انتهائها يلزم الاتصال وتسجيل الدخول بنفس الحساب. تظل البيانات المرفوضة على الجهاز للمراجعة، ولا يعني ضبط النافذة ضمان العمل دون اتصال طوال الأسبوع. حدّث كل عمليات السيرفر، ثم تحقق بقاعدة اختبار معزولة ونسخة تطبيق حديثة قبل الاعتماد؛ اختبارات الويب لا تثبت سلوك Android الفعلي.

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

### فحص smoke على نسخة معزولة فقط

**لا تشغّل `npm run smoke` على السيرفر أو قاعدة الشركة، حتى عبر localhost.** الاختبار ينشئ ويغيّر ويحذف بيانات اختبار، ويحتاج سيرفرًا محليًا وقاعدة مستقلة قابلة للرمي وحساب مدير تجريبي. تأكد بنفسك أن منفذ السيرفر الذي تختاره لا يشير إلى بيانات العمل؛ فحص عنوان localhost والتأكيد ليسا إثباتًا لذلك.

بعد بناء المشروع، شغّل سيرفرًا تجريبيًا بقاعدة ومسار جديدين، ثم على نفس الجهاز استخدم مثلًا:

```bash
BASE=http://127.0.0.1:3114 ADMIN_EMAIL=admin@smoke.test \
  ADMIN_PASSWORD='كلمة-مرور-تجريبية' SMOKE_DISPOSABLE_DATABASE=1 npm run smoke
```

بدون التأكيد الصريح أو مع عنوان غير محلي يرفض السكربت البدء. لم يعد يحمّل بيانات المدير من `server/.env` ولم يعد يحاول حذف مدير الاختبار؛ اختبارات الخادم المعزولة تغطي حماية آخر مدير. الاختبار يترك بعض البيانات التجريبية ولا ينظف كل السجلات. لا تضع كلمات المرور في أوامر محفوظة في سجل الصدفة أو في المستودع.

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
./scripts/build-apk.sh https://tracking.your-company.com
# الناتج: mobile/dist-android/elhelp-engineer-1.0.0-release.apk
```

- السكربت يمرر العنوان للبناء ولا يستبدل `mobile/.env` أو إعدادات OAuth الموجودة. العنوان بيتحرق وقت البناء، فلازم يكون الدومين النهائي (HTTPS) مش `localhost`.
- البناء المحلي يسمح بـ HTTP للتجارب فقط، لكنه غير مشفر ويكشف الجلسات والبيانات للتنصت والتعديل. استخدم HTTPS موثوقًا للإنتاج. فتح اللوحة أو موقع المهندس من جهاز آخر على IP عبر HTTP قد يمنع Web Locks وميزات الأمان المطلوبة لحفظ العمليات؛ لا تعتمد عليه للإنتاج.
- على الهاتف: اسمح بالموقع **«السماح دائمًا»**، ومن إعدادات البطارية اختر **«بدون قيود»**،
  وإلا سيوقف أندرويد التتبع في الخلفية.

### تحديث حماية إنهاء الوردية المتأخر

حدّث **جميع عمليات السيرفر أولًا** ثم حدّث موقع المهندس وتطبيقات Android قبل الاعتماد على حماية طلب الإنهاء المتأخر. الإصدارات القديمة من التطبيق لا ترسل معرّف الوردية وتبقى على السلوك القديم للتوافق؛ والسيرفر القديم قد ينهي الوردية الحالية حتى مع طلب من تطبيق جديد. الإصدارات المختلطة لا توفر هذه الحماية. بعد التحديث اختبر بدء وإنهاء وردية على حساب وقاعدة اختبار، مع التأكد من حالة التتبع الفعلية على الجهاز.
