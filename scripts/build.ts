import { build } from 'vite';
import { browserTargets, r } from '../vite.utils.ts';

for (const mode of browserTargets) {
  await build({ configFile: r('vite.config.ts'), mode });
}
