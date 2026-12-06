# بناء APK من Android Studio — الخطوات الكاملة

> **قبل أي حاجة:** `mobile/android/` مش موجود في المشروع. `expo prebuild` هو اللي بيولّده، **ولازم يتولّد قبل ما تفتح Android Studio**. لو فتحت Studio والمجلد مش موجود، مش هتلاقي حاجة تفتحها.

---

## ٠. المتطلبات

| # | الحاجة | علامة |
|---|---|---|
| ٠.١ | Node.js **22.13 أو أحدث** — `node --version` | ⬜ |
| ٠.٢ | Android Studio مفتوح مرة واحدة على الأقل (عشان ينزّل الـSDK) | ⬜ |
| ٠.٣ | من Studio: **SDK Platform 35** + **Build-Tools** + **Platform-Tools** | ⬜ |

**التأكد من الـSDK:** Android Studio ← Settings ← Languages & Frameworks ← Android SDK.
سجّل المسار (غالبًا `C:\Users\mo.ai\AppData\Local\Android\Sdk`).

---

## ١. جهّز المشروع (PowerShell — مش Studio)

```powershell
cd C:\Users\mo.ai\StudioProjects\elhelp-app

# اتأكد إنك على أحدث نسخة
git pull origin main
git log --oneline -1        # لازم يبدأ بـ 41f3548 أو أحدث

npm ci
```

`⬜` `npm ci` خلص من غير أخطاء؟

---

## ٢. اعرف عنوان السيرفر

الموبايل **مش** هيشوف `localhost` بتاعك. لازم الـIP من `ipconfig`:

```powershell
ipconfig
```

من الـ**Wi-Fi** adapter: `IPv4 Address` = `55.0.55.70` في حالتك.

`⬜` الـIP: `______________`

> ⚠️ **`localhost` مرفوض.** سكربت البناء بيرفضه صراحةً لأن الموبايل بيفسّره كأنه هو نفسه، مش اللاب.

---

## ٣. ولّد مشروع Android — **الخطوة الحاسمة**

```powershell
cd mobile

$env:EXPO_PUBLIC_API_URL = "http://55.0.55.70:3000"
npx expo prebuild --platform android --no-install
```

⏱️ **٢–٥ دقايق.**

**بعدها لازم تلاقي:** `mobile\android\` فيه `gradlew.bat` و`settings.gradle`.

`⬜` المجلد اتولّد؟ `⬜` فيه `gradlew.bat`؟

> **الـAPI URL لازم يكون موجود وقت الـprebuild** — لأن `app.config.ts` بيقراه ويحطه في `extra.apiUrl`. لو نسيت، التطبيق هيطلع من غير عنوان.

---

## ٤. افتحه في Android Studio

**طريقة (أ) — من الـwizard:**
1. Android Studio ← **Open**
2. اختار **`C:\Users\mo.ai\StudioProjects\elhelp-app\mobile\android`**
   > ⚠️ **`mobile\android` نفسها — مش** `elhelp-app` ومش `mobile`
3. استنى **Gradle Sync** (أول مرة **٥–١٥ دقيقة**، بينزّل dependencies)
4. لو ظهرت رسالة عن Gradle JDK: **Settings ← Build Tools ← Gradle ← Gradle JDK** → اختار **JBR 17** أو **21** (اللي جوه Studio)

`⬜` Gradle Sync خلص بنجاح (مش `failed`)؟

**طريقة (ب) — من PowerShell، Studio بياخد التغييرات لوحده:**

```powershell
cd C:\Users\mo.ai\StudioProjects\elhelp-app\mobile\android
.\gradlew.bat assembleRelease
```

**الطريقة (ب) أسرع وبيدي رسالة خطأ أوضح.** استخدمها لو (أ) علّقت.

---

## ٥. ابني

في Android Studio: **Build ← Build Bundle(s) / APK(s) ← Build APK(s)**

**أو** Alt+F12 (Terminal) جوه Studio:

```powershell
.\gradlew.bat assembleRelease
```

**أو** من PowerShell الخارجي:

```powershell
.\gradlew.bat assembleRelease
```

⏱️ **٣–١٠ دقايق** بعد ما يكون Gradle Sync خلص.

---

## ٦. الناتج فين

```
mobile\android\app\build\outputs\apk\release\app-release.apk
```

فسيبه أو: **Build ← APK(s) ← Show in Explorer**

`⬜` الملف موجود؟ `⬜` حجمه كام؟ `________ MB`

> **التوقيع:** مفيش `keystore.properties` ⇒ الـAPK بيتوقّع بـ**debug key**. ده **شغال للتجربة**، بس **جوجل بلاي بيرفضه**. للنشر: `npm run keystore` (مرة واحدة) ثم أعد البناء.

---

## ٧. ثبّته على الموبايل

**بالكابل:**
```powershell
adb devices                          # لازم يظهر جهازك
adb install -r mobile\android\app\build\outputs\apk\release\app-release.apk
```

**أو** انسخ الـAPK للموبايل وافتحه (هيطلب «تثبيت من مصادر غير معروفة» — اسمح).

`⬜` اتثبت؟

---

## ٨. اتأكد إن الموبايل شايف السيرفر

السيرفر لازم يشتغل **قبل** ما تفتح التطبيق:

```powershell
cd C:\Users\mo.ai\StudioProjects\elhelp-app

$env:DB_PATH        = "C:\temp\manboub-dev.db"
$env:PORT           = "3000"
$env:ADMIN_EMAIL    = "admin@test.local"
$env:ADMIN_PASSWORD = "AdminPassword123!"
$env:ALLOWED_ORIGINS = "http://55.0.55.70:3000"
npm run start -w @mandoub/server
```

**اختبار من الموبايل:** افتح المتصفح على `http://55.0.55.70:3000/api/health`
- ✅ طلّع JSON ⇒ الشبكة سليمة
- ❌ مش فاتح ⇒ عزل شبكة. الحل:

```powershell
adb reverse tcp:3000 tcp:3000
```

> ⚠️ لو استخدمت `adb reverse`، التطبيق لازم يكون اتبنى بـ**IP** مش `localhost` — `adb reverse` بيخلّي المنفذ على الموبايل، بس الـIP الصريح أضمن. جرّب `http://55.0.55.70:3000` الأول، و`adb reverse` وقت الحاجة.

---

## ٩. حل المشاكل

| الرسالة | السبب | الحل |
|---|---|---|
| `SDK location not found` | `ANDROID_HOME` مش مضبوط | `local.properties` في `mobile\android\` فيه `sdk.dir=C\:\\Users\\mo.ai\\AppData\\Local\\Android\\Sdk` |
| `Unsupported class file major version` | Gradle JDK غلط | Studio ← Gradle JDK ← **JBR 17/21** |
| `Could not find com.elhelb.mandoub` | فتحت المجلد الغلط | افتح `mobile\android` بالتحديد |
| `expo prebuild failed` | `node_modules` ناقصة | `npm ci` في الجذر الأول |
| التطبيق «لا يوجد اتصال» | الـAPI URL غلط أو السيرفر واقف | اتأكد من خطوة ٨ |
| `INSTALL_FAILED_UPDATE_INCOMPATIBLE` | نسخة قديمة بتوقيع تاني | `adb uninstall com.elhelb.mandoub` ثم ثبّت |
| Gradle بينزّل ببطء | أول مرة | عادي — بعد كده من الكاش |

---

## ١٠. الفرق بين Android Studio والسكربت

المشروع فيه سكربت بيعمل كل ده تلقائيًا:

```powershell
npm run build:apk -- http://55.0.55.70:3000
```

| | السكربت | Android Studio |
|---|---|---|
| prebuild | تلقائي | يدوي (خطوة ٣) |
| Gradle | تلقائي | لازمة |
| تشوف الأخطاء | في الكونسول | GUI + Logcat |
| تصحيح تفاعلي | ❌ | ✅ (Logcat, Layout Inspector) |
| APK للتجربة | ✅ | ✅ |

**نصيحة:** لو السكربت اشتغل، استخدمه — أسرع. Studio مفيد لو عايز **تشوف** اللي بيحصل أو تنقّح.

---

## ١١. بعد ما التطبيق يشتغل

افتح `docs/ANDROID-DEVICE-TEST.md` وابدأ بأهم بند:

> **٤.٣ — اقفل الشاشة وامشي ٣–٤ دقايق، شوف الخريطة على اللاب.**

ده البند اللي كل المراجعات فشلت تأكده، ومستحيل يتعرف من الكود.
