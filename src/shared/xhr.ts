// An XHR can be reused. Undo only our properties, leaving any later hooks intact.
export function overrideXhr(xhr: XMLHttpRequest, properties: PropertyDescriptorMap): () => void {
  const originals = new Map<string, PropertyDescriptor | undefined>();
  function restore() {
    for (const [key, original] of originals) {
      const current = Object.getOwnPropertyDescriptor(xhr, key);
      const ours = properties[key]!;
      if (!current?.configurable || current.get !== ours.get || current.value !== ours.value)
        continue;
      if (original) Object.defineProperty(xhr, key, original);
      else Reflect.deleteProperty(xhr, key);
    }
  }
  try {
    for (const [key, descriptor] of Object.entries(properties)) {
      const original = Object.getOwnPropertyDescriptor(xhr, key);
      Object.defineProperty(xhr, key, { configurable: true, ...descriptor });
      originals.set(key, original);
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

export function dispatchXhrEvents(
  xhr: XMLHttpRequest,
  current: () => boolean,
  realm = globalThis,
): void {
  // A handler can abort or reopen the request between any two events.
  for (const type of ['readystatechange', 'load', 'loadend']) {
    if (!current()) return;
    const EventType = type === 'readystatechange' ? realm.Event : realm.ProgressEvent;
    xhr.dispatchEvent(new EventType(type));
  }
}
