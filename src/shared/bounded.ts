function trim<K>(entries: Set<K> | Map<K, unknown>, limit: number, newest: K, pin?: K): void {
  if (entries.size <= limit) return;
  for (const key of entries.keys()) {
    if (key !== pin && key !== newest) entries.delete(key);
    if (entries.size <= limit) break;
  }
}

export function addBounded<T>(set: Set<T>, value: T, limit: number, pin?: T): void {
  set.delete(value);
  set.add(value);
  trim(set, limit, value, pin);
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number, pin?: K): void {
  map.delete(key);
  map.set(key, value);
  trim(map, limit, key, pin);
}
