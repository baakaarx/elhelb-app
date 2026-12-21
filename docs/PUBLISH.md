# النشر على Google Play و App Store

الملف ده قائمة تنفيذ (checklist) — كل بند إما جاهز في الكود أو خطوة بتعملها مرة واحدة في حساب المتجر.

**خطة التوزيع الحالية:** APK لمهندسي Android وموقع مهندس مخصص لمهندسي iPhone؛ لا يُبنى IPA أو
يُستخدم TestFlight الآن. أقسام App Store أدناه مرجع مستقبلي فقط، وليست خطوات مطلوبة للإصدار الحالي.

---

## ١) الحاجات اللي المشروع بقى موفّرها

| المتطلب من المتجرين | الحل في المشروع |
| --- | --- |
| **حذف الحساب من داخل التطبيق** | `DELETE /api/me` + شاشة «حسابي ← حذف الحساب» في الموبايل و«هويتي ← حذف الحساب نهائيًا» في اللوحة |
| **رابط حذف الحساب على الويب** (شرط Google Play) | `https://<دومين-السيرفر>/delete-account` — صفحة عربية تعمل بدون التطبيق وبدون تسجيل دخول |
| **رابط سياسة خصوصية عام** | `https://<دومين-السيرفر>/privacy` — صفحة عربية مولّدة من إعداد السيرفر الفعلي |
| **موافقة صريحة على الموقع** | شاشة موافقة داخل التطبيق (إصدار 1.0) + مؤشر دائم أثناء التسجيل |
| **توقيع وتوزيع** | `npm run keystore` + `npm run build:aab` (وAPK للتوزيع الداخلي) |
| **بناء سحابي لـiOS** | `mobile/eas.json` جاهز (profile `production` = AAB / iOS release) |
| **فصل واجهات الاستخدام** | مهندسو Android يستخدمون APK؛ مهندسو iPhone يستخدمون موقع المهندس على أصل مستقل، والمديرون لوحة ويب منفصلة؛ الخادم يقدّم حزمة Expo تحت `/app` ويرفض خلط أدوار العملاء |

---

## ٢) قبل أي رفع: HTTPS إلزامي

المتجرين بيرفضوا تطبيق بيتكلم `http://`. خَلّص `docs/DEPLOY-VPS.md` الأول ووصّل الدومين:

```bash
PRIVACY_CONTACT=privacy@your-company.com   # في server/.env
```

الصفحتان هتبقوا متاحتين على:

- `https://tracking.your-company.com/privacy` — سياسة الخصوصية (المتجرين).
- `https://tracking.your-company.com/delete-account` — حذف الحساب من الويب (Google Play، بند Data deletion).

اتأكد إن الاتنين بيفتحوا من شبكة برّه ومن غير تسجيل دخول قبل ما تحطهم في المتجر.

---

## ٣) Google Play — خطوة بخطوة

1. **حساب**: [Play Console](https://play.google.com/console) — $25 مرة واحدة (فرد أو شركة).
2. **بناء AAB**: `npm run build:aab -- https://tracking.your-company.com --version-code=2`.
   - **`--version-code` مهم**: Google Play بيرفض أي حزمة بـ`versionCode` استُخدم قبل كده،
     و`expo prebuild` بيكتب `1` دايمًا. أول رفع = ١، وكل رفع بعده زوّد الرقم واحد.
     السكربت بيطبع الرقم اللي الحزمة طالعة بيه، وبيحذّرك لو نسيت.
3. **أنشئ التطبيق** ثم **Testing ▸ Internal testing ▸ Create new release** وارفع الـAAB.
   - أول رفع بيسألك عن **Play App Signing** → اختَر «Use Google-managed key» (أسهل وأأمن).
4. **App content** (كل بند إجباري قبل المراجعة):
   - **Privacy policy**: `https://<دومين>/privacy`.
   - **Data deletion**: اختَر «التطبيق يوفّر حذف الحساب من داخله» **و** «يقدر المستخدم يطلب الحذف من
     على الويب» → المسار الداخلي: حسابي ← حذف الحساب. ورابط الويب:
     `https://<دومين>/delete-account`. (جوجل بتقفل التحديثات لو الرابط ناقص أو مقفول.)
   - **App access**: التطبيق كله ورا تسجيل دخول، فلازم تدّي حساب مراجعة شغّال
     (بريد + كلمة مرور في خانة «Instructions»). من غيره المراجعة بترفض بحجة إنها مش قادرة تدخل.
   - **Data safety** (انظر الجدول تحت).
   - **Location permissions**: بما إن التطبيق بيستخدم `ACCESS_BACKGROUND_LOCATION`، جوجل بتطلب
     فيديو قصير (رابط عام) يوضح: ليه الموقع في الخلفية، وإزاي الموظف بيوقف التتبع.
   - **Content rating**: استبيان (التطبيق أداة عمل، لا محتوى حساس).
   - **Target audience**: 18+.
5. **Store listing**: اسم، وصف قصير/طويل بالعربي، أيقونة 512×512، صورة عرض 1024×500،
   2–8 لقطات شاشة للهاتف، تصنيف «Business».
6. **Countries** ثم **Review** — أول مراجعة عادة يوم إلى ثلاثة.

> ### ⏳ حساب فردي (Individual): ١٤ يوم اختبار إجباري
> من نوفمبر ٢٠٢٣، حساب المطوّر الفردي على Google Play **ما يقدرش ينشر للإنتاج** غير بعد
> **اختبار مغلق (Closed testing) فيه ١٢ مختبِر مسجّل على الأقل، لمدة ١٤ يوم متواصلين**.
> - اعمل track اسمه `closed` وارفع فيه الـAAB، وضيف ١٢ بريد Gmail (مهندسين + مدير).
> - كل مختبِر لازم يقبل الدعوة **ويثبّت التطبيق ويفتحه** — التثبيت هو اللي بيتحسب.
> - لو حد ساب الاختبار، العدّاد بيرجع. خليك ١٤ يوم كاملين قبل ما تطلب Production.
> - خلال الفترة دي التطبيق بيوصل للمختبِرين على Play من غير مراجعة كاملة، وده وقت مناسب
>   لتجربة الميدان الحقيقي.
> الحساب المنظّم (Organization، محتاج D-U-N-S) مش عليه الشرط ده แต่ التسجيل بياخد ٢–٤ أسابيع.

### إجابات Data safety الجاهزة

| السؤال | الإجابة |
| --- | --- |
| هل يجمع التطبيق بيانات؟ | نعم |
| أنواع البيانات | الموقع التقريبي والدقيق · المعلومات الشخصية (الاسم، البريد، الهاتف) · مبالغ التحصيل · سجل النشاط · معرّف الجهاز ورمز الإشعارات (اختياري) |
| الغرض | وظائف التطبيق · إدارة الحساب · الأمان ومنع إساءة الاستخدام · إشعارات مراجعة التقارير وحالة الحساب |
| تُشارك مع أطراف ثالثة؟ | نعم، بقدر الحاجة: Expo Push Service يستقبل رمز الإشعار ونصًا عامًا لتسليمه (لا موقع ولا تفاصيل التقرير)؛ ومزوّد الخرائط يستقبل الإحداثيات اللازمة لعرض الخريطة |
| مشفّرة أثناء النقل؟ | نعم (HTTPS) |
| يمكن طلب حذف البيانات؟ | نعم — من داخل التطبيق + صفحة ويب `/delete-account` + البريد |
| الموقع يُجمع في الخلفية؟ | نعم — أثناء يوم عمل فقط، بموافقة صريحة |

---

## ٤) App Store — خطوة بخطوة

1. **حساب Apple Developer** — $99/سنة (الشركة تحتاج **D-U-N-S**، الحساب الفردي أسرع).
2. **بناء + رفع** (من غير ماك، عبر Expo):
   ```bash
   cd mobile
   npx eas-cli login
   eas init                         # يضيف projectId في app.config.ts
   eas build -p ios --profile production
   eas submit -p ios                # يرفع على TestFlight
   ```
3. **TestFlight** للتوزيع الداخلي على المهندسين قبل النشر العام.
4. **قبل `eas build` — عنوان السيرفر** (أهم خطوة، من غيرها البناء بيطلع مش قادر يتصل):
   ```bash
   cd mobile
   npx eas-cli env:create --name EXPO_PUBLIC_API_URL --value https://tracking.your-company.com \
     --environment production --visibility plaintext
   ```
   أو ضيفه في `mobile/eas.json` تحت `build.production.env.EXPO_PUBLIC_API_URL`. ملف `mobile/.env`
   **مش بيتنمّى للسحابة** (متجاهَل في git)، والبناء بيفشل فورًا لو العنوان ناقص. بروفايل `production`
   يرفض كذلك HTTP و`localhost`؛ استخدم دومين الـVPS على HTTPS، ولا تعتمد على cleartext في نسخة المتجر.
   وكمان لو النسخة طلعت من غير عنوان، التطبيق بيعرض شاشة «النسخة دي مش مربوطة بسيرفر الشركة»
   بدل ما يقول «لا يوجد اتصال» للأبد.

5. **App Store Connect**:
   - **Privacy Policy URL**: `https://<دومين>/privacy`.
   - **App Privacy** (nutrition labels): Location → *Collected · Linked to the user · App Functionality*;
     Contact Info (الاسم/البريد) · Identifiers (معرّف الجهاز ورمز الإشعار الاختياري) · User Content (تقارير).
     إشعارات المراجعة لا تحتوي الموقع ولا تفاصيل التقرير؛ رمز الجهاز ونص التنبيه يمران بخدمة Expo Push للتسليم.
   - **Background location**: في `Notes for Review` اكتب:
     > التطبيق أداة عمل داخلية لمهندسي الشركة. تسجيل الموقع يبدأ بضغط المهندس على «بدء يوم عمل»
     > بعد موافقة صريحة، ويتوقف بإيقاف يوم عمل أو بإغلاق التطبيق من الإعدادات. يُستخدم لمتابعة خط
     > السير وإثبات الزيارة فقط، ويظهر المؤشر الأزرق أثناء التسجيل. بيانات الدخول تُنشأ بواسطة
     > مدير الشركة، والتطبيق لا يعمل بدون حساب.
   - **Account deletion**: متاح من داخل التطبيق (Apple 5.1.1(v)) — ورابط الويب موجود كمان.
   - **App Review Information**: حساب مراجعة شغّال (بريد + كلمة مرور). أي تطبيق بحساب إجباري
     بيروح للمراجعة من غيره = رفض.
   - **iPhone only**: التطبيق مش بيدعم iPad (`supportsTablet: false`)، فلقطات الآيباد مش مطلوبة.

---

## ٥) EAS (اختياري لكن أسرع للتحديثات)

```bash
cd mobile
npx eas-cli login
eas init
eas build -p android --profile production     # AAB
eas submit -p android --profile production    # يرفع على Internal testing
eas build -p ios --profile production         # يحتاج Apple Developer
```

- `production` في `mobile/eas.json` بيولّد **AAB** لأندرويد و**release** لـiOS مع رفع رقم الإصدار تلقائيًا.
- Tracks: `submit.production.android.track = internal` (غيّرها لـ`beta` أو `production` لما تكون جاهز).

---

## ٥-أ) إشعارات Push — الإعداد الإلزامي قبل اختبارها على هاتف حقيقي

الكود جاهز في التطبيق والسيرفر: المهندس يفعّل التنبيهات من «حسابي»، والسيرفر يرسل إشعارًا عامًا
عند مراجعة تقريره أو تغيير حالة حسابه. التسليم يتم عبر Expo Push Service؛ **لا تضع مفاتيح FCM/APNs
في `server/.env` ولا في Git**.

1. من مجلد `mobile` اربط التطبيق بمشروع EAS مرة واحدة (`eas init`). يحتاج البناء السحابي إلى
   `EAS_PROJECT_ID`/`EAS_BUILD_PROJECT_ID` ليطلب رمز Push مربوطًا بالمشروع؛ إذا لم يظهر تلقائيًا،
   أضفه كمتغير بيئة EAS `EAS_PROJECT_ID` في بيئة `production`.
2. **Android/FCM:** أنشئ Firebase project واربط تطبيق Android بالحزمة
   `com.elhelb.mandoub`، نزّل `google-services.json` واربطه كـEAS file environment variable
   باسم `GOOGLE_SERVICES_JSON` (أو محليًا عبر `android.googleServicesFile`; الملف متجاهَل في Git).
   ثم أضف **FCM v1 service-account key** إلى Credentials في EAS (`eas credentials -p android`).
   ملف JSON وحده لا يكفي للإرسال؛ لا ترفع ملف الحساب الخاص أو المفتاح إلى المستودع أو المحادثة.
3. **iOS/APNs:** من Apple Developer أنشئ APNs Authentication Key (`.p8`) للتطبيق، ثم أضفها
   إلى EAS Credentials (`eas credentials -p ios`). احتفظ بمفتاح `.p8` خارج Git.
4. أعد بناء APK/AAB أو IPA بعد إضافة `expo-notifications` و`POST_NOTIFICATIONS` — تحديث JavaScript
   وحده لا يضيف الإذن والموديول الأصليين. اختبر على **هاتف فعلي**؛ Expo Go والمحاكي لا يثبتان
   وصول Push الإنتاجي.
5. بعد ربط الهاتف ببدء يوم عمل مرة واحدة، افتح «حسابي ← تفعيل إشعارات المراجعة» واسمح بالإذن.
   اختبر مراجعة تقرير فعليًا؛ إشعار التسليم لا يحتوي اسم العميل أو المبلغ أو الموقع. تسجيل الخروج يمسح رمز هذا الحساب من السيرفر.

إذا كان معرّف مشروع EAS ناقصًا، التطبيق يرفض تفعيل الإشعار برسالة واضحة ولا يطلب إذن نظام بلا فائدة.
لا يستطيع العميل وحده التحقق أن مفاتيح Firebase/APNs صالحة؛ عشان كده اختبار جهاز حقيقي شرط قبل الإعلان أن Push شغّال.
السيرفر لا يحتاج أسرار Push؛ يعزل فشل Expo عن حفظ التقارير، ويحذف الرموز التي يعلن Expo أنها غير مسجلة.

> الكود والشروط جاهزة، لكن لا يمكن ادعاء وصول تنبيه حيّ قبل وضع مفاتيح EAS الخاصة بالشركة وبناء
> النسخة الأصلية وتجربتها على جهاز حقيقي — هذه خطوة حسابات/أجهزة، وليست شيئًا يخفيه الكود.

## ٦) التكاليف والزمن

| البند | التكلفة | ملاحظات |
| --- | --- | --- |
| Google Play | $25 مرة واحدة | + مراجعة 1–3 أيام أول مرة |
| Apple Developer | $99/سنة | TestFlight مجاني مع الحساب |
| EAS Build | مجاني بطابور أبطأ / مدفوع للسرعة | بديل ماك للبناء |
| دومين + VPS | ~$12/سنة + سيرفر | إجباري لـHTTPS |

---

## ٧) قبل الرفع — تحقق أخير

- [ ] السيرفر شغال على `https://` ودومين ثابت.
- [ ] `/privacy` و`/delete-account` بيفتحوا من غير تسجيل دخول ومن شبكة برّه، وفيها بريد تواصل صحيح.
- [ ] حساب مراجعة شغّال (بريد + كلمة مرور) متسجّل في Play «App access» وApple «App Review Information».
- [ ] حساب فردي؟ ١٢ مختبِر × ١٤ يوم خلصوا قبل طلب Production.
- [ ] `GOOGLE_CLIENT_IDS` / `APPLE_CLIENT_IDS` مضبوطة في `server/.env` (أو الأزرار مخفية عن قصد).
- [ ] حذف الحساب مُختبَر فعليًا على حساب اختبار (والمدير الأخير مرفوض بحكمة).
- [ ] مشروع EAS مربوط؛ `google-services.json` وFCM v1 على Android وAPNs على iOS مضبوطون، وإشعار مراجعة تم اختباره على جهاز فعلي.
- [ ] اختبر Android مع mock location مفعّل: يوم عمل/الزيارة لا تُقبل بإحداثيات محاكية، ويظهر تنبيه المدير.
- [ ] الـAPK/الـAAB مبني على العنوان النهائي (مش IP مؤقت).
- [ ] أيقونة 512 + صورة عرض + لقطات شاشة بالعربي.
- [ ] نسخة احتياطية من `elhelp-release.keystore` + كلمات سرّه.

---

## ٨) الجولة السابعة — إيه اللي اتغيّر قبل النشر

| # | كان | بقى |
| --- | --- | --- |
| ١ | زرارَي «المتابعة بـ Google/Apple» موجودين وبيقولوا «غير مفعّل حالياً» | اتشالوا، وبقى لهم تنفيذ حقيقي (الجولة التامنة): بيظهروا بس لما السيرفر يعرف يتحقق منهم والنسخة معاها client id |
| ٢ | بناء EAS بيطلع من غير عنوان السيرفر (`.env` مش بيتنمّى) والتطبيق يفضل يقول «لا يوجد اتصال» | البناء بيفشل فورًا لو `EXPO_PUBLIC_API_URL` ناقص، والتطبيق بيعرض شاشة «النسخة مش مربوطة بسيرفر» بدل ما يدّعي انقطاع شبكة |
| ٣ | مفيش رابط حذف حساب على الويب | `/delete-account` — صفحة عربية عامة، بطلب حذف من غير التطبيق |
| ٤ | التطبيق بيقول للمهندس «البيانات بتتحذف بعد ٣٠ يوم» والسيرفر بيحتفظ بسنة | النص بقى بيقرأ `retentionDays` من السيرفر |
| ٥ | «سكون ${minutes} دقيقة» بتظهر حرفيًا في بانر السكون | الأرقام ظاهرة صح |
| ٦ | التطبيق لم يكن يحتاج أذونات إشعارات | لم يكن فيه Push؛ بقى `POST_NOTIFICATIONS` مطلوبًا بعد إضافة تنبيهات المراجعة الاختيارية، مع `ITSAppUsesNonExemptEncryption` |

---

## ٩) تسجيل الدخول بـ Google وApple — إعداد التطبيق والموقع

الأزرار لا تظهر إلا عندما يكون المزوّد مفعّلًا في `server/.env`، ويكون للعميل الحالي معرّف مناسب.
مهندسو Android يستخدمون Google في الـAPK؛ مهندسو iPhone يمكنهم استخدام Google وApple من موقع
المهندسين بعد تسجيل عنوان الموقع وقيم OAuth أدناه. لا يُبنى تطبيق iOS ضمن خطة التوزيع الحالية.

### Google
1. [Google Cloud Console](https://console.cloud.google.com/apis/credentials) ← **Create OAuth client ID**:
   - **Android**: package = `com.elhelb.mandoub` + بصمة **SHA-1** لمفتاح التوقيع
     (`keytool -list -v -keystore mobile/elhelp-release.keystore -alias elhelp`).
   - **Web**: أضف الدومين الفعلي إلى Authorized JavaScript origins، وأضف redirect URI:
     `https://field.your-company.com/app/oauth`.
2. في `server/.env` ضع الـclient IDs التي سيقبل الخادم رموزها:
   ```
   GOOGLE_CLIENT_IDS=456-android.apps.googleusercontent.com,789-web.apps.googleusercontent.com
   ```
3. في `mobile/.env` (للبناء المحلي) أو بيئة بناء النشر:
   ```ini
   EXPO_PUBLIC_GOOGLE_ANDROID_CLIENT_ID=456-android.apps.googleusercontent.com
   EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID=789-web.apps.googleusercontent.com
   ```

### Apple على موقع iPhone
1. Apple Developer: فعّل **Sign in with Apple** للـApp ID، وأنشئ **Services ID** (مثال:
   `com.elhelb.mandoub.web`) واربطه بالـPrimary App ID.
2. في إعدادات الـServices ID سجّل الدومين `field.your-company.com` وعنوان Return URL:
   `https://field.your-company.com/app/oauth/apple`.
3. أضف Services ID إلى `server/.env`، بجوار App ID الأصلي إن كان مطلوبًا لأي نسخة Android مستقبلية:
   ```ini
   APPLE_CLIENT_IDS=com.elhelb.mandoub.web
   ```
4. في `mobile/.env` أو بيئة بناء الويب:
   ```ini
   EXPO_PUBLIC_APPLE_WEB_CLIENT_ID=com.elhelb.mandoub.web
   ```
   موقع المهندسين يحمل Apple JS SDK الرسمي من نطاق Apple فقط إذا ردّ الخادم بأن Apple مفعّل.
   زر Apple لا يظهر على Android.

> احفظ `mobile/.env` خارج Git. الـclient IDs ليست أسرارًا، لكن مفاتيح Apple الخاصة وملفات التوقيع
> أسرار ولا تُحفظ في التطبيق أو المستودع. يلزم اختبار تدفقي الدخول فعليًا على الدومين النهائي؛
> لا يمكن لاختبار محلي بلا Apple/Google credentials إثبات قبول إعداد المزود.

### إزاي بيتحقق السيرفر
- التطبيق/الموقع يرسل **ID token** موقّعًا؛ السيرفر (`server/src/oauth.ts`) يتحقق من التوقيع
  بمفاتيح المزوّد المنشورة (RS256 فقط — أي `alg: none` أو توقيع مزيّف يُرفض)، ومن `iss` و`aud`
  (قائمة كل الـclients) و`exp`.
- **لا إنشاء حساب تلقائي**: بريد غير مسجّل ⇒ `403 ACCOUNT_NOT_FOUND` («اطلب من المدير يضيفك»).
- أول دخول يربط `oauth_provider`/`oauth_subject` بالحساب؛ بعد ذلك الدخول بالـ`sub`
  (لأن Apple قد لا يرسل البريد مرة أخرى).
- `GET /api/auth/providers` هو الذي يقرر الأزرار، وغياب client ID من البناء يخفي الزر بدل أن
  يعرض تدفقًا لا يمكن إكماله.

---

## ١٠) أصول المتجر (الأيقونات)

| الملف | المقاس | الاستخدام |
| --- | --- | --- |
| `mobile/assets/icon.png` | 1024×1024، **بدون قناة شفافية** | أيقونة iOS ولقطة المتجر (ارفع نفس الملف 1024 في App Store Connect) |
| `mobile/assets/adaptive-icon.png` | 1024×1024 | طبقة أندرويد الأمامية — الشعار كله جوه المنطقة الآمنة (٦٦٪) فالماسك الدائري مش بيقص حاجة |
| `mobile/assets/splash-icon.png` | 1024×1024 | شاشة البداية (`backgroundColor: #020305` = لون خلفية الشعار نفسه، فمفيش حواف) |
| `mobile/assets/favicon.png` | 128×128 | معاينة Expo Web محلية فقط؛ لا تُستخدم في موقع الإنتاج |

الأيقونة اتشالت منها شارة «ELHELB AI ENGINE» والإطار الخارجي (كانوا بيتقصّوا في لانشر أندرويد)،
والشعار (المرساة + الغار + ELHELB GROUP) هو اللي ظاهر. لأيقونة المتجر 512×512 المطلوبة في Play:
صغّر `icon.png` لـ512 — بدون أي تعديل تاني.
