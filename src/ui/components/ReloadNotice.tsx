import { Button } from '../elements/Button.tsx';

interface ReloadNoticeProps {
  platformName?: string | undefined;
  error: string;
  canReload: boolean;
  busy: boolean;
  onReload: () => void;
}

export function ReloadNotice({
  platformName,
  error,
  canReload,
  busy,
  onReload,
}: ReloadNoticeProps) {
  if (!error && !platformName) return null;

  return (
    <div className="ta-notices">
      {error && (
        <p className="ta-error" role="alert">
          {error}
        </p>
      )}

      {platformName && (
        <div className="ta-notice" role="status">
          <span>Reload {platformName} to apply</span>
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
