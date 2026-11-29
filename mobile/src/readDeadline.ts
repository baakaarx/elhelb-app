/** Bound an operation even when fetch ignores abort; callers decide which writes are safe to time out. */
export async function readWithDeadline<T>(work: (signal: AbortSignal) => Promise<T>, milliseconds = 30_000): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('read timed out')); }, milliseconds);
  });
  try { return await Promise.race([work(controller.signal), timeout]); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}
