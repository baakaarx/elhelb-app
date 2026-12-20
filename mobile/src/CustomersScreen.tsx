import { useEffect, useMemo, useState } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { colors, fonts, radius, space } from './theme';
import { Body, Button, Card, Empty } from './ui';
import CollectionSheet from './CollectionSheet';
import NewCustomerSheet from './NewCustomerSheet';
import ListTools from './ListTools';
import { listMatches, useListDisplay } from './listSearch';
import type { FieldBundle } from './useField';

const normalize = (value: string) => value.toLocaleLowerCase().replace(/[٠-٩]/g, c => String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).replace(/[۰-۹]/g, c => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(c)));

/** The company book assigned to this engineer, not the device's private contacts. */
export default function CustomersScreen({ field }: { field: FieldBundle }) {
  const [error, setError] = useState('');
  const [collectOpen, setCollectOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addedNotice, setAddedNotice] = useState('');
  useEffect(() => { void field.loadCustomers(); }, [field.loadCustomers]);
  const customers = useMemo(() => [...field.customers].sort((a,b)=>a.name.localeCompare(b.name,'ar') || a.id.localeCompare(b.id)), [field.customers]);
  const list = useListDisplay(customers, (c,q)=>listMatches(q,c.name,c.phone,c.governorate,c.district,c.village,c.id));
  const call = async (phone: string) => {
    const digits = normalize(phone);
    if (!/^\+?[\d\s()-]+$/.test(digits) || !/\d/.test(digits)) { setError('رقم العميل غير واضح. راجع المكتب قبل الاتصال.'); return; }
    try { setError(''); await Linking.openURL(`tel:${digits.replace(/[\s()-]/g, '')}`); }
    catch { setError('تعذر فتح تطبيق الاتصال على الجهاز.'); }
  };
  return <><ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
    <Text style={styles.title}>عملائي</Text>
    <Body muted>عملاء الشركة المسندين إليك فقط · {field.customers.length} عميل</Body>
    <ListTools label="العملاء" placeholder="ابحث عن عميل" query={list.query} onQuery={list.changeQuery} collapsed={list.collapsed} setCollapsed={list.setCollapsed} all={list.all} setAll={list.setAll} count={list.filtered.length} shown={list.displayed.length} />
    <View style={styles.rowGap}>
      <Button style={{ flex: 1 }} variant="soft" size="sm" label={field.customersLoading ? 'جارٍ تحديث العملاء…' : 'تحديث العملاء'} onPress={() => { void field.loadCustomers(); }} disabled={field.customersLoading} />
      <Button style={{ flex: 1 }} size="sm" label="قبضت من عميل" onPress={() => setCollectOpen(true)} />
    </View>
    {/* العميل الجديد من حق اللي يجيبه: زر مباشِر هنا، مش عبر المكتب — والصف بيتسجّل مسنَدًا للمهندس. */}
    <Button label="+ عميل جديد" onPress={() => { setAddedNotice(''); setAddOpen(true); }} />
    {field.customersNotice ? <Body muted>{field.customersNotice}</Body> : null}
    {addedNotice ? <Text style={styles.ok}>{addedNotice}</Text> : null}
    {error ? <Text style={styles.error}>{error}</Text> : null}
    {!list.collapsed && (list.filtered.length === 0 ? <Empty title={field.customersLoading ? 'جارٍ تحميل العملاء…' : list.query ? 'مفيش عميل مطابق للبحث' : 'مفيش عملاء في قائمتك'} hint={list.query ? 'جرّب اسمًا أو رقمًا آخر.' : 'العملاء المسندين إليك بيظهرن هنا. اللي تجيبه بنفسك اضغط «+ عميل جديد».'} /> : list.displayed.map(customer => <Card key={customer.id} style={styles.card}>
      <View style={styles.details}>
        <Text style={styles.name}>{customer.name}</Text>
        {customer.phone ? <Text style={styles.phone}>{customer.phone}</Text> : <Text style={styles.detail}>رقم الهاتف غير مسجل</Text>}
        <Text style={styles.detail}>{[customer.governorate, customer.district, customer.village].filter(Boolean).join(' · ') || 'العنوان غير مسجل'}</Text>
        {customer.notes ? <Text style={styles.detail}>ملاحظة المكتب: {customer.notes}</Text> : null}
      </View>
      {customer.phone ? <Pressable accessibilityRole="button" accessibilityLabel={`اتصل بـ ${customer.name}`} onPress={() => { void call(customer.phone); }} style={styles.call}><Text style={styles.callText}>اتصال</Text></Pressable> : null}
    </Card>))}
  </ScrollView>
    <CollectionSheet visible={collectOpen} customers={field.customers} onClose={() => setCollectOpen(false)} />
    <NewCustomerSheet
      visible={addOpen}
      onClose={() => setAddOpen(false)}
      onCreated={name => {
        setAddOpen(false);
        setAddedNotice(`اتضاف «${name}» لقائمتك ومتسجّل باسمك عند المكتب.`);
        void field.loadCustomers();
      }}
    />
  </>;
}
const styles = StyleSheet.create({
  scroll: { padding: space.lg, gap: space.md, paddingBottom: 36 },
  rowGap: { flexDirection: 'row-reverse', gap: space.sm },
  title: { fontFamily: fonts.bold, fontSize: 25, color: colors.green900, textAlign: 'right' },
  card: { flexDirection: 'row-reverse', alignItems: 'center', gap: space.md },
  details: { flex: 1, minWidth: 0, gap: 3 },
  name: { fontFamily: fonts.bold, fontSize: 16, color: colors.ink, textAlign: 'right' },
  phone: { fontFamily: fonts.medium, fontSize: 14, color: colors.green900, textAlign: 'right' },
  detail: { fontFamily: fonts.regular, fontSize: 12, color: colors.muted, textAlign: 'right' },
  error: { fontFamily: fonts.medium, color: colors.danger, textAlign: 'right' },
  ok: { fontFamily: fonts.medium, color: colors.green700, textAlign: 'right' },
  call: { paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.mint, borderRadius: radius.md },
  callText: { fontFamily: fonts.bold, color: colors.green700 },
});
