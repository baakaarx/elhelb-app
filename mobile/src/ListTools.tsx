import { View } from 'react-native';
import { Body, Button, Field, Row } from './ui';

type Props={label:string;placeholder?:string;query:string;onQuery:(value:string)=>void;collapsed:boolean;setCollapsed:(value:boolean)=>void;all:boolean;setAll:(value:boolean)=>void;count:number;shown:number};
export default function ListTools({label,placeholder='اكتب للبحث',query,onQuery,collapsed,setCollapsed,all,setAll,count,shown}:Props) {
  return <View style={{gap:8}}>
    <Field label={`بحث في ${label}`} value={query} onChangeText={onQuery} placeholder={placeholder} autoCapitalize="none" />
    <Body muted>{query ? `${count} نتيجة` : `${count} سجل`}{!collapsed && shown<count ? ` · المعروض ${shown}` : ''}</Body>
    <Row style={{gap:8}}>
      <Button size="sm" variant="soft" label={collapsed?'فتح القائمة':'طي القائمة'} onPress={()=>setCollapsed(!collapsed)} />
      {!collapsed&&count>shown&&<Button size="sm" variant="soft" label="عرض كل النتائج" onPress={()=>setAll(true)} />}
      {!collapsed&&all&&count>10&&<Button size="sm" variant="soft" label="عرض أقل" onPress={()=>setAll(false)} />}
    </Row>
  </View>;
}
