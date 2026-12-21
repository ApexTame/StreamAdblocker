import { useState, type ReactNode } from 'react';
import type { PlatformInfo } from '../../shared/platforms.ts';
import type { Settings } from '../../shared/settings.ts';
import { Button } from '../elements/Button.tsx';
import { Card } from '../elements/Card.tsx';
import { Icon } from '../elements/Icon.tsx';
import { Switch } from '../elements/Switch.tsx';
import type { ActiveTab } from '../popup/usePopupState.ts';
import { ChannelCard } from './ChannelCard.tsx';
import { FooterBar } from './FooterBar.tsx';
import { OverlayPreview } from './OverlayPreview.tsx';
import { PlatformHeader } from './PlatformHeader.tsx';
import { ReloadNotice } from './ReloadNotice.tsx';
import { SettingRow } from './SettingRow.tsx';

interface IndicatorControl {
  id: string;
  checked: boolean;
  disabled: boolean;
  description: string;
  previewId: string;
  livePreview?: boolean;
  onToggle: (checked: boolean) => void;
}

interface PlatformViewLayoutProps {
  platform: PlatformInfo;
  settings: Settings;
  tab?: ActiveTab | undefined;
  totalBlocked: number;
  active: boolean;
  busy: boolean;
  error: string;
  changed: boolean;
  cardLabel: string;
  idleLabel?: string;
  whitelisted?: boolean;
  onToggleWhitelist?: (() => void) | undefined;
  indicator?: IndicatorControl;
  onReload: () => void;
  onBack: () => void;
  children: ReactNode;
}

export function PlatformViewLayout({
  platform,
  settings,
  tab,
  totalBlocked,
  active,
  busy,
  error,
  changed,
  cardLabel,
  idleLabel,
  whitelisted = false,
  onToggleWhitelist,
  indicator,
  onReload,
  onBack,
  children,
}: PlatformViewLayoutProps) {
  const [preview, setPreview] = useState(false);
  const { channel, status } = tab ?? {};
  const showingPreview = Boolean(indicator && preview);

  return (
    <main className="ta-popup" data-platform={platform.id}>
      <PlatformHeader platform={platform} paused={!active} status={status} onBack={onBack} />

      {showingPreview ? (
        <OverlayPreview live={indicator?.livePreview ?? true} />
      ) : (
        <ChannelCard
          platformName={platform.name}
          {...(idleLabel ? { idleLabel } : {})}
          hasTab={Boolean(tab)}
          channel={channel}
          status={status}
          totalBlocked={totalBlocked}
          whitelisted={whitelisted}
          busy={busy}
          onToggleWhitelist={onToggleWhitelist}
        />
      )}

      <Card label={cardLabel} heading="Protection">
        {children}
        {indicator && (
          <>
            <SettingRow
              icon={<Icon name="shield" />}
              title="Adblocker notification"
              description={indicator.description}
            >
              <Switch
                id={indicator.id}
                checked={indicator.checked}
                disabled={busy || indicator.disabled}
                onChange={indicator.onToggle}
              />
            </SettingRow>
            <Button
              id={indicator.previewId}
              variant="row-accent"
              aria-pressed={preview}
              onClick={() => setPreview(!preview)}
            >
              <Icon name={preview ? 'previewOff' : 'preview'} size={15} />
              {preview ? 'Close preview' : 'Preview notification'}
            </Button>
          </>
        )}
      </Card>

      <ReloadNotice
        platformName={platform.name}
        error={error}
        showReload={changed}
        canReload={Boolean(tab)}
        busy={busy}
        onReload={onReload}
      />

      <FooterBar settings={settings} status={status} />
    </main>
  );
}
