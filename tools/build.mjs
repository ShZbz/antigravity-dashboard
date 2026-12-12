import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAllJsTargets } from './build/compilers.mjs';
import { verifyManifestDependencyGraph } from './build/manifest-check.mjs';
import {
  buildNativeAccel,
  NATIVE_TARGET_MATRIX,
  resolveCargoTargetDir,
  resolveNativeTargetSpec,
} from './build/native.mjs';
import { ROOT } from './build/targets.mjs';

export { NATIVE_TARGET_MATRIX, resolveCargoTargetDir, resolveNativeTargetSpec };

export function parseBuildArgs(argv = process.argv.slice(2)) {
  let checkOnly = false;
  let skipNative = false;
  let nativeTag = false;
  let nativeOnly = false;
  let targetTriple = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') checkOnly = true;
    else if (arg === '--skip-native') skipNative = true;
    else if (arg === '--native-tag') nativeTag = true;
    else if (arg === '--native-only') nativeOnly = true;
    else if (arg === '--target') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --target');
      }
      targetTriple = next;
      i += 1;
    } else if (arg.startsWith('--target=')) {
      targetTriple = arg.slice('--target='.length);
      if (!targetTriple) {
        throw new Error('Missing value for --target');
      }
    } else {
      throw new Error(`Unknown build argument: ${arg}`);
    }
  }

  return { checkOnly, skipNative, nativeTag, nativeOnly, targetTriple };
}

async function run() {
  const { checkOnly, skipNative, nativeTag, nativeOnly, targetTriple } = parseBuildArgs();
  const strictNative = nativeOnly || nativeTag || Boolean(targetTriple);

  if (nativeOnly && checkOnly) {
    throw new Error('--native-only cannot be combined with --check');
  }

  if (nativeOnly) {
    if (!skipNative) {
      buildNativeAccel({ nativeTag, targetTriple, strict: strictNative });
    }
    return;
  }

  const compiled = await compileAllJsTargets();
  const manifest = await verifyManifestDependencyGraph(compiled);

  if (checkOnly) {
    const opensourceExcludedRelFiles = new Set(manifest.OPENSOURCE_EXCLUDED_REL_FILES ?? []);
    const stale = [];
    for (const { out, text } of compiled) {
      const targetPath = resolve(ROOT, out);
      let current = null;
      try {
        current = await readFile(targetPath, 'utf8');
      } catch {
        if (opensourceExcludedRelFiles.has(out)) {
          continue;
        }
        stale.push(`${out} (missing)`);
        continue;
      }
      if (current !== text) {
        stale.push(`${out} (out of sync)`);
      }
    }
    if (stale.length > 0) {
      console.error(`Build check failed:\n  - ${stale.join('\n  - ')}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Build check passed (${compiled.length} targets in sync).`);
    return;
  }

  for (const { out, text } of compiled) {
    const targetPath = resolve(ROOT, out);
    await mkdir(dirname(targetPath), { recursive: true });
    await writeFile(targetPath, text, 'utf8');
  }
  console.log(`Built ${compiled.length} targets: ${compiled.map((item) => item.out).join(', ')}`);
  if (!skipNative) {
    buildNativeAccel({ nativeTag, targetTriple, strict: strictNative });
  }
}

const isMain =
  typeof process !== 'undefined' &&
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  run().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
