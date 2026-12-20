# حزمة التسليم — لمسؤول الـIT

**الإصدار: `v1.1.2`** · الريبو: `https://github.com/baakaarx/elhelb-app`

اقرأ القسم **٠** الأول (خمس دقايق) قبل أي أمر. الباقي مرتّب بالترتيب اللي هتشتغل بيه.

---

## ٠. إيه اللي هتركبه، في نص صفحة

**عملية Node واحدة**: Express + Socket.IO + ملف SQLite واحد.

- **اللوحة** (المدير) على `/`
- **موقع المهندس** على `/app/`
- **الـAPI** على `/api/`
- **قاعدة البيانات**: ملف واحد. مفيش Postgres ولا Redis ولا أي خدمة تانية.

**محتاجين خادم واحد.** مش محتاجين Kubernetes ولا موازن أحمال — وأسوأ حاجة تعملها إنك تشغّل
أكتر من نسخة على نفس الملف في نفس الوقت.

**حاجة واحدة لازم تتفق عليها من الأول:** الـWebSocket. اللوحة بتحدّث نفسها لحظيًا عبر Socket.IO،
فأي بروكسي في السكة لازم يباصّي الـ`Upgrade`. Caddy و Nginx بيعملوها، لكن لازم تتأكد.

**مفيش مواعيد نهائية ولا cron مطلوب منك.** التنظيف الدوري جوه العملية نفسها. النسخ الاحتياطي
بس هو اللي محتاج cron (القسم ٦).

---

## ١. السيرفر

| البند | الحد الأدنى | الموصى به |
|---|---|---|
| المعالج | ١ vCPU | ٢ vCPU |
| الذاكرة | ١ جيجا | ٢ جيجا |
| القرص | ١٠ جيجا | ٢٥ جيجا |
| النظام | Ubuntu 22.04 / 24.04 LTS | نفسه |
| الشبكة | IP عام + دومين | دومين (HTTPS تلقائي) |

**القرص:** المهندس الواحد بيبعت ٢٠٠٠–٤٠٠٠ نقطة موقع في اليوم. ٥ مهندسين لسنة ≈ **٦٠٠ ميجا–١ جيجا**
قاعدة بيانات. الصور (إيصالات التحصيل) بتبقى **جوه** القاعدة كمان، لحد ٤٠٠ ك.ب للصورة.
٢٥ جيجا مريحة؛ ١٠ كافية لو مش فيه صور كتير.

---

## ٢. طريقتين للتركيب — اختار واحدة

### (أ) Docker — **دي الموصى بها**

متفضّلش الطريقة دي لأنها كويسة، لكن لأنها **الوحيدة اللي بنختبرها آليًا في كل تغيير**:
الـCI بيبني الـimage ويشغّله فعليًا ويتأكد إنه بيرد على `/api/health`. مفيش Node على السيرفر،
ولا `npm ci`، ولا احتمال إن نسخة Node مختلفة تتصرف بشكل مختلف.

```bash
# ١) الكود
sudo mkdir -p /opt/elhelp-app && cd /opt/elhelp-app
sudo git clone https://github.com/baakaarx/elhelb-app.git .
sudo git checkout v1.1.2

# ٢) الصورة
sudo docker build -f server/Dockerfile -t elhelp:1.1.2 .

# ٣) مجلد البيانات — ده اللي بيتعمله backup
sudo mkdir -p /var/lib/elhelp && sudo chown 1000:1000 /var/lib/elhelp
```

`server/.env` (القسم ٣) بيتقرأ من الـimage كـ`env-file`:

```bash
sudo docker run -d --name elhelp --restart unless-stopped \
  --env-file server/.env \
  -e DB_PATH=/data/mandoub.db \
  -p 127.0.0.1:3000:3000 \
  -v /var/lib/elhelp:/data \
  elhelp:1.1.2
```

- `-p 127.0.0.1:3000:3000` — عمدًا على **loopback بس**. البورت مش مكشوف للعالم، وCaddy هو
  الوحيد اللي بيوصله. لو كشفته للعالم، حد يقدر يزوّر `X-Forwarded-For` ويتخطى حد المحاولات.
- `-v /var/lib/elhelp:/data` — القاعدة. **لو نسيت ده، كل البيانات تروح مع الحاوية.**
- العملية جوّه الحاوية شغالة بـuser `node` (UID 1000)، عشان كده المجلد بيتعمله chown لـ1000.

**التحديث:** `docker build` للـtag الجديد، `docker rm -f elhelp` ثم `docker run` تاني بنفس الأمر.
البيانات في المجلد، مش في الحاوية.

**التشغيل التلقائي مع السيرفر:** الـ`--restart unless-stopped` بيكفي. لو حبيت systemd، اعمله في
سطر واحد: `sudo systemctl enable docker`.

### (ب) Node مباشرة على السيرفر

لو مش مسموح Docker عندك. **الخطوات الكاملة في [`DEPLOY-VPS.md`](DEPLOY-VPS.md) الأقسام ٢–٦** —
مكتوبة ومجرّبة. الفرق بس إن `npm run build` بيحصل على السيرفر.

**ملاحظة مهمة للطريقة دي:** النسخة `v1.1.2` بتصلح عيب فقد بيانات في طابور الويب. **لازم** تكون
نسخة Node **٢٤ LTS** بالظبط زي `DEPLOY-VPS.md`، لأن `npm run build` بيعمل build لموقع المهندس
(bundle كبير) ومحتاج ذاكرة كافية. لو البناء فشل بـOOM، زوّد swap أو استخدم طريقة Docker.

---

## ٣. الإعدادات

```bash
sudo cp .env.example server/.env
sudo nano server/.env
sudo chmod 600 server/.env
```

**اللي لازم تغيّره:**

```ini
ADMIN_EMAIL=manager@your-company.com      # أول مدير
ADMIN_PASSWORD=<١٢ حرف على الأقل، فريدة>   # غيّرها بعد أول دخول من داخل اللوحة
ALLOWED_ORIGINS=https://tracking.your-company.com
PRIVACY_CONTACT=privacy@your-company.com
```

**اللي تسيبه زي ما هو:**

```ini
DB_PATH=/data/mandoub.db        # مسار الحاوية؛ لو Node مباشرة: /var/lib/elhelp/mandoub.db
TRUST_PROXY=loopback            # بس لو البروكسي على نفس الجهاز. التفاصيل تحت.
HOST=127.0.0.1                  # لو Caddy على نفس الجهاز — يقفل البورت تمامًا من برّه
```

**`TRUST_PROXY` — ده اللي بيفرق بين نشر سليم ونشر مكشوف:** القيمة `loopback` بتصدّق هيدر
`X-Forwarded-For` **بس** من نفس الجهاز. لو حطيت `1`، أي حد يقدر يزوّره، ويتخطى حد المحاولات،
ويزوّر عنوانه في سجل التدقيق. لو البروكسي على مضيف تاني، حط نطاقه بالتحديد (`10.0.0.0/8`)
**مش** `1`.

**مفيش CORS مطلوب للوحة أو الموقع** — كل واحد بيستخدم API من نفس الأصل. متضيفش نطاق
في `ALLOWED_ORIGINS` لمجرد وجوده.

**iPhone:** المهندسين على iPhone محتاجين نطاق فرعي منفصل (`field.your-company.com`) مش `/app`.
تخزين الجلسة في المتصفح مرتبط بالأصل، والفصل بيمنع مشاركة الجلسة مع جلسة المدير.

---

## ٤. HTTPS

Caddy هو الأسهل — شهادة تلقائية من Let's Encrypt، ملف إعداد جاهز.

```bash
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https curl
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update && sudo apt install -y caddy
sudo cp deploy/Caddyfile /etc/caddy/Caddyfile
sudo nano /etc/caddy/Caddyfile      # ضع الدومين مكان tracking.example.com
sudo systemctl reload caddy
```

الـ`Caddyfile` الجاهز بيعمل تلات حاجات مهمة: بيباصّي الـ`Upgrade` (عشان الـSocket.IO)،
وبيحط HSTS و`X-Content-Type-Options`، وبيشيل هيدر `Server`.

**بعدها لازم تختبر الـWebSocket** (القسم ٧) — ده أكتر حاجة بتتكسر في التركيب.

---

## ٥. التحقق بعد التركيب

كل أمر من دول لازم ينجح. الكوماندات مكتوبة عشان تتنسخ زي ما هي، **واتجرّبت فعلًا** على
`v1.1.2`: `{"ok":true}` للـhealth، `200 text/html` للوحة والموقع، و`404` للأصل الناقص.

```bash
# ١) العملية شغالة
sudo docker ps --filter name=elhelp          # أو: systemctl status elhelp

# ٢) السيرفر بيرد
curl -fsS http://127.0.0.1:3000/api/health
# متوقع: {"ok":true,...}

# ٣) اللوحة بتتحمّل HTML فعليًا (مش صفحة بيضاء)
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:3000/
# متوقع: 200 text/html

# ٤) موقع المهندس
curl -fsS -o /dev/null -w '%{http_code} %{content_type}\n' http://127.0.0.1:3000/app/
# متوقع: 200 text/html

# ٥) أصل مش موجود بيرجع 404 مش صفحة بيضاء
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/app/لا-يوجد.js
# متوقع: 404

# ٦) HTTPS
curl -fsS https://tracking.your-company.com/api/health

# ٧) WebSocket — الأهم
curl -fsS -o /dev/null -w '%{http_code}\n' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  https://tracking.your-company.com/socket.io/?EIO=4\&transport=websocket
# متوقع: 400 أو 426 — أي حاجة غير 502/504
#   400/426 = البروكسي باصّى الـUpgrade صح والسيرفر رد عليه
#   502/504 = البروكسي مش عارف يوصل — المشكلة في Caddy/Nginx
```

**بعد كده افتح اللوحة في المتصفح، سجّل دخول بالمدير، وأضف مهندس واحد.** ده بيثبت إن
قاعدة البيانات بتتكتب فعلًا مش بتقرا بس.

---

## ٦. النسخ الاحتياطي — **متسيبهوش لآخر يوم**

القاعدة كلها ملف واحد. سكربت جاهز بيستخدم `VACUUM INTO` (نسخة متسقة والقاعدة شغالة):

⚠️ **السكربت ده محتاج `node` على السيرفر** (`node:sqlite`، Node 22+). **لو مشيت بطريقة Docker
وما عندكش Node، متشغّلوش** — نفّذ نفس الفكرة بأمر docker، وأبسط شكل:

```bash
sudo mkdir -p /var/lib/elhelp/backups
sudo tee /usr/local/bin/elhelp-backup-docker >/dev/null <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
umask 077
mkdir -p /var/lib/elhelp/backups
STAMP=$(date +%Y-%m-%d-%H%M)
# VACUUM INTO = نسخة متسقة والقاعدة شغالة. مفيش توقف.
docker exec elhelp node --input-type=module -e "
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync('/data/mandoub.db');
  db.exec(\"VACUUM INTO '/data/backups/elhelp-${STAMP}.db'\");
  db.close();
"
gzip -f "/var/lib/elhelp/backups/elhelp-${STAMP}.db"
find /var/lib/elhelp/backups -name 'elhelp-*.db.gz' -mtime +30 -delete
EOF
sudo chmod 700 /usr/local/bin/elhelp-backup-docker
sudo /usr/local/bin/elhelp-backup-docker          # جرّبه الآن
sudo ls -la /var/lib/elhelp/backups/              # لازم تلاقي elhelp-<تاريخ>.db.gz
```

الأمر ده **اتجرّب فعليًا**: بيعمل نسخة، بيضغطها، وبيتأكد إن الصفوف موجودة بعد فك الضغط.
بيحتفظ بـ٣٠ يوم وبيمسح الأقدم.

**لو عندك Node على السيرفر** (الطريقة ب، أو Docker + Node)، فيه سكربت أوسع في الريبو
بيفحص النسخة بعد ما يكتبها وبيفشل بصوت عالي لو حصلت مشكلة:

```bash
sudo cp scripts/backup-sqlite.sh /usr/local/bin/elhelp-backup
sudo chmod 700 /usr/local/bin/elhelp-backup
sudo DB_PATH=/var/lib/elhelp/mandoub.db /usr/local/bin/elhelp-backup
```

```bash
# كل يوم ٢ صباحًا
sudo crontab -e
0 2 * * * DB_PATH=/var/lib/elhelp/mandoub.db /usr/local/bin/elhelp-backup >> /var/log/elhelp-backup.log 2>&1
```

السكربت بياخد `DB_PATH` و`BACKUP_DIR` من البيئة، والافتراضي `BACKUP_DIR` هو
`/var/lib/elhelp/backups`. **لو مشيت بطريقة Docker، `DB_PATH` على السيرفر لسه
`/var/lib/elhelp/mandoub.db`** — الحاوية بتشوفه `/data` جواها، لكنه نفس الملف على القرص.
السكربت بيشتغل من بره الحاوية عادي، و`VACUUM INTO` بيقرا الملف بأمان والقاعدة شغالة.

بيحتفظ بـ٣٠ يوم افتراضيًا (`scripts/backup-retention.mjs`) وبيمسح الأقدم.

**نسخة ما اتجرّبتش مش نسخة.** مرة كل شهر: خد نسخة على جهاز تاني، شغّل التطبيق عليها، وتأكد إن
البيانات اللي فيها بتظهر. لو ملحقتش، النسخ مش بتشتغل ومش هتعرف ده غير يوم الحاجة.

**الاستعادة:**
```bash
sudo docker stop elhelp
# السكربت بيكتب نسخة مضغوطة (.gz) ومعه checksum — فكها وأتحقق منها:
ls -la /var/lib/elhelp/backups/
sudo gunzip -c /var/lib/elhelp/backups/mandoub-<التاريخ>.db.gz > /var/lib/elhelp/mandoub.db
sudo chown 1000:1000 /var/lib/elhelp/mandoub.db
sudo docker start elhelp
curl -fsS http://127.0.0.1:3000/api/health
```

---

## ٧. أعطال متوقعة — وإيه اللي تعمله

| العلامة | السبب | الحل |
|---|---|---|
| الصفحة بتتحمّل بس مفيش تحديث لحظي | `Upgrade` مش بيتباصّى | راجع الـ`reverse_proxy` في Caddy. أمر التحقق ٧ فوق. |
| `502` من Caddy | السيرفر مش شغال أو `HOST` غلط | `docker logs elhelp`. لو `HOST=127.0.0.1` والحاوية، ده بيشتغل عادي جوه الحاوية. |
| `ENOTFOUND` أو قاعدة البيانات مش بتُفتح | مجلد `/data` مش متعمول chown | `sudo chown 1000:1000 /var/lib/elhelp` |
| كل البيانات اختفت بعد إعادة تشغيل الحاوية | الـ`-v` مش موجود | البيانات كانت جوه الحاوية. رجّع من backup، وضيف الـ`-v`. |
| ٤٢٩ Too Many Requests لكل المستخدمين | `TRUST_PROXY=1` والبروكسي غلط — كل الطلبات بتتحسب من IP واحد | رجّعه `loopback`، أو حط نطاق البروكسي بالتحديد |
| اللوحة بتفتح على السيرفر بس مش من برّه | فايروول | `sudo ufw allow 80,443/tcp` |

**الحاجة الوحيدة اللي مش هتلاقيها في التطبيق:** لو مهندس قال «الشغل اختفى» — **قبل أي حاجة**
خد `localStorage` (المفتاح `mandoub.outbox`) وIndexedDB من تليفونه. الإصدار اللي قبل `v1.1.2`
كان بيفقد شغل في الطابور، ومحتاجين الأدلة قبل ما تتمسح.

---

## ٨. الـAPK للأندرويد

`v1.1.2` **مش** بيجي معها APK جاهز. لو المهندسين هيستخدموا متصفح، مش محتاجين حاجة.

لو عايزين التطبيق الأصلي: [`BUILD-APK.md`](BUILD-APK.md) فيه الخطوات، ومحتاج **مفتاح توقيع**
(`scripts/create-keystore.mjs`). **خُد نسخة من المفتاح وكلمة سره في مكان آمن** — لو ضاع،
مش هتقدر تحدّث التطبيق على الأجهزة اللي نزّلته، وده مش حاجة تتصلح بعدين.

---

## ٩. اللي **مش** موجود ومحتاج قرار

مش هسيبك تكتشفه في الإنتاج:

- **مفيش اختيار متعدد للنسخ.** عملية واحدة بس. لو شغّلت نسختين على نفس ملف SQLite، البيانات
  هتتلف. لا تعمل scale-out.
- **مفيش Redis ولا طابور خارجي.** كل حاجة في القاعدة. لو العملية وقعت، بترجع.
- **مفيش مراقبة مدمجة غير `/api/health`.** راقب العملية والقرص بنفسك.
- **الصور جوه القاعدة.** لو استهلكت مساحة كبيرة، راجع `GET /api/storage` (كمدير) —
  بيرجّع حجم القاعدة والمساحة القابلة للاسترجاع وأكبر الجداول.
- **سجل التدقيق مش بيتمسح تلقائيًا** (عن قصد، للامتثال). القاعدة هتكبر. راجع
  [`SECURITY.md`](SECURITY.md) قبل ما تقرر أي مدة احتفاظ.

---

## ١٠. لو حصلت مشكلة وقت التركيب

ابعتلي دي مع أي طلب:

```bash
sudo docker logs elhelp --tail 100
curl -s http://127.0.0.1:3000/api/health
node -v 2>/dev/null; docker --version
```

والملف ده كله باقي في الريبو على المسار `docs/تسليم-للـIT.md` — لو عدّلته، عدّله هناك.

**لو حابب تختصر:** الأربعة دول بيقولوا ٩٠٪ من الحالة:

```bash
sudo docker logs elhelp --tail 100     # السيرفر بيقول إيه
curl -s http://127.0.0.1:3000/api/health
sudo docker ps -a --filter name=elhelp # الحاوية بترجع؟
df -h /var/lib/elhelp                  # القرص فيه مكان؟
```
