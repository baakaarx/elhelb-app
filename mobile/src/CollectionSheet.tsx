import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { Body, Button, Card, Empty, Field, Sheet } from './ui';
import { colors, fonts, radius, space } from './theme';
import { cancelFieldCollection, createFieldCollection, myFieldCollections, type FieldCollection } from './api';
import { randomUUID } from './tracking';
import type { Customer } from './types';

/**
 * «قبضت من العميل كذا».
 *
 * The money is real either way; what this screen fixes is that the two records of it can be
 * compared. Nothing here claims a balance moved — the office confirms, and only then does the
 * customer's account change. That is why a request can be filed in a village with one bar of
 * signal and settled days later without anybody's numbers being wrong in between.
 *
 * There is no photo button here: the app ships no camera module, and adding one to send a picture
 * would be a dependency decision the project owner has to make, not a side effect of this screen.
 * The server accepts an image (a bounded data URL) and the office review screen displays it, so
 * wiring a camera in later is a one-line change on the client and needs nothing from the API.
 */
const statusText: Record<FieldCollection['status'], string> = {
  pending: 'مستني المكتب', approved: 'اتأكد واتسجل', rejected: 'مرفوض',
};

export default function CollectionSheet({ visible, customers, onClose }: {
  visible: boolean;
  customers: Customer[];
  onClose: () => void;
}) {
  const [customerId, setCustomerId] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [rows, setRows] = useState<FieldCollection[] | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');

  const load = useCallback(async () => {
    try { const result = await myFieldCollections(); setRows(result.collections); setError(''); }
    catch { setRows([]); setError('تعذر تحميل طلباتك المحفوظة. الطلب الجديد لسه ممكن يتبعت.'); }
  }, []);
  useEffect(() => { if (visible) void load(); }, [visible, load]);

  const chosen = customers.find(c => c.id === customerId);
  const filtered = customers.filter(c => !query.trim() || c.name.includes(query.trim()));
  const value = Number(amount.replace(/,/g, '.'));
  const valid = !!chosen && Number.isFinite(value) && value > 0 && Math.round(value * 100) > 0;

  async function submit() {
    if (!valid) return;
    setBusy(true); setError(''); setMessage('');
    try {
      const result = await createFieldCollection({
        id: randomUUID(),
        customerId,
        amount: value,
        note: note.trim(),
      });
      setMessage(result.duplicate ? 'الطلب كان مسجل قبل كده.' : `اتسجل طلب تحصيل ${value} ج.م من ${chosen!.name}. المكتب هيراجعه.`);
      setAmount(''); setNote(''); setCustomerId(''); setQuery('');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذر إرسال طلب التحصيل. جرّب لما تكون فيه شبكة.');
    } finally { setBusy(false); }
  }

  async function cancel(row: FieldCollection) {
    setBusy(true); setError(''); setMessage('');
    try { await cancelFieldCollection(row.id); setMessage('اتلغى الطلب.'); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذر إلغاء الطلب.'); }
    finally { setBusy(false); }
  }

  return <Sheet visible={visible} onClose={onClose} title="تحصيل من عميل">
    <Body>سجّل اللي قبضته. <Text style={styles.strong}>المبلغ ما بيتحسبش على العميل غير لما المكتب يأكد.</Text> لو الشبكة قطعت، ابعت تاني بنفس الزر — مفيش تكرار.</Body>
    {error ? <Text style={styles.error}>{error}</Text> : null}
    {message ? <Text style={styles.ok}>{message}</Text> : null}

    <Field label="ابحث عن العميل" value={query} onChangeText={setQuery} placeholder="اكتب اسم العميل" />
    <View style={styles.picker}>
      {filtered.slice(0, 20).map(c => <Pressable key={c.id} onPress={() => { setCustomerId(c.id); setQuery(c.name); }} style={[styles.chip, customerId === c.id && styles.chipOn]}>
        <Text style={[styles.chipText, customerId === c.id && styles.chipTextOn]}>{c.name}</Text>
      </Pressable>)}
      {filtered.length === 0 ? <Empty title="مفيش عميل بالاسم ده" hint="راجع «عملائي» أو اطلب من المكتب يضيفه." /> : null}
    </View>

    <Field label="المبلغ المقبوض (ج.م)" value={amount} onChangeText={setAmount} keyboardType="decimal-pad" placeholder="0" />
    <Field label="ملاحظة (اختياري)" value={note} onChangeText={setNote} placeholder="مثال: دفعة على حساب اليوريا" />
    <Button label={busy ? 'جارٍ الإرسال…' : 'إرسال طلب التحصيل'} onPress={() => void submit()} disabled={!valid || busy} loading={busy} />

    <Text style={styles.section}>طلباتك</Text>
    {rows === null ? <ActivityIndicator color={colors.green700} /> : rows.length === 0 ? <Empty title="مفيش طلبات تحصيل" hint="أول طلب هتسجله هيظهر هنا مع حالته." /> :
      rows.slice(0, 10).map(row => <Card key={row.id}>
        <Text style={styles.rowTitle}>{row.customerName} · {row.amount.toLocaleString('ar-EG')} ج.م</Text>
        <Text style={styles.rowMeta}>{statusText[row.status]}{row.decidedByName ? ` · ${row.decidedByName}` : ''}</Text>
        {row.reason ? <Text style={styles.reason}>سبب الرفض: {row.reason}</Text> : null}
        {row.status === 'pending' ? <Button label="إلغاء الطلب" onPress={() => void cancel(row)} variant="ghost" disabled={busy} /> : null}
      </Card>)}
  </Sheet>;
}

const styles = StyleSheet.create({
  strong: { fontFamily: fonts.bold },
  error: { color: colors.danger, marginVertical: space.sm, fontFamily: fonts.medium },
  ok: { color: colors.green700, marginVertical: space.sm, fontFamily: fonts.medium },
  picker: { flexDirection: 'row-reverse', flexWrap: 'wrap', gap: space.xs, marginVertical: space.sm },
  chip: { paddingHorizontal: space.sm, paddingVertical: 6, borderRadius: radius.md, backgroundColor: colors.white, borderWidth: 1, borderColor: colors.line },
  chipOn: { backgroundColor: colors.green700, borderColor: colors.green700 },
  chipText: { fontFamily: fonts.medium, color: colors.ink },
  chipTextOn: { color: colors.white },
  section: { fontFamily: fonts.bold, fontSize: 16, marginTop: space.lg, marginBottom: space.sm, color: colors.ink },
  rowTitle: { fontFamily: fonts.bold, color: colors.ink },
  reason: { fontFamily: fonts.medium, fontSize: 12, color: colors.danger, textAlign: 'right' },
  rowMeta: { fontFamily: fonts.regular, color: colors.muted, marginBottom: space.xs },
});
