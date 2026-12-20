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

export interface CompiledPruneRule {
  readonly paths: readonly (readonly string[])[];
  readonly anyRequiredPaths: readonly (readonly string[])[];
  readonly matchValue: ((value: unknown) => boolean) | undefined;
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

function childValues(node: unknown, segment: string): unknown[] | undefined {
  if (segment === '[]' || segment === '[-]') return Array.isArray(node) ? node : undefined;
  if (segment === '{}') return isRecord(node) ? Object.values(node) : undefined;
  if (segment === '*') {
    if (Array.isArray(node)) return node;
    if (isRecord(node)) return Object.values(node);
  }
  return undefined;
}

function hasPathSegments(
  node: unknown,
  segments: readonly string[],
  index: number,
  matchValue?: (value: unknown) => boolean,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH || node === null || node === undefined) return false;
  if (index >= segments.length) return matchValue ? matchValue(node) : true;

  const segment = segments[index];
  if (!segment) return false;

  const children = childValues(node, segment);
  if (children) {
    return children.some((child) =>
      hasPathSegments(child, segments, index + 1, matchValue, depth + 1),
    );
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

  const children = childValues(node, segment);
  if (children) {
    if (isLeaf) return 0;
    let removed = 0;
    for (const child of children) {
      removed += pruneSegments(child, segments, index + 1, matchValue, depth + 1);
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

export function compilePruneRules(rules: readonly PruneRule[]): readonly CompiledPruneRule[] {
  return rules.map((rule) => ({
    paths: rule.paths.map(splitPath).filter((segments) => segments.length > 0),
    anyRequiredPaths: (rule.anyRequiredPaths ?? [])
      .map(splitPath)
      .filter((segments) => segments.length > 0),
    matchValue: rule.matchValue,
  }));
}

export function hasObjectPath(root: unknown, path: string): boolean {
  const segments = splitPath(path);
  return segments.length > 0 && hasPathSegments(root, segments, 0);
}

export function pruneCompiledRules(
  root: unknown,
  rules: readonly CompiledPruneRule[],
): ObjectPruneResult {
  if (root === null || typeof root !== 'object') {
    return { changed: false, prunedCount: 0 };
  }

  let prunedCount = 0;
  for (const rule of rules) {
    if (
      rule.anyRequiredPaths.length > 0 &&
      !rule.anyRequiredPaths.some((req) => hasPathSegments(root, req, 0))
    ) {
      continue;
    }
    for (const segments of rule.paths) {
      prunedCount += pruneSegments(root, segments, 0, rule.matchValue);
    }
  }

  return { changed: prunedCount > 0, prunedCount };
}

export function pruneObjectPaths(root: unknown, rules: readonly PruneRule[]): ObjectPruneResult {
  return pruneCompiledRules(root, compilePruneRules(rules));
}
