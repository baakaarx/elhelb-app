import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text } from 'react-native';
import { Body, Button, Card, Empty } from './ui';
import { colors, fonts, space } from './theme';
import { availableStock, type AvailableItem } from './api';

const categoryText: Record<string, string> = { fertilizer: 'أسمدة', pesticide: 'مبيدات', other: 'مواد' };

/**
 * «المخزن» — الرصيد المتاح من السيرفر، لحظة ما الشاشة تتفتح.
 *
 * المطلوب لايف بالمعنى الحرفي: كل دخول للتبويب سؤال جديد للسيرفر، ومفيش نسخة مخزّنة تتقدّم
 * على نفسها — المهندس بيراجع الاستوك قبل ما يعمل طلبيه، ورقم قديم أخطر من رقم ناقص. الأرقام
 * نفسها هي أرقام المكتب (نفس الجدول، نفس استثناء المخزن التالف)، فالسؤال «فيه كذا؟» بيجي
 * بإجابة واحدة في الاتنين.
 */
export default function StockScreen() {
  // null = لسه ما اتسألش؛ القائمة الفارغة حالة حقيقية (مفيش متاح) ومختلفة عن «لسه».
  const [items, setItems] = useState<AvailableItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [loadedAt, setLoadedAt] = useState<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await availableStock();
      setItems(result.items);
      setLoadedAt(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر تحميل المخزن. جرّب تاني.');
    } finally {
      setLoading(false);
    }
  }, []);

  // كل دخول للتبويب يعيد السؤال: الشاشة بتتعمل من جديد مع كل تبديل (key={tab})، والزر بعدها
  // لمن يريد رقمًا أحدث من لحظة الدخول نفسها.
  useEffect(() => { void load(); }, [load]);

  return <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
    <Text style={styles.title}>المخزن</Text>
    <Body muted>البضاعة المتاحة الآن من السيرفر · {items ? `${items.length} صنف` : '…'}</Body>
    <Button variant="soft" size="sm" label={loading ? 'جارٍ التحديث…' : 'تحديث من السيرفر'} onPress={() => void load()} disabled={loading} />
    {error ? <Text style={styles.error}>{error}</Text> : null}
    {items === null && !error ? <ActivityIndicator color={colors.green700} style={{ marginTop: space.lg }} /> : null}
    {items !== null && items.length === 0 && !error ? <Empty title="مفيش بضاعة متاحة دلوقتي" hint="لو المكتب سجّل رصيد جديد هتظهر بعد التحديث. لو الشبكة واقفة، رسالة الخطأ فوق هي السبب." /> : null}
    {items && items.length > 0 ? items.map(item => <Card key={item.id} style={styles.card}>
      <Text style={styles.name}>{item.name}</Text>
      <Text style={styles.detail}>
        {[item.unitSize ? `${item.unitSize}` : '', categoryText[item.category] || 'مواد'].filter(Boolean).join(' · ')}
      </Text>
      <Text style={styles.qty}>{item.qty.toLocaleString('ar-EG', { maximumFractionDigits: 3 })} {item.unit}</Text>
    </Card>) : null}
    {/* عرض عمر الرقم أهم وقت الفشل: التحديث وقع والأرقام المعروضة قديمة — لازم يتقال إمتى. */}
    {loadedAt !== null ? <Body muted>آخر قراءة: {new Date(loadedAt).toLocaleTimeString('ar-EG')}</Body> : null}
  </ScrollView>;
}

const styles = StyleSheet.create({
  scroll: { padding: space.lg, gap: space.md, paddingBottom: 36 },
  title: { fontFamily: fonts.bold, fontSize: 25, color: colors.green900, textAlign: 'right' },
  error: { fontFamily: fonts.medium, color: colors.danger, textAlign: 'right' },
  card: { gap: 3 },
  name: { fontFamily: fonts.bold, fontSize: 16, color: colors.ink, textAlign: 'right' },
  detail: { fontFamily: fonts.regular, fontSize: 12, color: colors.muted, textAlign: 'right' },
  qty: { fontFamily: fonts.bold, fontSize: 15, color: colors.green900, textAlign: 'right' },
});
