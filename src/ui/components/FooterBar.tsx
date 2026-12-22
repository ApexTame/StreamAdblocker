import { api } from '../../shared/api.ts';
import { Button } from '../elements/Button.tsx';

const GITHUB_URL = 'https://github.com/ApexTame/StreamAdblocker';
const manifest = api.runtime.getManifest();

interface FooterBarProps {
  returning: boolean;
  onOpenChangelog: () => void;
}

export function FooterBar({ returning, onOpenChangelog }: FooterBarProps) {
  return (
    <footer className="ta-footer">
      <Button variant="text" autoFocus={returning} onClick={onOpenChangelog}>
        What’s new
      </Button>
      <a className="ta-btn" data-variant="text" href={GITHUB_URL} target="_blank" rel="noreferrer">
        GitHub
      </a>
      <span className="ta-version">v{manifest.version}</span>
    </footer>
  );
}
