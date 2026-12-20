import { useState } from 'react';
import { StyleSheet, Text } from 'react-native';
import { Body, Button, Field, Sheet } from './ui';
import { colors, fonts, space } from './theme';
import { createCustomer } from './api';

/**
 * «عميل جديد» — أول تعديل بيعمله المهندس في بياناته.
 *
 * الفكرة كلها في سطر واحد: اللي يجيب عميل جديد **من حقه يضيفه**، والصف بيتسجّل مسنَدًا له
 * من أول لحظة — عشان داشبورد المكتب يقول «المهندس الفلاني» من غير ما المكتب يعيد يدوي. كل
 * قرار تاني (نوع السعر، النقل لمهندس تاني) فاضل قرار المكتب، والسيرفر بيرفض أي محاولة عكس
 * كده برسالة واضحة مش بإعادة كتابة صامتة.
 *
 * مفيش حفظ هنا offline عن قصد: العميل الجديد محتاج السيرفر يعرفه فورًا (قائمته وقائمة
 * زملائه ومساراته)، وطابور الـoutbox مالوش دعوة بالصف ده.
 */
export default function NewCustomerSheet({ visible, onClose, onCreated }: {
  visible: boolean;
  onClose: () => void;
  /** اسم العميل بعد النجاح — الشاشة الأم بتستخدمه في رسالة التأكيد وحدّث القائمة. */
  onCreated: (name: string) => void;
}) {
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [governorate, setGovernorate] = useState('');
  const [district, setDistrict] = useState('');
  const [village, setVillage] = useState('');
  const [notes, setNotes] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // نفس حدّ السيرفر (اسم من حرفين على الأقل) — الخطأ الأول يمنع الطلب مش يستقبله.
  const valid = name.trim().length >= 2;

  async function submit() {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      await createCustomer({
        name: name.trim(),
        phone: phone.trim(),
        governorate: governorate.trim(),
        district: district.trim(),
        village: village.trim(),
        notes: notes.trim(),
      });
      const created = name.trim();
      setName(''); setPhone(''); setGovernorate(''); setDistrict(''); setVillage(''); setNotes('');
      onCreated(created);
    } catch (e) {
      // رسائل السيرفر بالعربي بتوصل زي ما هي («موجود في قائمتك» و«موجود في قائمة الشركة»).
      setError(e instanceof Error ? e.message : 'تعذر إضافة العميل. جرّب تاني لما تكون في شبكة.');
    } finally {
      setBusy(false);
    }
  }

  return <Sheet visible={visible} onClose={onClose} title="عميل جديد">
    <Body>سجّل العميل اللي جبته. <Text style={styles.strong}>بيتسجّل باسمك في قائمة المكتب مباشرة.</Text> رقم الهاتف والعنوان يظهروا لك في «عملائي»، والمكتب يقدر يعدّلهم بعد كده.</Body>
    {error ? <Text style={styles.error}>{error}</Text> : null}
    <Field label="اسم العميل / المزرعة" value={name} onChangeText={setName} placeholder="مثال: مزرعة النور" />
    <Field label="رقم الهاتف (اختياري)" value={phone} onChangeText={setPhone} placeholder="01xxxxxxxxx" keyboardType="phone-pad" />
    <Field label="المحافظة (اختياري)" value={governorate} onChangeText={setGovernorate} placeholder="مثال: الغربية" />
    <Field label="المركز / القضاء (اختياري)" value={district} onChangeText={setDistrict} placeholder="مثال: طنطا" />
    <Field label="القرية (اختياري)" value={village} onChangeText={setVillage} placeholder="مثال: محلة كبيرة" />
    <Field label="ملاحظة (اختياري)" value={notes} onChangeText={setNotes} placeholder="محصوله، أرضه، أي حاجة تهمك" />
    <Button label={busy ? 'جارٍ الحفظ…' : 'حفظ العميل'} onPress={() => void submit()} disabled={!valid || busy} loading={busy} />
  </Sheet>;
}

const styles = StyleSheet.create({
  strong: { fontFamily: fonts.bold },
  error: { color: colors.danger, marginVertical: space.sm, fontFamily: fonts.medium, textAlign: 'right' },
});
