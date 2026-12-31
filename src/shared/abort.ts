export function untilAborted<T>(
  task: Promise<T>,
  signal?: AbortSignal | null,
): Promise<T | undefined> {
  if (!signal) return task;
  return new Promise((resolve, reject) => {
    const abort = () => resolve(undefined);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    task.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
