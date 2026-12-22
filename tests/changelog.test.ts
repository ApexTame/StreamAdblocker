import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { parseChangelog } from '../src/ui/popup/changelog.ts';

describe('parseChangelog', () => {
  it('parses headings, bullet lists, and paragraphs', () => {
    const sample = [
      '# December 15, 2026',
      '',
      '- Added: Changelog page.',
      '- Fixed: Stale badge on subscribed channels.',
      '',
      '## Notes',
      '',
      'First line of note',
      'second line of note.',
    ].join('\n');

    assert.deepEqual(parseChangelog(sample), [
      { kind: 'heading', level: 1, text: 'December 15, 2026' },
      {
        kind: 'list',
        items: ['Added: Changelog page.', 'Fixed: Stale badge on subscribed channels.'],
      },
      { kind: 'heading', level: 2, text: 'Notes' },
      { kind: 'paragraph', text: 'First line of note second line of note.' },
    ]);
  });

  it('parses the repository Changelog.md starting from the latest date', () => {
    const markdown = readFileSync('Changelog.md', 'utf8');
    const blocks = parseChangelog(markdown);
    assert.ok(blocks.length >= 2);
    assert.deepEqual(blocks[0], { kind: 'heading', level: 1, text: 'December 21, 2026' });
  });
});
