export type ReportDelivery = { status: 'sent' } | { status: 'queued'; reason: 'connection' | 'session' | 'storage' | 'confirmation' };

/** Persist the exact report before the first request, so interruption cannot lose its retry ID. */
export async function deliverReportSafely<T extends { id: string }>(report: T, ops: {
  save(value: T): Promise<void>; send(value: T): Promise<unknown>; remove(id: string): Promise<void>;
}): Promise<ReportDelivery> {
  await ops.save(report);
  try {
    await ops.send(report);
  } catch (error) {
    const { status = 0, code } = (error ?? {}) as { status?: number; code?: string };
    if (code === 'ACTION_CONFIRMATION_UNCERTAIN' || code === 'REPORT_DELETED') return { status: 'queued', reason: 'confirmation' };
    if (status === 401) return { status: 'queued', reason: 'session' };
    if (status === 0 || status === 408 || status === 429 || status >= 500) return { status: 'queued', reason: 'connection' };
    // A 4xx can come from a proxy even after forwarding the request. Preserve the original ID
    // until replay confirms it; persistent refusals stay saved and require manual review.
    return { status: 'queued', reason: 'confirmation' };
  }
  try { await ops.remove(report.id); }
  catch { return { status: 'queued', reason: 'storage' }; }
  return { status: 'sent' };
}
