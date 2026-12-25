import type { ReactNode } from 'react';
import changelogMarkdown from '../../../../Changelog.md?raw';
import { api } from '../../../shared/api.ts';
import { Button } from '../../elements/Button.tsx';
import { Icon } from '../../elements/Icon.tsx';
import { parseChangelog } from '../changelog.ts';

const ISSUES_URL = 'https://github.com/ApexTame/StreamAdblocker/issues';
const manifest = api.runtime.getManifest();
const blocks = parseChangelog(changelogMarkdown);

function renderInline(value: string): ReactNode[] {
  return value.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, index) => {
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={index}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    }
    return part;
  });
}

export function ChangelogView({ onBack }: { onBack: () => void }) {
  return (
    <main className="ta-changelog-page">
      <header className="ta-header">
        <Button variant="icon" aria-label="Back" autoFocus onClick={onBack}>
          <Icon name="back" size={15} />
        </Button>
        <h1>What’s new</h1>
      </header>

      <div className="ta-changelog-body" tabIndex={0} role="region" aria-label="Release notes">
        {blocks.map((block, index) => {
          if (block.kind === 'heading') {
            const Heading = block.level === 1 ? 'h2' : 'h3';
            return <Heading key={index}>{renderInline(block.text)}</Heading>;
          }
          if (block.kind === 'paragraph') return <p key={index}>{renderInline(block.text)}</p>;
          return (
            <ul key={index}>
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{renderInline(item)}</li>
              ))}
            </ul>
          );
        })}
      </div>

      <footer className="ta-changelog-footer">
        <a
          className="ta-btn"
          data-variant="text"
          href={ISSUES_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          Have Feedback? Report it.
        </a>
        <span className="ta-version">v{manifest.version}</span>
      </footer>
    </main>
  );
}
