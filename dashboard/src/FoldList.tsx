import { useId, useState, type ReactNode } from 'react';

/** Keep the mounted table and any edit draft intact when it is hidden. */
export default function FoldList({label,children}:{label:string;children:ReactNode}) {
  const [open,setOpen]=useState(true);const id=useId();
  return <div className="fold-list"><button type="button" className="btn ghost sm" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(v=>!v)}>{open?`طي ${label}`:`فتح ${label}`}</button><div id={id} hidden={!open}>{children}</div></div>;
}
