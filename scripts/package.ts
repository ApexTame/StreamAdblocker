import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { zipSync } from 'fflate';
import { browserTargets, getOutDir, r } from '../vite.utils.ts';

const sourcePaths = [
  'src',
  'scripts',
  'tests',
  'index.html',
  'manifest.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'vite.config.ts',
  'vite.utils.ts',
  'eslint.config.js',
  'knip.jsonc',
  '.prettierrc.json',
  '.prettierignore',
  'Changelog.md',
  'LICENSE',
  'README.md',
];

async function createZip(baseDirectory: string, paths: string[], name: string): Promise<void> {
  const files: Record<string, Uint8Array> = {};
  const pending = paths.map((path) => join(baseDirectory, path));

  for (const path of pending) {
    if ((await stat(path)).isDirectory()) {
      // Chrome writes _metadata into a loaded unpacked extension. It must not reach the stores.
      const entries = (await readdir(path)).filter((entry) => entry !== '_metadata');
      pending.push(...entries.map((entry) => join(path, entry)));
    } else {
      files[relative(baseDirectory, path).split(sep).join('/')] = await readFile(path);
    }
  }

  await writeFile(r('release', name), zipSync(files, { level: 9 }));
  console.log(`Created release/${name}`);
}

await mkdir(r('release'), { recursive: true });

for (const target of browserTargets) {
  const directory = getOutDir(target);
  await createZip(directory, ['.'], `stream-adblocker-${basename(directory)}.zip`);
}

await createZip(r(), sourcePaths, 'stream-adblocker-source.zip');
