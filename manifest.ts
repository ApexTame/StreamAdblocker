import packageJson from './package.json' with { type: 'json' };

export type BrowserTarget = 'chromium' | 'firefox';

const icons = {
  16: 'icons/16.png',
  24: 'icons/24.png',
  32: 'icons/32.png',
  48: 'icons/48.png',
  64: 'icons/64.png',
  96: 'icons/96.png',
  128: 'icons/128.png',
};

export function createManifest(target: BrowserTarget) {
  return {
    manifest_version: 3,
    name: 'Stream Adblocker',
    description:
      'Blocks pre-rolls, mid-rolls, VOD, banner, and overlay ads on Twitch, Kick, Peacock, and YouTube — no proxies.',
    version: packageJson.version,
    permissions: ['scripting', 'storage', 'declarativeNetRequest'],
    host_permissions: [
      'https://*.twitch.tv/*',
      'https://*.kick.com/*',
      'https://*.peacocktv.com/*',
      'https://*.youtube.com/*',
      'https://*.youtube-nocookie.com/*',
    ],
    declarative_net_request: {
      rule_resources: [
        { id: 'display', enabled: true, path: 'rules.json' },
        { id: 'youtube_display', enabled: true, path: 'youtube-rules.json' },
      ],
    },
    icons,
    action: { default_title: 'Stream Adblocker', default_popup: 'index.html', default_icon: icons },
    ...(target === 'firefox'
      ? {
          background: { scripts: ['background.js'] },
          browser_specific_settings: {
            gecko: {
              id: 'twitch-adblocker@local.invalid',
              strict_min_version: '142.0',
              data_collection_permissions: { required: ['none'] },
            },
          },
        }
      : { minimum_chrome_version: '120', background: { service_worker: 'background.js' } }),
  } as const;
}
