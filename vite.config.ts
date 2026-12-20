import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import react from '@vitejs/plugin-react';
import { zipSync } from 'fflate';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as sass from 'sass';
import { build as viteBuild, defineConfig, type Plugin } from 'vite';
import { createManifest } from './manifest.ts';
import { BlockingBadge } from './src/ui/components/BlockingBadge.tsx';

const rootDir = dirname(fileURLToPath(import.meta.url));
const styleDir = resolve(rootDir, 'src/assets/style');
const distDir = resolve(rootDir, 'dist');
const releaseDir = resolve(rootDir, 'release');

const RELEASE_TARGETS = {
  chromium: 'stream-adblocker-chrome-mv3.zip',
  firefox: 'stream-adblocker-firefox-mv3.zip',
} as const;

const SOURCE_PATHS = [
  'src',
  'tests',
  'index.html',
  'manifest.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'eslint.config.js',
  'knip.jsonc',
  '.prettierrc.json',
  '.prettierignore',
  'Changelog.md',
  'LICENSE',
  'README.md',
] as const;

async function collectSourceEntries(): Promise<Record<string, Uint8Array>> {
  const entries: Record<string, Uint8Array> = {};
  const directories: string[] = [];

  for (const sourcePath of SOURCE_PATHS) {
    const fullPath = resolve(rootDir, sourcePath);
    const info = await stat(fullPath);
    if (info.isDirectory()) directories.push(fullPath);
    else if (info.isFile()) {
      entries[relative(rootDir, fullPath).split(sep).join('/')] = await readFile(fullPath);
    }
  }

  while (directories.length) {
    const directory = directories.pop();
    if (!directory) continue;

    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) directories.push(fullPath);
      else if (entry.isFile()) {
        entries[relative(rootDir, fullPath).split(sep).join('/')] = await readFile(fullPath);
      }
    }
  }

  return entries;
}

function compileScss(file: string): string {
  return sass.compile(resolve(styleDir, file), { style: 'compressed' }).css;
}

async function bundleIife(
  entry: string,
  fileName: string,
  define: Record<string, string> = {},
): Promise<string> {
  const result = await viteBuild({
    configFile: false,
    logLevel: 'silent',
    define: {
      'process.env.NODE_ENV': '"production"',
      ...define,
    },
    build: {
      write: false,
      target: ['chrome120', 'firefox142'],
      minify: true,
      lib: {
        entry: resolve(rootDir, entry),
        formats: ['iife'],
        name: 'StreamAdblocker',
        fileName: () => fileName,
      },
      rollupOptions: {
        output: {
          extend: true,
        },
      },
    },
  });

  const outputs = Array.isArray(result) ? result : [result];
  for (const output of outputs) {
    if (!('output' in output)) continue;
    const chunk = output.output.find((item) => item.type === 'chunk');
    if (chunk && chunk.type === 'chunk') {
      return chunk.code;
    }
  }

  throw new Error(`Failed to bundle ${entry}`);
}

function extensionBuildPlugin(): Plugin {
  return {
    name: 'stream-adblocker-extension',
    async closeBundle() {
      const overlayHtml = renderToStaticMarkup(
        createElement('div', { className: 'ta-ui' }, createElement(BlockingBadge)),
      );

      const overlayCss = compileScss('overlay.scss');
      const [workerSource, kickWorkerSource] = await Promise.all([
        bundleIife('src/platforms/Twitch/content/worker.ts', 'worker.js'),
        bundleIife('src/platforms/Kick/content/worker.ts', 'kick-worker.js'),
      ]);

      const [
        pageJs,
        kickPageJs,
        peacockPageJs,
        youtubePageJs,
        backgroundJs,
        bridgeJs,
        kickBridgeJs,
        peacockBridgeJs,
        youtubeBridgeJs,
        iconSvg,
        rulesJson,
        youtubeRulesJson,
        indexHtml,
        popupJs,
        popupCss,
      ] = await Promise.all([
        bundleIife('src/platforms/Twitch/content/page.ts', 'page.js', {
          WORKER_SOURCE: JSON.stringify(workerSource),
          OVERLAY_HTML: JSON.stringify(overlayHtml),
          OVERLAY_CSS: JSON.stringify(overlayCss),
        }),
        bundleIife('src/platforms/Kick/content/page.ts', 'kick-page.js', {
          KICK_WORKER_SOURCE: JSON.stringify(kickWorkerSource),
          OVERLAY_HTML: JSON.stringify(overlayHtml),
          OVERLAY_CSS: JSON.stringify(overlayCss),
        }),
        bundleIife('src/platforms/Peacock/content/page.ts', 'peacock-page.js', {
          OVERLAY_HTML: JSON.stringify(overlayHtml),
          OVERLAY_CSS: JSON.stringify(overlayCss),
        }),
        bundleIife('src/platforms/YouTube/content/page.ts', 'youtube-page.js', {
          OVERLAY_HTML: JSON.stringify(overlayHtml),
          OVERLAY_CSS: JSON.stringify(overlayCss),
        }),
        bundleIife('src/background/background.ts', 'background.js'),
        bundleIife('src/platforms/Twitch/content/bridge.ts', 'bridge.js'),
        bundleIife('src/platforms/Kick/content/bridge.ts', 'kick-bridge.js'),
        bundleIife('src/platforms/Peacock/content/bridge.ts', 'peacock-bridge.js'),
        bundleIife('src/platforms/YouTube/content/bridge.ts', 'youtube-bridge.js'),
        readFile(resolve(rootDir, 'src/assets/icons/mark.svg')),
        readFile(resolve(rootDir, 'src/platforms/Twitch/rules.json')),
        readFile(resolve(rootDir, 'src/platforms/YouTube/rules.json')),
        readFile(resolve(distDir, 'chromium/index.html')),
        readFile(resolve(distDir, 'chromium/popup.js')),
        readFile(resolve(distDir, 'chromium/popup.css')),
      ]);

      const files: Record<string, Uint8Array> = {
        'page.js': Buffer.from(pageJs),
        'kick-page.js': Buffer.from(kickPageJs),
        'peacock-page.js': Buffer.from(peacockPageJs),
        'youtube-page.js': Buffer.from(youtubePageJs),
        'background.js': Buffer.from(backgroundJs),
        'bridge.js': Buffer.from(bridgeJs),
        'kick-bridge.js': Buffer.from(kickBridgeJs),
        'peacock-bridge.js': Buffer.from(peacockBridgeJs),
        'youtube-bridge.js': Buffer.from(youtubeBridgeJs),
        'index.html': indexHtml,
        'popup.js': popupJs,
        'popup.css': popupCss,
        'stream.css': Buffer.from(compileScss('Twitch/stream.scss')),
        'display.css': Buffer.from(compileScss('Twitch/display.scss')),
        'indicator.css': Buffer.from(compileScss('Twitch/indicator.scss')),
        'youtube-display.css': Buffer.from(compileScss('YouTube/display.scss')),
        'rules.json': rulesJson,
        'youtube-rules.json': youtubeRulesJson,
      };

      await mkdir(releaseDir, { recursive: true });

      for (const browser of ['chromium', 'firefox'] as const) {
        const manifest = createManifest(browser);

        for (const [size, iconPath] of Object.entries(manifest.icons)) {
          files[iconPath] ??= new Resvg(iconSvg, {
            fitTo: { mode: 'width', value: Number(size) },
          })
            .render()
            .asPng();
        }

        const entries: Record<string, Uint8Array> = {
          ...files,
          'manifest.json': Buffer.from(JSON.stringify(manifest, null, 2) + '\n'),
        };

        for (const [name, buffer] of Object.entries(entries)) {
          const target = resolve(distDir, browser, name);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, buffer);
        }

        const zipName = RELEASE_TARGETS[browser];
        const archive = resolve(releaseDir, zipName);
        await writeFile(archive, zipSync(entries, { level: 9 }));
        console.log(`Built dist/${browser} and release/${zipName}`);
      }

      const sourceArchive = resolve(releaseDir, 'stream-adblocker-source.zip');
      await writeFile(sourceArchive, zipSync(await collectSourceEntries(), { level: 9 }));
      console.log('Built release/stream-adblocker-source.zip');
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [react(), extensionBuildPlugin()],
  build: {
    outDir: resolve(distDir, 'chromium'),
    emptyOutDir: true,
    target: ['chrome120', 'firefox142'],
    assetsDir: '',
    cssCodeSplit: false,
    rollupOptions: {
      input: resolve(rootDir, 'index.html'),
      output: {
        entryFileNames: 'popup.js',
        assetFileNames: (asset) => {
          const name = asset.names?.[0] ?? '';
          return name.endsWith('.css') ? 'popup.css' : 'assets/[name][extname]';
        },
      },
    },
  },
});
