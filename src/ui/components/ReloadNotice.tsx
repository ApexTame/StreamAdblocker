import { Button } from '../elements/Button.tsx';

interface ReloadNoticeProps {
  target?: string | undefined;
  error: string;
  canReload: boolean;
  busy: boolean;
  onReload: () => void;
}

export function ReloadNotice({ target, error, canReload, busy, onReload }: ReloadNoticeProps) {
  return (
    <div className="ta-notices">
      {error && (
        <p className="ta-error" role="alert">
          {error}
        </p>
      )}

      {target && (
        <div className="ta-notice" role="status">
          <span>Reload {target} to apply</span>
          {canReload && (
            <Button variant="primary" onClick={onReload} disabled={busy}>
              Reload
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
