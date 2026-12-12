import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { takeFlagValue } from './cli-args.ts';
import { packageIdeVsix } from './packager.ts';

export function runIdePackageCli(argv = process.argv.slice(2)): number {
  let output: string | undefined;
  let requireNative: boolean | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--output') {
      output = takeFlagValue(argv, i, '--output');
      i += 1;
    } else if (argv[i] === '--require-native') {
      requireNative = true;
    } else {
      throw new Error(`Unknown argument: ${argv[i]}`);
    }
  }
  const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const result = packageIdeVsix(rootDir, output, { requireNative });
  console.log(result.vsix);
  return 0;
}

if (typeof process !== 'undefined' && process.argv[1]?.replace(/\\/g, '/').endsWith('ide/package.mjs')) {
  process.exitCode = runIdePackageCli();
}
