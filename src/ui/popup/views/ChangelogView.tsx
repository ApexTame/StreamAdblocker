import type { ReactNode } from 'react';
import changelogMarkdown from '../../../../Changelog.md?raw';
import { api } from '../../../shared/api.ts';
import { Button } from '../../elements/Button.tsx';
import { Icon } from '../../elements/Icon.tsx';
import { parseChangelog } from '../changelog.ts';

const ISSUES_URL = 'https://github.com/ApexTame/StreamAdblocker/issues';
const CHANGE_RE = /^(Added|Changed|Fixed|Improved|Removed):\s+/;
const manifest = api.runtime.getManifest();
const blocks = parseChangelog(changelogMarkdown);

function renderInline(value: string, keyPrefix: string): ReactNode[] {
  return value.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).map((part, index) => {
    const key = `${keyPrefix}-${index}`;
    if (part.startsWith('`') && part.endsWith('`')) {
      return <code key={key}>{part.slice(1, -1)}</code>;
    }
    if (part.startsWith('**') && part.endsWith('**')) {
      return <strong key={key}>{part.slice(2, -2)}</strong>;
    }
    return part;
  });
}

function ChangeItem({ text, keyPrefix }: { text: string; keyPrefix: string }) {
  const change = CHANGE_RE.exec(text);
  if (!change) return <li>{renderInline(text, keyPrefix)}</li>;
  return (
    <li>
      <strong>{change[1]}</strong> {renderInline(text.slice(change[0].length), keyPrefix)}
    </li>
  );
}

export function ChangelogView({ onBack }: { onBack: () => void }) {
  return (
    <main className="ta-changelog-page">
      <header className="ta-changelog-header">
        <Button variant="icon" aria-label="Back" autoFocus onClick={onBack}>
          <Icon name="back" size={15} />
        </Button>
        <h1>What’s new</h1>
      </header>

      <div className="ta-changelog-body" tabIndex={0} role="region" aria-label="Release notes">
        {blocks.length === 0 ? (
          <p>No changelog entries yet.</p>
        ) : (
          blocks.map((block, index) => {
            if (block.kind === 'heading') {
              return block.level === 1 ? (
                <h2 key={index}>{renderInline(block.text, `h1-${index}`)}</h2>
              ) : (
                <h3 key={index}>{renderInline(block.text, `h2-${index}`)}</h3>
              );
            }
            if (block.kind === 'paragraph') {
              return <p key={index}>{renderInline(block.text, `p-${index}`)}</p>;
            }
            return (
              <ul key={index}>
                {block.items.map((item, itemIndex) => (
                  <ChangeItem key={itemIndex} text={item} keyPrefix={`li-${index}-${itemIndex}`} />
                ))}
              </ul>
            );
          })
        )}
      </div>

      <footer className="ta-changelog-footer">
        <span>Stream Adblocker · v{manifest.version}</span>
        <a
          className="ta-btn"
          data-variant="text"
          href={ISSUES_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          Have Feedback? Report it.
        </a>
      </footer>
    </main>
  );
}
