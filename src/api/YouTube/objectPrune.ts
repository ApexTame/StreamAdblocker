// Declarative path-based object pruner inspired by uBlock Origin Lite's object-prune scriptlet.
// Path grammar supports dot-separated keys plus:
//   - "[]"  traverse every element of an array
//   - "[-]" remove array elements where the remaining sub-path matches (and passes matchValue)
//   - "{}"  traverse every own enumerable property of a plain object
//   - "*"   traverse array elements or object property values

export interface PruneRule {
  readonly paths: readonly string[];
  /** At least one of these paths must exist on the target root for this rule to run. */
  readonly anyRequiredPaths?: readonly string[];
  /** Optional predicate tested against matched leaf values before pruning. */
  readonly matchValue?: (value: unknown) => boolean;
}

export interface ObjectPruneResult {
  changed: boolean;
  prunedCount: number;
}

const MAX_DEPTH = 24;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function splitPath(path: string): string[] {
  return path.split('.').filter((segment) => segment.length > 0);
}

function countRemovedValue(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return value !== undefined && value !== null && value !== false ? 1 : 0;
}

function hasPathSegments(
  node: unknown,
  segments: readonly string[],
  index: number,
  matchValue?: (value: unknown) => boolean,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH || node === null || node === undefined) return false;
  if (index >= segments.length) {
    return matchValue ? matchValue(node) : true;
  }

  const segment = segments[index];
  if (!segment) return false;

  if (segment === '[]' || segment === '[-]') {
    if (!Array.isArray(node)) return false;
    return node.some((item) => hasPathSegments(item, segments, index + 1, matchValue, depth + 1));
  }

  if (segment === '{}') {
    if (!isRecord(node)) return false;
    return Object.values(node).some((val) =>
      hasPathSegments(val, segments, index + 1, matchValue, depth + 1),
    );
  }

  if (segment === '*') {
    if (Array.isArray(node)) {
      return node.some((item) => hasPathSegments(item, segments, index + 1, matchValue, depth + 1));
    }
    if (isRecord(node)) {
      return Object.values(node).some((val) =>
        hasPathSegments(val, segments, index + 1, matchValue, depth + 1),
      );
    }
    return false;
  }

  if (!isRecord(node) || !(segment in node)) return false;
  const next = node[segment];
  if (index === segments.length - 1) {
    return matchValue ? matchValue(next) : next !== undefined;
  }
  return hasPathSegments(next, segments, index + 1, matchValue, depth + 1);
}

function pruneSegments(
  node: unknown,
  segments: readonly string[],
  index: number,
  matchValue?: (value: unknown) => boolean,
  depth = 0,
): number {
  if (depth > MAX_DEPTH || node === null || typeof node !== 'object') return 0;
  const segment = segments[index];
  if (!segment) return 0;
  const isLeaf = index === segments.length - 1;

  if (segment === '[-]') {
    if (!Array.isArray(node)) return 0;
    let removed = 0;
    let write = 0;
    for (let read = 0; read < node.length; read++) {
      const item = node[read];
      const matched = isLeaf
        ? matchValue
          ? matchValue(item)
          : item !== undefined
        : hasPathSegments(item, segments, index + 1, matchValue, depth + 1);
      if (matched) {
        removed += 1;
        continue;
      }
      node[write++] = item;
    }
    if (write !== node.length) node.length = write;
    return removed;
  }

  if (segment === '[]') {
    if (!Array.isArray(node) || isLeaf) return 0;
    let removed = 0;
    for (const item of node) {
      removed += pruneSegments(item, segments, index + 1, matchValue, depth + 1);
    }
    return removed;
  }

  if (segment === '{}') {
    if (!isRecord(node) || isLeaf) return 0;
    let removed = 0;
    for (const value of Object.values(node)) {
      removed += pruneSegments(value, segments, index + 1, matchValue, depth + 1);
    }
    return removed;
  }

  if (segment === '*') {
    if (isLeaf) return 0;
    let removed = 0;
    if (Array.isArray(node)) {
      for (const item of node) {
        removed += pruneSegments(item, segments, index + 1, matchValue, depth + 1);
      }
    } else if (isRecord(node)) {
      for (const value of Object.values(node)) {
        removed += pruneSegments(value, segments, index + 1, matchValue, depth + 1);
      }
    }
    return removed;
  }

  if (!isRecord(node) || !(segment in node)) return 0;

  if (isLeaf) {
    const value = node[segment];
    if (value === undefined) return 0;
    if (matchValue && !matchValue(value)) return 0;
    const count = countRemovedValue(value);
    delete node[segment];
    return count;
  }

  return pruneSegments(node[segment], segments, index + 1, matchValue, depth + 1);
}

export function hasObjectPath(root: unknown, path: string): boolean {
  const segments = splitPath(path);
  return segments.length > 0 && hasPathSegments(root, segments, 0);
}

export function pruneObjectPaths(root: unknown, rules: readonly PruneRule[]): ObjectPruneResult {
  if (root === null || typeof root !== 'object') {
    return { changed: false, prunedCount: 0 };
  }

  let prunedCount = 0;
  for (const rule of rules) {
    if (
      rule.anyRequiredPaths &&
      rule.anyRequiredPaths.length > 0 &&
      !rule.anyRequiredPaths.some((req) => hasObjectPath(root, req))
    ) {
      continue;
    }

    for (const path of rule.paths) {
      const segments = splitPath(path);
      if (segments.length === 0) continue;
      prunedCount += pruneSegments(root, segments, 0, rule.matchValue);
    }
  }

  return { changed: prunedCount > 0, prunedCount };
}
