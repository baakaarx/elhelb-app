import { Alert, Platform, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import { API_BASE, changeMyPassword, deleteMyAccount, getPasswordPolicy, getSessionGeneration, pushStatus } from './api';
import { disablePushNotifications, enablePushNotifications, notificationPermission } from './push';
import { flushOutbox } from './reports';
import { deleteAccountAfterSync } from './accountDeletion';
import { colors, fonts, space } from './theme';
import { Body, Button, Card, Heading, Pill, Row, SectionTitle } from './ui';
import type { User } from './types';
import type { FieldBundle } from './useField';

export default function SettingsScreen({ user, field, onLogout, onDeleted }: { user: User; field: FieldBundle; onLogout: () => void; onDeleted: () => void | Promise<void> }) {
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState('');
  const [permission, setPermission] = useState<string | null>(null);
  const [pushEnabled, setPushEnabled] = useState(false);
  const [pushPermission, setPushPermission] = useState<'granted' | 'denied' | 'unsupported'>('unsupported');
  const [pushBusy, setPushBusy] = useState(false);
  const [currentPassword, setCurrentPassword] = useState('');
  const [nextPassword, setNextPassword] = useState('');
  const [changing, setChanging] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState('');
  const [deleting, setDeleting] = useState(false);
  const deletingRef = useRef(false);
  const [deleteError, setDeleteError] = useState('');
  const [allowOverride, setAllowOverride] = useState(false);
  // Typing the account address is the confirmation step: the stores require a real in-app
  // deletion path, and an accidental tap must never erase a field engineer's history.
  const canDelete = !deleting && confirmEmail.trim().toLowerCase() === user.email.toLowerCase();
  const pushActive = pushEnabled && pushPermission === 'granted';

  useEffect(() => {
    let current = true;
    void Promise.all([
      pushStatus().catch(() => ({ enabled: false })),
      notificationPermission(),
    ]).then(([server, os]) => {
      if (!current) return;
      setPushEnabled(server.enabled);
      setPushPermission(os);
    });
    return () => { current = false; };
  }, []);

  async function stopPush() {
    setPushBusy(true);
    try {
      await disablePushNotifications();
      setPushEnabled(false);
      Alert.alert('الإشعارات', 'تم إيقاف إرسال الإشعارات لهذا الجهاز.');
    } catch (error) {
      Alert.alert('تعذر إيقاف الإشعارات', error instanceof Error ? error.message : 'حاول مرة أخرى.');
    } finally { setPushBusy(false); }
  }

  async function togglePush() {
    setPushBusy(true);
    try {
      if (pushActive) {
        await disablePushNotifications();
        setPushEnabled(false);
        Alert.alert('الإشعارات', 'تم إيقاف إرسال الإشعارات لهذا الجهاز.');
        return;
      }
      const result = await enablePushNotifications();
      if (result === 'enabled') {
        setPushEnabled(true);
        setPushPermission('granted');
        Alert.alert('الإشعارات', 'تم تسجيل هذا الجهاز للإشعارات. وصول كل إشعار يعتمد على الشبكة وخدمة الهاتف؛ راجع التطبيق أيضًا.');
      } else if (result === 'denied') {
        setPushPermission('denied');
        Alert.alert('الإشعارات غير مفعلة', 'اسمح بالإشعارات من إعدادات الهاتف ثم جرّب مرة أخرى.');
      } else if (result === 'not-configured') {
        Alert.alert('الإشعارات غير جاهزة', 'نسخة التطبيق لم تُربط بمشروع EAS بعد. أعد بناء نسخة النشر بعد إعداد معرّف المشروع ومفاتيح الإشعارات.');
      } else {
        Alert.alert('غير مدعوم', 'إشعارات الدفع تعمل على هاتف Android أو iPhone حقيقي، وليس على الويب أو المحاكي.');
      }
    } catch (error) {
      Alert.alert('تعذر تفعيل الإشعارات', error instanceof Error ? error.message : 'تحقق من الاتصال وحاول مرة أخرى.');
    } finally { setPushBusy(false); }
  }

  async function eraseAccount(allowUnverified = false) {
    if (deletingRef.current) return;
    deletingRef.current = true; setDeleting(true); setDeleteError(''); setAllowOverride(false);
    let requested = false;
    const generation = getSessionGeneration();
    try {
      await deleteAccountAfterSync({
        sync: () => flushOutbox(user.id),
        allowUnverified,
        erase: () => {
          if (generation !== getSessionGeneration()) throw new Error('الجلسة اتغيرت؛ لم نطلب حذف الحساب.');
          requested = true;
          return deleteMyAccount(user.email);
        },
        after: async () => {
          // A late response from the previous session must not sign out a newer user.
          if (generation !== getSessionGeneration()) return;
          await onDeleted();
        },
      });
    } catch (error) {
      setDeleteError(requested
        ? 'تعذر التأكد من نتيجة الحذف أو تنظيف الجلسة. قد يكون الحساب اتحذف؛ راجع المكتب قبل إعادة المحاولة ولا تمسح بيانات التطبيق.'
        : error instanceof Error ? error.message : 'تعذر التحقق من البيانات. راجع المكتب.');
      if (!requested) setAllowOverride(true);
    } finally { deletingRef.current = false; setDeleting(false); }
  }

  function askConfirmDelete(allowUnverified = false) {
    const message = allowUnverified
      ? 'البيانات قد تكون غير متزامنة أو غير قابلة للقراءة. بعد حذف الحساب لن يمكن إرسال بياناته بنفس الحساب وقد تحتاج مساعدة لاسترجاعها. لن نمسح الطابور من الجهاز. هل تريد الحذف رغم ذلك؟'
      : 'هيتحذف حسابك ونقاط الموقع وأيام عمل والزيارات والتقارير القديمة. سجل التدقيق يفضل بلا حذف تلقائي وقد يشمل إحداثيات بدء يوم عمل ومعرّف الجهاز. الطلبيات اللي وصلت للسيرفر واسم المهندس المسجل عليها والفواتير تفضل محفوظة. هنتأكد من المزامنة أولًا، لكن بيانات قد تصل أثناء الحذف وتبقى على الجهاز دون إمكانية إرسالها بنفس الحساب. الحذف نهائي.';
    if (Platform.OS === 'web') {
      if (window.confirm(message)) void eraseAccount(allowUnverified);
      return;
    }
    Alert.alert('حذف الحساب نهائيًا', message, [
      { text: 'إلغاء', style: 'cancel' },
      { text: 'حذف نهائي', style: 'destructive', onPress: () => void eraseAccount(allowUnverified) },
    ]);
  }

  // The manager hands out the first password, so the owner needs a way to replace it without
  // asking anyone to touch the server. Every other device is signed out by the server.
  // The server owns the rule; this screen used to quote «١٠» as a literal.
  const passwordNeed = getPasswordPolicy()?.minimumLength ?? null;
  const canChangePassword = !changing && currentPassword.length > 0 && (passwordNeed === null ? nextPassword.length > 0 : nextPassword.length >= passwordNeed);

  async function savePassword() {
    setChanging(true);
    try {
      await changeMyPassword(currentPassword, nextPassword);
      setCurrentPassword(''); setNextPassword('');
      Alert.alert('تم تغيير كلمة المرور', 'استخدم كلمة المرور الجديدة في المرة القادمة. الأجهزة الأخرى تم تسجيل خروجها.');
    } catch (error) {
      Alert.alert('تعذر تغيير كلمة المرور', error instanceof Error ? error.message : 'حاول مرة أخرى.');
    } finally { setChanging(false); }
  }

  async function checkPermissions() {
    const foreground = await Location.getForegroundPermissionsAsync();
    let background = 'غير مطلوب على الويب';
    try {
      const bg = await Location.getBackgroundPermissionsAsync();
      background = bg.status === 'granted' ? 'مسموح' : 'غير مسموح';
    } catch { background = 'غير متاح على هذا الجهاز'; }
    setPermission(`الموقع أثناء الاستخدام: ${foreground.status === 'granted' ? 'مسموح' : 'غير مسموح'}\nالموقع في الخلفية: ${background}`);
  }

  return (
    <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
      <View>
        <Text style={styles.title}>حسابي</Text>
        <Text style={styles.sub}>بياناتك، المزامنة، والتحكم في الخصوصية.</Text>
      </View>

      <Card>
        <Row style={{ gap: space.md }}>
          <View style={[styles.avatar, { backgroundColor: user.color || colors.green700 }]}><Text style={styles.avatarText}>{user.name.trim().charAt(0)}</Text></View>
          <View style={{ flex: 1 }}>
            <Heading>{user.name}</Heading>
            <Body muted>{user.email}</Body>
            <Text style={styles.meta}>{user.role === 'rep' ? 'مهندس مبيعات' : 'متابعة'}{user.region ? ` · ${user.region}` : ''}{user.phone ? ` · ${user.phone}` : ''}</Text>
          </View>
        </Row>
      </Card>

      <Card>
        <SectionTitle title="المزامنة" action={<Pill label={field.pending ? `${field.pending} بالانتظار` : 'لا توجد بيانات معلّقة'} tone={field.pending ? 'warn' : 'mint'} />} />
        <Body muted>
          {field.pending
            ? 'فيه بيانات محفوظة على جهازك لم نتأكد من وصولها للسيرفر. التطبيق يحاول مزامنتها أثناء فتحه؛ لو السيرفر رفض بيانات، هتظهر رسالة بالمشكلة.'
            : 'لا توجد بيانات في قائمة المزامنة على الجهاز. التطبيق يفحص المزامنة كل ١٥ ثانية أثناء فتحه.'}
        </Body>
        <Body muted>يمكن مزامنة الزيارة ونتيجتها والطلبية حتى ٧ أيام (١٦٨ ساعة) من وقت تسجيل كل منها. يجب أن يكون وقت بداية الزيارة داخل يوم عمل مسجل؛ إغلاق يوم عمل تلقائيًا أو انتهاء الجلسة لا يتغير بهذه المدة. إذا انتهت الجلسة، اتصل وسجّل الدخول بنفس الحساب؛ والبيانات المرفوضة تظل على الهاتف للمراجعة.</Body>
        {field.gpsSaveNotice ? <><Text accessibilityRole="alert">{field.gpsSaveNotice}</Text><Button variant="ghost" label="فهمت أن المسار قد يكون ناقصًا" onPress={() => void field.acknowledgeGpsNotice()} /></> : null}
        <Row style={{ gap: space.sm }}>
          <Button style={{ flex: 1 }} variant="soft" label={syncing ? 'جارٍ المزامنة…' : 'مزامنة الآن'} loading={syncing} onPress={async () => {
            setSyncing(true); setSyncResult('');
            try {
              const result = await flushOutbox(user.id, { retryRejected: true });
              setSyncResult(result.notice || (result.pending ? `تمت مزامنة ${result.sent} عنصر، وباقي ${result.pending} على الجهاز.` : 'لا توجد بيانات معلّقة في قائمة المزامنة.'));
              await field.refresh();
            } catch { setSyncResult('تعذر التأكد من نتيجة المزامنة. راجع البيانات المحفوظة وحاول بعد قليل.'); }
            finally { setSyncing(false); }
          }} />
          <Button style={{ flex: 1 }} variant="ghost" label="تحديث البيانات" onPress={() => void field.refresh()} />
        </Row>
        {syncResult ? <Text accessibilityRole="alert">{syncResult}</Text> : null}
      </Card>

      <Card>
        <SectionTitle title="الإشعارات" action={<Pill label={pushActive ? 'مفعلة' : pushEnabled ? 'تحتاج إذن الهاتف' : 'متوقفة'} tone={pushActive ? 'mint' : 'warn'} />} />
        <Body muted>
          عند تغيير حالة الحساب أو مراجعة تقرير أو تسجيل فاتورة طلبية، يمكن أن يصلك إشعار على الهاتف إذا سمحت بالإشعارات وكان الجهاز متصلًا. وصول الإشعار غير مضمون؛ راجع التطبيق أيضًا. الإشعارات لا تحتوي على موقعك. يُربط الحساب بهذا الهاتف عند بدء يوم عمل مرة واحدة.
          {pushPermission === 'denied' ? '\nإذن الإشعارات مرفوض من إعدادات الهاتف.' : ''}
        </Body>
        <Button
          variant={pushActive ? 'ghost' : 'soft'}
          label={pushBusy ? 'جارٍ التحديث…' : pushActive ? 'إيقاف إشعارات هذا الجهاز' : pushEnabled ? 'إعادة تفعيل الإشعارات' : 'تفعيل الإشعارات'}
          loading={pushBusy}
          onPress={() => void togglePush()}
        />
        {pushEnabled && pushPermission !== 'granted' ? (
          <Button variant="ghost" label="إيقاف الإرسال من السيرفر" loading={pushBusy} onPress={() => void stopPush()} />
        ) : null}
      </Card>

      <Card>
        <SectionTitle title="الأذونات" action={<Pill label="GPS" />} />
        <Body muted>التتبع يشتغل بس أثناء يوم عمل. لو منعت صلاحية الموقع، التطبيق هيوقف التسجيل ويظهر تنبيه للمدير.</Body>
        <Button variant="ghost" label="عرض حالة الأذونات" onPress={checkPermissions} />
        {permission ? <Text style={styles.mono}>{permission}</Text> : null}
      </Card>

      <Card tone="mint">
        <SectionTitle title="الخصوصية" />
        <Body>
          موقعك يُسجَّل أثناء يوم عمل فقط وبعد موافقتك الصريحة، ويُستخدم لمتابعة خط السير وإعداد التقارير.
          نقاط الموقع والزيارات والتقارير تُحذف تلقائيًا بعد {field.summary?.retentionDays ?? 365} يومًا. سجل التدقيق يبقى بلا حذف تلقائي وقد يشمل إحداثيات بدء يوم عمل ومعرّف الجهاز وأسباب التوقف، حتى بعد حذف الحساب. لمنع عودة تقرير محذوف من المكتب أو بالتنظيف أو مع الحساب، تبقى بصمة معرّفه ونوعه بلا حذف تلقائي، دون محتواه أو اسم صاحبه. قد يمكن ربط البصمة بمعرّف معروف. الطلبيات التي وصلت للسيرفر واسم المهندس المسجل عليها تفضل محفوظة حتى بعد حذف الحساب.
        </Body>
        <Pressable onPress={() => void Linking.openURL(`${API_BASE}/privacy`)} accessibilityRole="link">
          <Text style={styles.link}>سياسة الخصوصية الكاملة ←</Text>
        </Pressable>
      </Card>

      <Card>
        <SectionTitle title="كلمة المرور" action={(passwordNeed !== null && nextPassword.length >= passwordNeed) ? <Pill label="جاهزة" tone="mint" /> : <Pill label={passwordNeed === null ? 'بشرط السيرفر' : `${passwordNeed} أحرف على الأقل`} />} />
        <Body muted>كلمة المرور الأولى يجعلها مدير المتابعة؛ غيّرها من هنا في أي وقت. الأجهزة الأخرى هتتسجّل خروجها تلقائيًا.</Body>
        <TextInput
          value={currentPassword}
          onChangeText={setCurrentPassword}
          placeholder="كلمة المرور الحالية"
          placeholderTextColor={colors.muted}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!changing}
          style={styles.confirmInput}
          accessibilityLabel="كلمة المرور الحالية"
        />
        <TextInput
          value={nextPassword}
          onChangeText={setNextPassword}
          placeholder="كلمة المرور الجديدة"
          placeholderTextColor={colors.muted}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          editable={!changing}
          style={styles.confirmInput}
          accessibilityLabel="كلمة المرور الجديدة"
        />
        <Button variant="soft" label={changing ? 'جارٍ الحفظ…' : 'تغيير كلمة المرور'} loading={changing} disabled={!canChangePassword} onPress={() => void savePassword()} />
      </Card>

      <Card>
        <SectionTitle title="حذف الحساب" action={<Pill label="نهائي" tone="warn" />} />
        <Body muted>
          حذف الحساب يمسح نقاط الموقع وأيام عمل والزيارات والتقارير القديمة ويلغي الجلسات. سجل التدقيق يفضل بلا حذف تلقائي وقد يشمل إحداثيات بدء يوم عمل ومعرّف الجهاز. الطلبيات التي وصلت للسيرفر واسم المهندس المسجل عليها والفواتير تفضل محفوظة. نحاول مزامنة البيانات قبل طلب الحذف. البيانات التي تبقى على الجهاز بعد الحذف لا يمكن إرسالها بنفس الحساب وقد تحتاج مساعدة لاسترجاعها؛ لا تمسح بيانات التطبيق وراجع المكتب.
          اكتب بريدك للتأكيد، أو راسل مسؤول الخصوصية لو محتاج مساعدة.
        </Body>
        <TextInput
          value={confirmEmail}
          onChangeText={setConfirmEmail}
          placeholder={user.email}
          placeholderTextColor={colors.muted}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="email-address"
          editable={!deleting}
          style={styles.confirmInput}
          accessibilityLabel="تأكيد البريد الإلكتروني"
        />
        {deleteError ? <Text accessibilityRole="alert" style={{ color: colors.danger, textAlign: 'right' }}>{deleteError}</Text> : null}
        {allowOverride ? <Button variant="soft" label="حذف رغم تعذر المزامنة" disabled={!canDelete} onPress={() => askConfirmDelete(true)} /> : null}
        <Button
          variant="danger"
          label={deleting ? 'جارٍ الحذف…' : 'حذف حسابي نهائيًا'}
          disabled={!canDelete}
          loading={deleting}
          onPress={() => askConfirmDelete()}
        />
      </Card>

      <Pressable onPress={onLogout} style={styles.logout} accessibilityRole="button">
        <Text style={styles.logoutText}>تسجيل الخروج وإيقاف التتبع</Text>
      </Pressable>
      <Text style={styles.footer}>الهلب جروب · مهندس مبيعات · إصدار 1.1.0</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: space.lg, paddingBottom: 40, gap: space.md },
  title: { fontFamily: fonts.bold, fontSize: 22, color: colors.green900, textAlign: 'right' },
  sub: { fontFamily: fonts.regular, fontSize: 12, color: colors.muted, textAlign: 'right' },
  avatar: { width: 52, height: 52, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontFamily: fonts.bold, fontSize: 22, color: '#fdf8ec' },
  meta: { fontFamily: fonts.regular, fontSize: 11.5, color: colors.muted, textAlign: 'right' },
  mono: { fontFamily: fonts.regular, fontSize: 12, color: colors.ink, textAlign: 'right', lineHeight: 20 },
  link: { fontFamily: fonts.bold, fontSize: 13, color: colors.green700, textAlign: 'right', paddingVertical: 6 },
  confirmInput: {
    borderWidth: 1, borderColor: colors.line, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10,
    fontFamily: fonts.regular, fontSize: 14, color: colors.ink, textAlign: 'left', direction: 'ltr',
  },
  logout: { borderWidth: 1, borderColor: '#e6c9c9', backgroundColor: colors.dangerSoft, borderRadius: 14, paddingVertical: 14, alignItems: 'center' },
  logoutText: { fontFamily: fonts.bold, fontSize: 14, color: colors.danger },
  footer: { fontFamily: fonts.regular, fontSize: 11, color: colors.muted, textAlign: 'center' },
});
