import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ActivityIndicator, Alert, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { useFonts, NotoNaskhArabic_400Regular, NotoNaskhArabic_500Medium, NotoNaskhArabic_700Bold } from '@expo-google-fonts/noto-naskh-arabic';
import './src/trackingTask';
import LoginScreen from './src/LoginScreen';
import HomeScreen from './src/HomeScreen';
import VisitsScreen from './src/VisitsScreen';
import CustomersScreen from './src/CustomersScreen';
import StockScreen from './src/StockScreen';
import SettingsScreen from './src/SettingsScreen';
import { UNCONFIGURED, me, logout, clearCurrentSession, onSessionExpiryUpdated, onSessionInvalidated } from './src/api';
import { clearDeviceData, clearOfflineSession, getOfflineSession, getToken } from './src/storage';
import { canUseOfflineSession, isOfflineSessionExpired } from './src/offlineSessionPolicy';
import { getBootInfo } from './modules/offline-boot-identity';
import { activateOutboxUser, countPendingOutbox, deactivateOutboxUser, flushOutbox } from './src/reports';
import { hhmmss } from './src/format';
import { stopTracking } from './src/tracking';
import { useField } from './src/useField';
import { onMockLocationDetected, MOCK_LOCATION_MESSAGE } from './src/location';
import { initializePushHandling } from './src/push';
import { colors, fonts, radius, space } from './src/theme';
import type { User } from './src/types';

type Tab = 'home' | 'visits' | 'customers' | 'stock' | 'settings';
const TABS: { id: Tab; label: string; icon: string }[] = [
  { id: 'home', label: 'الرئيسية', icon: '◉' },
  { id: 'visits', label: 'الزيارات', icon: '☷' },
  { id: 'customers', label: 'عملائي', icon: '♙' },
  // جنب «عملائي» بالظبط: المهندس بيراجع المتاح قبل ما يفتح الطلبية، مش بعد ما تترفض.
  { id: 'stock', label: 'المخزن', icon: '▦' },
  { id: 'settings', label: 'حسابي', icon: '⚙' },
];

/**
 * A render error in one tab must not take the whole app down. The boundary keeps the
 * bottom navigation alive and sends the engineer back to the home tab instead.
 */
class ScreenBoundary extends Component<{ children: ReactNode; onReset: () => void }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { console.warn('[app] screen error', error); }
  render() {
    if (this.state.error) {
      return (
        <View style={styles.screenError}>
          <Text style={styles.screenErrorTitle}>تعذر فتح هذه الشاشة</Text>
          <Text style={styles.screenErrorText}>حدثت مشكلة أثناء عرض البيانات. ارجع للرئيسية وحاول مرة أخرى.</Text>
          <Pressable
            onPress={() => { this.setState({ error: null }); this.props.onReset(); }}
            accessibilityRole="button"
            accessibilityLabel="العودة للرئيسية"
            style={styles.screenErrorButton}
          >
            <Text style={styles.screenErrorButtonText}>العودة للرئيسية</Text>
          </Pressable>
        </View>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  const [fontsLoaded] = useFonts({ NotoNaskhArabic_400Regular, NotoNaskhArabic_500Medium, NotoNaskhArabic_700Bold });
  return (
    <SafeAreaProvider>
      <StatusBar style="dark" />
      {/* Expo can render a local web preview during development, but production engineers use
          the native phone app; keep the preview phone-sized if a developer opens it on desktop. */}
      <View style={styles.shell}>
        <View style={styles.frame}>
          {fontsLoaded ? <Root /> : (
            <View style={styles.loading}><ActivityIndicator color={colors.green700} size="large" /></View>
          )}
        </View>
      </View>
    </SafeAreaProvider>
  );
}

function Root() {
  const insets = useSafeAreaInsets();
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [tab, setTab] = useState<Tab>('home');
  const [checking, setChecking] = useState(true);
  const [sessionExpiresAtMonotonicMs, setSessionExpiresAtMonotonicMs] = useState<number | null>(null);
  const expiringSession = useRef(false);

  const onSessionExpired = useCallback(async (invalidToken?: string | null) => {
    if (expiringSession.current) return;
    expiringSession.current = true;
    setUser(null);
    await stopTracking().catch(() => { Alert.alert('تعذر تأكيد إيقاف الموقع', 'أوقف الموقع من إعدادات الهاتف وتحقق من توقفه.'); });
    await deactivateOutboxUser().catch(error => console.warn('[session] could not deactivate the outbox', error));
    await clearCurrentSession().catch(error => console.warn('[session] could not clear the local token', error));
    await clearOfflineSession(user?.id, invalidToken ?? undefined).catch(error => console.warn('[session] could not clear cached field data', error));
    await clearDeviceData().catch(error => console.warn('[session] could not clear device tracking state', error));
  }, [user?.id]);
  const field = useField(user ?? null, onSessionExpired);
  useEffect(() => { if (user) expiringSession.current = false; }, [user?.id]);
  useEffect(() => onSessionInvalidated(token => { void onSessionExpired(token); }), [onSessionExpired]);
  useEffect(() => onSessionExpiryUpdated((_expiresAt, deadline) => setSessionExpiresAtMonotonicMs(deadline)), []);
  useEffect(() => {
    if (!user) { setSessionExpiresAtMonotonicMs(null); return; }
    let active = true;
    void getToken().then(token => token ? getOfflineSession(token) : null).then(session => {
      if (active && session?.user.id === user.id) setSessionExpiresAtMonotonicMs(session.expiresAtMonotonicMs);
    });
    return () => { active = false; };
  }, [user?.id]);
  useEffect(() => {
    const expiryDeadline = sessionExpiresAtMonotonicMs;
    if (!user || expiryDeadline === null) return;
    const timer = setTimeout(() => {
      void (async () => {
        const token = await getToken();
        const session = token ? await getOfflineSession(token) : null;
        const bootInfo = getBootInfo();
        if (session && session.user.id === user.id && canUseOfflineSession(session, token, bootInfo)) {
          setSessionExpiresAtMonotonicMs(session.expiresAtMonotonicMs);
          return;
        }
        if (session && isOfflineSessionExpired(session, bootInfo)) void onSessionExpired();
      })();
    }, Math.max(0, expiryDeadline - (getBootInfo()?.elapsedMs ?? expiryDeadline)));
    return () => clearTimeout(timer);
  }, [user?.id, sessionExpiresAtMonotonicMs, onSessionExpired]);
  useEffect(() => {
    if (Platform.OS !== 'web' || !user) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'mandoub_token' && event.oldValue !== event.newValue) {
        void onSessionExpired();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [user, onSessionExpired]);
  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    // Refresh visits on entry so a
    // stale poll never looks like a broken button.
    if (next === 'visits') void field.refresh();
  }, [field.refresh]);

  const completeLogout = useCallback(async (ownerId: string) => {
    const offlineSession = await getOfflineSession();
    const offlineToken = offlineSession?.user.id === ownerId ? offlineSession.token : null;
    await stopTracking().catch(() => { Alert.alert('تعذر تأكيد إيقاف الموقع', 'أوقف الموقع من إعدادات الهاتف وتحقق من توقفه.'); });
    try { await logout(); } catch { /* local logout must remain available offline */ }
    // Never erase work that arrived after the pre-logout check. Keep it owned and recoverable.
    await deactivateOutboxUser().catch(error => console.warn('[session] could not deactivate the outbox', error));
    await clearDeviceData().catch(error => console.warn('[session] could not clear device tracking state', error));
    if (offlineToken) {
      await clearOfflineSession(ownerId, offlineToken).catch(error => console.warn('[session] could not clear cached field data', error));
    }
    setUser(null);
  }, []);

  const requestLogout = useCallback(async (ownerId: string) => {
    const result = await flushOutbox(ownerId).catch(() => null);
    if (!result || result.pending > 0) {
      const detail = result
        ? `ما زال هناك ${result.pending} عنصر محفوظ على الهاتف ولم يصل إلى السيرفر. ابقَ داخل الحساب وجرّب المزامنة، أو سجّل الخروج مع إبقاء البيانات المعلّقة على الجهاز للحساب نفسه.`
        : 'تعذر التأكد من حالة المزامنة. يمكنك البقاء داخل الحساب والمحاولة لاحقًا، أو تسجيل الخروج مع إبقاء البيانات المعلّقة محفوظة على الجهاز.';
      Alert.alert('بيانات لم تتم مزامنتها', detail, [
        { text: 'البقاء في الحساب', style: 'cancel' },
        { text: 'تسجيل الخروج وترك المعلّق محفوظًا', style: 'destructive', onPress: () => { void completeLogout(ownerId); } },
      ]);
      return;
    }
    await completeLogout(ownerId);
  }, [completeLogout]);

  useEffect(() => {
    const unsubscribe = onMockLocationDetected(() => Alert.alert('تم اكتشاف موقع محاكى', MOCK_LOCATION_MESSAGE));
    void initializePushHandling().catch(() => undefined);
    return unsubscribe;
  }, []);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    let active = true;
    let subscription: { remove: () => void } | undefined;
    const openForNotification = (response: import('expo-notifications').NotificationResponse) => {
      const data = response.notification.request.content.data as { type?: string };
      if (data.type === 'report_reviewed' || data.type === 'daily_report_reviewed') setTab('home');
      void field.refresh();
    };
    void import('expo-notifications').then(async Notifications => {
      if (!active) return;
      subscription = Notifications.addNotificationResponseReceivedListener(openForNotification);
      const last = await Notifications.getLastNotificationResponseAsync();
      if (active && last) {
        openForNotification(last);
        await Notifications.clearLastNotificationResponseAsync();
      }
    }).catch(() => undefined);
    return () => { active = false; subscription?.remove(); };
  }, [field.refresh]);

  useEffect(() => {
    (async () => {
      try {
        const token = await getToken();
        if (!token) {
          setUser(null);
          const cachedSession = await getOfflineSession();
          if (cachedSession) await clearOfflineSession(cachedSession.user.id).catch(error => console.warn('[session] could not clear old field data', error));
          await deactivateOutboxUser(); setUser(null); return;
        }
        const signedIn = await me();
        await activateOutboxUser(signedIn.id);
        setUser(signedIn);
      } catch (error) {
        const token = await getToken();
        const session = (error as { status?: number }).status === 0 && token ? await getOfflineSession(token) : null;
        if (session && canUseOfflineSession(session, token, getBootInfo())) {
          await activateOutboxUser(session.user.id);
          setUser(session.user);
        } else {
          setUser(null);
          await deactivateOutboxUser();
          if (token && session && isOfflineSessionExpired(session, getBootInfo())) {
            await clearCurrentSession().catch(error => console.warn('[session] could not clear expired token', error));
            await clearOfflineSession(session.user.id, token).catch(error => console.warn('[session] could not clear expired field data', error));
            await clearDeviceData().catch(error => console.warn('[session] could not clear expired tracking state', error));
          } else if (token) {
            const staleSession = await getOfflineSession();
            if (staleSession && staleSession.token !== token) {
              await clearOfflineSession(staleSession.user.id, staleSession.token).catch(error => console.warn('[session] could not clear mismatched field data', error));
            }
          }
        }
      }
      finally { setChecking(false); }
    })();
  }, []);

  if (UNCONFIGURED) {
    return (
      <View style={styles.loading}>
        <Text style={[styles.loadingText, { maxWidth: 320, textAlign: 'center', fontSize: 14, lineHeight: 24 }]}>
          النسخة المثبَّتة دي مش مربوطة بسيرفر الشركة، فمش هينفع تسجّل الدخول.
          كلّم المسؤول عن نشر التطبيق يعيد بناءها بعنوان السيرفر.
        </Text>
      </View>
    );
  }

  if (checking || user === undefined) {
    return <View style={styles.loading}><ActivityIndicator color={colors.green700} /><Text style={styles.loadingText}>جارٍ التحقق من الجلسة…</Text></View>;
  }
  if (!user) {
    return (
      <SafeAreaView style={styles.screen} edges={['top', 'left', 'right', 'bottom']}>
        <StatusBar style="light" />
        <LoginScreen onLogin={value => {
          void activateOutboxUser(value.id).catch(() => undefined).then(() => { setUser(value); setTab('home'); });
        }} />
      </SafeAreaView>
    );
  }

  const shift = field.summary?.shift ?? null;
  return (
    <View style={styles.screen}>
      <SafeAreaView style={styles.safe} edges={['top', 'left', 'right']}>
        {shift ? <LiveBanner since={shift.started_at} pending={field.pending} trackingActive={field.trackingActive} /> : null}
        {/* The sync warning is app-wide (a phone clock the server refuses), so it lives in the
            top bar where every tab shows it — not inside one screen's card. */}
        {field.syncNotice || field.gpsSaveNotice || field.offlineNotice || field.backgroundNotice || field.restoredAgeNotice ? (
          <View style={[styles.errorBar, styles.noticeBar]}>
            <Text style={styles.noticeText}>⚠ {[field.syncNotice, field.gpsSaveNotice, field.offlineNotice, field.restoredAgeNotice, field.backgroundNotice].filter(Boolean).join(' ')}</Text>
          </View>
        ) : null}
        {field.error && <View style={styles.errorBar}><Text style={styles.errorText}>{field.error}</Text></View>}
        <View style={styles.body}>
          <ScreenBoundary key={tab} onReset={() => setTab('home')}>
            {tab === 'home' && (
              <HomeScreen
                user={user}
                field={field}
                onOpenVisits={() => selectTab('visits')}
              />
            )}
            {tab === 'visits' && <VisitsScreen user={user} field={field} />}
            {tab === 'customers' && <CustomersScreen field={field} />}
            {tab === 'stock' && <StockScreen />}
            {tab === 'settings' && (
              <SettingsScreen
                user={user}
                field={field}
                onLogout={() => { void requestLogout(user.id); }}
                // The server has deleted the account. Stop producers, but preserve any unsent work.
                onDeleted={async () => {
                  let trackingStopped = true;
                  await stopTracking().catch(() => { trackingStopped = false; });
                  let cleanupFailed = false;
                  await deactivateOutboxUser().catch(() => { cleanupFailed = true; });
                  setUser(null);
                  let pending: number | null = null;
                  try { pending = await countPendingOutbox(); } catch { /* unknown is not empty */ }
                  await clearCurrentSession().catch(() => { cleanupFailed = true; });
                  await clearOfflineSession(user.id).catch(() => { cleanupFailed = true; });
                  await clearDeviceData().catch(() => { cleanupFailed = true; });
                  const warnings: string[] = [];
                  if (cleanupFailed) warnings.push('تعذر تأكيد تنظيف بيانات الجلسة على الهاتف؛ راجع المكتب.');
                  if (!trackingStopped) warnings.push('تعذر تأكيد إيقاف الموقع؛ أوقفه من إعدادات الهاتف وتحقق من توقفه.');
                  if (pending === null || pending > 0) warnings.push('قد تكون بيانات معلقة ما زالت على الهاتف. لم نمسحها؛ لا تمسح بيانات التطبيق وراجع المكتب.');
                  if (warnings.length) {
                    const message = warnings.join('\n');
                    if (Platform.OS === 'web') window.alert(message); else Alert.alert('تم حذف الحساب: راجع التنبيهات', message);
                  }
                }}
              />
            )}
          </ScreenBoundary>
        </View>
      </SafeAreaView>
      <View style={[styles.tabBar, { paddingBottom: Math.max(8, insets.bottom) }]}>
        {TABS.map(item => {
          const active = tab === item.id;
          return (
            <Pressable
              key={item.id}
              style={({ pressed }) => [styles.tab, pressed && styles.tabPressed]}
              onPress={() => selectTab(item.id)}
              hitSlop={10}
              android_ripple={{ borderless: true }}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              accessibilityLabel={item.label}
            >
              <View style={[styles.tabIconWrap, active && styles.tabIconActive]}>
                <Text style={[styles.tabIcon, active && styles.tabIconTextActive]}>{item.icon}</Text>
              </View>
              <Text style={[styles.tabLabel, active && styles.tabLabelActive]}>{item.label}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function LiveBanner({ since, pending, trackingActive }: { since: number; pending: number; trackingActive: boolean }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return (
    <View style={styles.liveBar}>
      <View style={styles.liveDot} />
      <Text style={styles.liveText}>{trackingActive ? 'تسجيل الموقع شغّال' : 'الوردية مفتوحة، استأنف تسجيل الموقع'} · {hhmmss(now - since)}</Text>
      {pending > 0 ? <Text style={styles.livePending}>{pending} بالانتظار</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  shell: { flex: 1, backgroundColor: '#dde6ee', alignItems: 'center' },
  frame: {
    flex: 1, width: '100%', maxWidth: 540, backgroundColor: colors.cream, overflow: 'hidden',
    ...(Platform.OS === 'web' ? { boxShadow: '0 26px 80px rgba(7,23,38,0.18)' } : null),
  },
  screen: { flex: 1, backgroundColor: colors.cream },
  safe: { flex: 1 },
  body: { flex: 1 },
  loading: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: space.sm, backgroundColor: colors.cream },
  loadingText: { fontFamily: fonts.regular, fontSize: 12.5, color: colors.muted },
  liveBar: { flexDirection: 'row-reverse', alignItems: 'center', gap: 8, backgroundColor: colors.green900, paddingHorizontal: space.lg, paddingVertical: 7 },
  liveDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#7ee2a8' },
  liveText: { flex: 1, fontFamily: fonts.medium, fontSize: 12, color: '#e8f3ea', textAlign: 'right' },
  livePending: { fontFamily: fonts.regular, fontSize: 11, color: '#f5e6c8' },
  errorBar: { backgroundColor: colors.dangerSoft, paddingHorizontal: space.lg, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#efcaca' },
  errorText: { fontFamily: fonts.regular, fontSize: 12, color: colors.danger, textAlign: 'right' },
  noticeBar: { backgroundColor: '#fdf3d7', borderBottomColor: '#e8d08a' },
  noticeText: { fontFamily: fonts.regular, fontSize: 12, color: '#7a5a12', textAlign: 'right', lineHeight: 19 },
  screenError: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: space.sm, padding: space.xl, backgroundColor: colors.cream },
  screenErrorTitle: { fontFamily: fonts.bold, fontSize: 17, color: colors.green900, textAlign: 'center' },
  screenErrorText: { fontFamily: fonts.regular, fontSize: 13, color: colors.muted, textAlign: 'center', lineHeight: 22 },
  screenErrorButton: { marginTop: space.sm, borderRadius: radius.md, backgroundColor: colors.green700, paddingHorizontal: 18, paddingVertical: 12 },
  screenErrorButtonText: { fontFamily: fonts.bold, fontSize: 14, color: '#fdf8ec' },
  tabBar: {
    flexDirection: 'row-reverse', backgroundColor: colors.white, borderTopWidth: 1, borderTopColor: colors.line,
    paddingBottom: 8, paddingTop: 8, paddingHorizontal: 6, elevation: 8, zIndex: 10,
  },
  tab: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 3, minHeight: 56, borderRadius: 12 },
  tabPressed: { backgroundColor: colors.mint },
  tabIconWrap: { width: 34, height: 26, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  tabIconActive: { backgroundColor: colors.mint },
  tabIcon: { fontSize: 16, color: colors.muted },
  tabIconTextActive: { color: colors.green700 },
  tabLabel: { fontFamily: fonts.regular, fontSize: 10.5, color: colors.muted },
  tabLabelActive: { fontFamily: fonts.bold, color: colors.green900 },
});
