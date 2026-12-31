export function advanceSequences(
  lines: string[],
  media: number,
  discontinuities: number,
  trim = false,
): boolean {
  function advance(prefix: string, delta: number) {
    if (!delta) return true;
    const index = lines.findIndex((line) => (trim ? line.trimStart() : line).startsWith(prefix));
    const previous = index < 0 ? 0 : Number(lines[index]!.trimStart().slice(prefix.length));
    const next = previous + delta;
    if (!Number.isSafeInteger(previous) || previous < 0 || !Number.isSafeInteger(next))
      return false;
    if (index < 0) lines.splice(1, 0, prefix + next);
    else lines[index] = prefix + next;
    return true;
  }

  return (
    advance('#EXT-X-MEDIA-SEQUENCE:', media) &&
    advance('#EXT-X-DISCONTINUITY-SEQUENCE:', discontinuities)
  );
}
