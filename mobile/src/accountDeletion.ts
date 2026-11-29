export type DeletionSyncResult = { pending: number; blockedByOwner?: boolean };

/** Never delete a server account while locally saved work is known or cannot be checked. */
export async function deleteAccountAfterSync(ops: {
  sync(): Promise<DeletionSyncResult>;
  erase(): Promise<unknown>;
  after(): Promise<void>;
  allowUnverified?: boolean;
}): Promise<void> {
  let sync: DeletionSyncResult;
  try { sync = await ops.sync(); }
  catch {
    if (!ops.allowUnverified) throw new Error('تعذر التأكد من مزامنة البيانات. لم نطلب حذف الحساب؛ لا تمسح بيانات التطبيق وراجع المكتب.');
    sync = { pending: 0 };
  }
  if (!ops.allowUnverified && (!sync || !Number.isSafeInteger(sync.pending) || sync.pending < 0 || sync.blockedByOwner)) {
    throw new Error('تعذر التأكد من ملكية أو حالة البيانات المعلقة. لم نطلب حذف الحساب؛ راجع المكتب.');
  }
  if (!ops.allowUnverified && sync.pending > 0) {
    throw new Error(`في ${sync.pending} عنصر محفوظ على الهاتف لم تتم مزامنته. لم نطلب حذف الحساب؛ راجع المزامنة والمكتب ولا تمسح بيانات التطبيق.`);
  }
  await ops.erase();
  await ops.after();
}
