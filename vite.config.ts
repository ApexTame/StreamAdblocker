import { readFile } from 'node:fs/promises';
import { Resvg } from '@resvg/resvg-js';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as sass from 'sass';
import { build, defineConfig, type Plugin } from 'vite';
import { createManifest } from './manifest.ts';
import { CardNotification } from './src/ui/components/CardNotification.tsx';
import { PlayerNotification } from './src/ui/components/PlayerNotification.tsx';
import { getOutDir, r, type BrowserTarget } from './vite.utils.ts';

const browserVersions = ['chrome120', 'firefox142'];

function compileScss(file: string): string {
  return sass.compile(r('src/assets/style', file), { style: 'compressed' }).css;
}

// Content scripts and workers cannot load modules, so each one is a single standalone file.
async function bundleIife(entry: string, define: Record<string, string> = {}): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    define: {
      'process.env.NODE_ENV': '"production"',
      ...define,
    },
    build: {
      write: false,
      target: browserVersions,
      minify: true,
      lib: {
        entry: r(entry),
        formats: ['iife'],
        name: 'StreamAdblocker',
        fileName: 'script',
      },
      rollupOptions: {
        output: {
          extend: true,
        },
      },
    },
  });

  for (const output of Array.isArray(result) ? result : [result]) {
    if (!('output' in output)) continue;
    const chunk = output.output.find((item) => item.type === 'chunk');
    if (chunk) return chunk.code;
  }

  throw new Error(`Failed to bundle ${entry}`);
}

async function bundleScripts(): Promise<Record<string, string>> {
  const [twitchWorker, kickWorker] = await Promise.all([
    bundleIife('src/platforms/Twitch/content/worker.ts'),
    bundleIife('src/platforms/Kick/content/worker.ts'),
  ]);
  const player = {
    PLAYER_HTML: JSON.stringify(renderToStaticMarkup(createElement(PlayerNotification))),
    PLAYER_CSS: JSON.stringify(compileScss('player-notification.scss')),
  };
  const mark = await readFile(r('src/assets/icons/mark.svg'), 'utf8');
  const card = {
    CARD_HTML: JSON.stringify(renderToStaticMarkup(createElement(CardNotification, { mark }))),
    CARD_CSS: JSON.stringify(compileScss('card-notification.scss')),
  };

  const scripts = {
    'background.js': bundleIife('src/background/background.ts'),
    'content/twitch-bridge.js': bundleIife('src/platforms/Twitch/content/bridge.ts'),
    'content/twitch-page.js': bundleIife('src/platforms/Twitch/content/page.ts', {
      WORKER_SOURCE: JSON.stringify(twitchWorker),
      ...player,
    }),
    'content/kick-bridge.js': bundleIife('src/platforms/Kick/content/bridge.ts'),
    'content/kick-page.js': bundleIife('src/platforms/Kick/content/page.ts', {
      KICK_WORKER_SOURCE: JSON.stringify(kickWorker),
      ...player,
    }),
    'content/peacock-bridge.js': bundleIife('src/platforms/Peacock/content/bridge.ts', card),
    'content/peacock-page.js': bundleIife('src/platforms/Peacock/content/page.ts'),
    'content/youtube-bridge.js': bundleIife('src/platforms/YouTube/content/bridge.ts', card),
    'content/youtube-page.js': bundleIife('src/platforms/YouTube/content/page.ts'),
  };

  return Object.fromEntries(
    await Promise.all(
      Object.entries(scripts).map(async ([fileName, code]) => [fileName, await code] as const),
    ),
  );
}

function extensionFilesPlugin(target: BrowserTarget): Plugin {
  return {
    name: 'stream-adblocker-extension-files',
    async generateBundle() {
      const manifest = createManifest(target);
      const iconSvg = await readFile(r('src/assets/icons/mark.svg'));
      const files: Record<string, string | Uint8Array> = {
        ...(await bundleScripts()),
        'manifest.json': JSON.stringify(manifest, null, 2) + '\n',
        'assets/twitch.css': compileScss('Twitch/display.scss'),
        'assets/youtube.css': compileScss('YouTube/display.scss'),
        'assets/OFL.txt': await readFile(r('src/assets/fonts/OFL.txt')),
        'rules/twitch.json': await readFile(r('src/platforms/Twitch/rules.json')),
        'rules/youtube.json': await readFile(r('src/platforms/YouTube/rules.json')),
        'rules/youtube-video.json': await readFile(r('src/platforms/YouTube/videoRules.json')),
      };

      for (const [size, fileName] of Object.entries(manifest.icons)) {
        const icon = new Resvg(iconSvg, { fitTo: { mode: 'width', value: Number(size) } });
        files[fileName] = icon.render().asPng();
      }

      for (const [fileName, source] of Object.entries(files)) {
        this.emitFile({ type: 'asset', fileName, source });
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  const target = mode === 'firefox' ? 'firefox' : 'chromium';

  return {
    base: './',
    plugins: [react(), extensionFilesPlugin(target)],
    build: {
      outDir: getOutDir(target),
      emptyOutDir: true,
      target: browserVersions,
      cssCodeSplit: false,
      rollupOptions: {
        checks: { pluginTimings: false },
        input: r('index.html'),
        output: {
          entryFileNames: 'popup.js',
          assetFileNames: (asset) =>
            asset.names[0]?.endsWith('.css') ? 'assets/popup.css' : 'assets/[name][extname]',
        },
      },
    },
  };
});
