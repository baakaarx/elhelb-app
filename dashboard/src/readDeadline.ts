export class ReadTimeoutError extends Error {}

/** Bound reads (including response bodies) while preserving caller-requested cancellation. */
export async function dashboardReadWithDeadline<T>(work: (signal: AbortSignal) => Promise<T>, external?: AbortSignal | null, milliseconds = 30_000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => { controller.abort(); reject(new DOMException('Request cancelled', 'AbortError')); };
    if (external?.aborted) onAbort(); else external?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => { controller.abort(); reject(new ReadTimeoutError('read timed out')); }, milliseconds);
  });
  try {
    if (external?.aborted) return await cancelled;
    return await Promise.race([work(controller.signal), cancelled]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort) external?.removeEventListener('abort', onAbort);
  }
}
