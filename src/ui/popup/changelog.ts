type ChangelogBlock =
  | { kind: 'heading'; level: 1 | 2; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'paragraph'; text: string };

const HEADING_RE = /^(#{1,3})\s+(.+)$/;
const BULLET_RE = /^[-*]\s+(.+)$/;

export function parseChangelog(markdown: string): ChangelogBlock[] {
  const blocks: ChangelogBlock[] = [];
  let open: ChangelogBlock | undefined;
  for (const raw of markdown.replaceAll('\r', '').split('\n')) {
    const line = raw.trim();
    const heading = HEADING_RE.exec(line);
    const bullet = BULLET_RE.exec(line);
    if (!line || heading) {
      open = undefined;
      if (heading)
        blocks.push({
          kind: 'heading',
          level: heading[1]?.length === 1 ? 1 : 2,
          text: heading[2]!.trim(),
        });
    } else if (bullet) {
      if (open?.kind !== 'list') {
        open = { kind: 'list', items: [] };
        blocks.push(open);
      }
      open.items.push(bullet[1]!.trim());
    } else if (open?.kind === 'paragraph') {
      open.text += ' ' + line;
    } else {
      open = { kind: 'paragraph', text: line };
      blocks.push(open);
    }
  }
  return blocks;
}
