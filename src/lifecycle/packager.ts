import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DIST_RELEASE_FILES,
  IDE_PACKAGE_NAME,
  IDE_PUBLISHER,
  IDE_VSIX_MODULES,
  IDE_VSIX_STATIC_FILES,
  PACKAGER_IGNORED_NAMES,
  PACKAGER_IGNORED_REL_FILES,
  PACKAGER_IGNORED_SUFFIXES,
  RELEASE_NATIVE_ADDONS,
  RELEASE_NATIVE_ALLOWED_FILES,
  RELEASE_NATIVE_CLI_BINS,
  RELEASE_VSIX_REQUIRED_FILES,
  RELEASE_ZIP_REQUIRED_FILES,
} from '../platform/manifest.ts';
import { createZipArchive, readZipArchive, type ZipInputEntry } from '../shared/zip.ts';
import { readJsonObjectSync } from './fs-helpers.ts';
import {
  createGitHubReleaseClient,
  type GitHubReleaseClient,
  publishRelease,
  type ReleaseAssetUpload,
} from './github-release.ts';

export { createGitHubReleaseClient, type GitHubReleaseClient, publishRelease, type ReleaseAssetUpload };

export interface PackageDesktopResult {
  version: string;
  archive: string;
  checksum: string;
  sha256: string;
  files: number;
}

export interface PackageVsixResult {
  version: string;
  vsix: string;
  checksum: string;
  sha256: string;
  entries: number;
}

export interface CheckedReleaseAssets {
  version: string;
  zip: string;
  zipChecksum: string;
  vsix: string;
  vsixChecksum: string;
  notes: string;
}

export interface PackageOptions {
  requireNative?: boolean;
}

const VSIX_CONTENT_TYPES_XML =
  '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="json" ContentType="application/json"/>' +
  '<Default Extension="mjs" ContentType="text/javascript"/>' +
  '<Default Extension="cjs" ContentType="text/javascript"/>' +
  '<Default Extension="node" ContentType="application/octet-stream"/>' +
  '<Default Extension="py" ContentType="text/plain"/>' +
  '<Default Extension="md" ContentType="text/markdown"/>' +
  '<Default Extension="vsixmanifest" ContentType="text/xml"/>' +
  '<Override PartName="/extension/LICENSE" ContentType="text/plain"/>' +
  '</Types>';

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildVsixManifest(meta: Record<string, unknown>): string {
  const publisher = xmlEscape(String(meta.publisher ?? ''));
  const name = xmlEscape(String(meta.name ?? ''));
  const version = xmlEscape(String(meta.version ?? '0.0.0'));
  const displayName = xmlEscape(String(meta.displayName ?? meta.name ?? ''));
  const description = xmlEscape(String(meta.description ?? ''));
  const engines = (meta.engines ?? {}) as { vscode?: unknown };
  const vscodeEngine = xmlEscape(String(engines.vscode ?? '*'));
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">',
    `<Metadata><Identity Language="en-US" Id="${name}" Version="${version}" Publisher="${publisher}"/>`,
    `<DisplayName>${displayName}</DisplayName><Description xml:space="preserve">${description}</Description>`,
    '<Tags>antigravity,dashboard</Tags><Categories>Other</Categories>',
    `<Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="${vscodeEngine}"/></Properties></Metadata>`,
    '<Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation><Dependencies/>',
    '<Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>',
    '<Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>',
    '<Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/></Assets></PackageManifest>',
  ].join('\n');
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function writeSha256Sidecar(
  archivePath: string,
  bytes: Uint8Array,
  ext: '.zip.sha256' | '.vsix.sha256',
): { checksum: string; sha256: string } {
  const digest = sha256Hex(bytes);
  const checksumPath = archivePath.replace(/\.(zip|vsix)$/i, '') + ext;
  writeFileSync(checksumPath, `${digest}  ${basename(archivePath)}\n`, 'utf8');
  return { checksum: checksumPath, sha256: digest };
}

function verifyChecksumFile(archivePath: string, checksumPath: string, label: string): void {
  if (!existsSync(checksumPath)) {
    throw new Error(`Missing ${label} checksum: ${checksumPath}`);
  }
  const actual = sha256Hex(readFileSync(archivePath));
  const parts = readFileSync(checksumPath, 'utf8').trim().split(/\s+/);
  if (parts.length !== 2 || parts[0] !== actual || parts[1] !== basename(archivePath)) {
    throw new Error(`${label} checksum mismatch`);
  }
}

function isNativeRequired(options?: PackageOptions): boolean {
  return options?.requireNative ?? process.env.AG_PULSE_REQUIRE_NATIVE === '1';
}

function isPosixExecutableReleasePath(relPosix: string): boolean {
  if (relPosix.endsWith('.sh')) return true;
  return RELEASE_NATIVE_ALLOWED_FILES.has(relPosix) && relPosix.startsWith('cli/bin/') && !relPosix.endsWith('.exe');
}

function shouldIgnorePackageEntry(name: string, relPosix?: string, isDirectory = false): boolean {
  if (relPosix === 'cli/bin') return !isDirectory;
  if (relPosix?.startsWith('cli/bin/')) return !RELEASE_NATIVE_ALLOWED_FILES.has(relPosix);
  if (relPosix && RELEASE_NATIVE_ALLOWED_FILES.has(relPosix)) return false;
  if (!isDirectory && relPosix && PACKAGER_IGNORED_REL_FILES.has(relPosix)) return true;
  if (PACKAGER_IGNORED_NAMES.has(name)) return true;
  const lower = name.toLowerCase();
  for (const suffix of PACKAGER_IGNORED_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

function collectPackageEntries(source: string, zipPrefix: string, entries: ZipInputEntry[]): void {
  const st = statSync(source);
  if (!st.isDirectory()) {
    const relFromRoot = zipPrefix.includes('/') ? zipPrefix.slice(zipPrefix.indexOf('/') + 1) : zipPrefix;
    entries.push({
      name: zipPrefix,
      data: readFileSync(source),
      mode: isPosixExecutableReleasePath(relFromRoot) ? 0o100755 : undefined,
    });
    return;
  }
  for (const entry of readdirSync(source, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const childPath = join(source, entry.name);
    const childPrefix = zipPrefix ? `${zipPrefix}/${entry.name}` : entry.name;
    const relFromRoot = childPrefix.includes('/') ? childPrefix.slice(childPrefix.indexOf('/') + 1) : childPrefix;
    if (shouldIgnorePackageEntry(entry.name, relFromRoot, entry.isDirectory())) continue;
    if (entry.isDirectory()) {
      collectPackageEntries(childPath, childPrefix, entries);
    } else if (entry.isFile()) {
      entries.push({
        name: childPrefix,
        data: readFileSync(childPath),
        mode: isPosixExecutableReleasePath(relFromRoot) ? 0o100755 : undefined,
      });
    }
  }
}

/**
 * Builds `dist/antigrative-dashboard-<version>.zip` and `.zip.sha256` from `DIST_RELEASE_FILES`.
 */
export function packageDesktopRelease(
  rootDir: string,
  outputFile?: string,
  options?: PackageOptions,
): PackageDesktopResult {
  const root = resolve(rootDir);
  const pluginMeta = readJsonObjectSync<{ version?: string }>(join(root, 'plugin.json'));
  const version = String(pluginMeta.version ?? '0.0.0');
  const archivePath = resolve(outputFile ?? join(root, 'dist', `antigrative-dashboard-${version}.zip`));
  mkdirSync(dirname(archivePath), { recursive: true });

  if (isNativeRequired(options)) {
    const missingNative = [...RELEASE_NATIVE_ALLOWED_FILES].filter((rel) => !existsSync(join(root, rel)));
    if (missingNative.length > 0) {
      throw new Error(`Missing required native release binaries: ${missingNative.join(', ')}`);
    }
  }

  const entries: ZipInputEntry[] = [];
  for (const item of DIST_RELEASE_FILES) {
    const src = join(root, item);
    if (!existsSync(src)) {
      throw new Error(`Required release file missing: ${item}`);
    }
    collectPackageEntries(src, `antigrative-dashboard/${item}`, entries);
  }

  const zipBytes = createZipArchive(entries);
  writeFileSync(archivePath, zipBytes);
  const { checksum, sha256 } = writeSha256Sidecar(archivePath, zipBytes, '.zip.sha256');
  return { version, archive: archivePath, checksum, sha256, files: entries.length };
}

/**
 * Builds `dist/<idePackageName>-<version>.vsix` and `.vsix.sha256` from `IDE_VSIX_MODULES` and `IDE_VSIX_STATIC_FILES`.
 */
export function packageIdeVsix(
  rootDir: string,
  outputFile?: string,
  options?: PackageOptions,
): PackageVsixResult {
  const root = resolve(rootDir);
  const meta = readJsonObjectSync<Record<string, unknown>>(join(root, 'ide', 'package.json'));
  const name = String(meta.name ?? IDE_PACKAGE_NAME);
  const version = String(meta.version ?? '0.0.0');
  const vsixPath = resolve(outputFile ?? join(root, 'dist', `${name}-${version}.vsix`));
  mkdirSync(dirname(vsixPath), { recursive: true });

  const entries: ZipInputEntry[] = [
    { name: 'extension.vsixmanifest', data: buildVsixManifest(meta) },
    { name: '[Content_Types].xml', data: VSIX_CONTENT_TYPES_XML },
    { name: 'extension/package.json', data: `${JSON.stringify(meta, null, 2)}\n` },
  ];

  for (const relPath of IDE_VSIX_STATIC_FILES) {
    const fullPath = join(root, relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing IDE package file: ${relPath}`);
    }
    const targetName = relPath === 'ide/README.md' ? 'extension/README.md' : `extension/${relPath}`;
    entries.push({ name: targetName, data: readFileSync(fullPath) });
  }

  for (const relModule of IDE_VSIX_MODULES) {
    const fullPath = join(root, relModule);
    if (!existsSync(fullPath)) {
      throw new Error(`Missing VSIX module required by manifest: ${relModule}`);
    }
    entries.push({ name: `extension/${relModule}`, data: readFileSync(fullPath) });
  }

  const requireNative = isNativeRequired(options);
  for (const relAddon of RELEASE_NATIVE_ADDONS) {
    const fullPath = join(root, relAddon);
    if (existsSync(fullPath)) {
      entries.push({ name: `extension/${relAddon}`, data: readFileSync(fullPath) });
    } else if (requireNative) {
      throw new Error(`Missing native VSIX addon required for release: ${relAddon}`);
    }
  }

  const zipBytes = createZipArchive(entries);
  writeFileSync(vsixPath, zipBytes);
  const { checksum, sha256 } = writeSha256Sidecar(vsixPath, zipBytes, '.vsix.sha256');
  return { version, vsix: vsixPath, checksum, sha256, entries: entries.length };
}

/**
 * Verifies tag/version alignment, SHA256 checksums, and required files inside ZIP and VSIX assets.
 */
export function verifyReleaseAssets(
  rootDir: string,
  tag: string,
  options?: PackageOptions,
): CheckedReleaseAssets {
  const root = resolve(rootDir);
  const pluginMeta = readJsonObjectSync<{ version?: string }>(join(root, 'plugin.json'));
  const ideMeta = readJsonObjectSync<{ name?: string; version?: string; publisher?: string }>(join(root, 'ide', 'package.json'));
  const version = String(pluginMeta.version ?? '');

  if (!version || version !== String(ideMeta.version ?? '')) {
    throw new Error('plugin.json and ide/package.json versions do not match.');
  }
  if (tag !== `v${version}`) {
    throw new Error(`Tag ${tag} does not match manifest version ${version}.`);
  }

  const zipPath = join(root, 'dist', `antigrative-dashboard-${version}.zip`);
  const zipChecksum = join(root, 'dist', `antigrative-dashboard-${version}.zip.sha256`);
  const vsixPath = join(root, 'dist', `${String(ideMeta.name ?? IDE_PACKAGE_NAME)}-${version}.vsix`);
  const vsixChecksum = join(root, 'dist', `${String(ideMeta.name ?? IDE_PACKAGE_NAME)}-${version}.vsix.sha256`);
  const notesPath = join(root, 'GITHUB_RELEASE.md');

  for (const requiredFile of [zipPath, vsixPath, notesPath]) {
    if (!existsSync(requiredFile)) {
      throw new Error(`Missing release file: ${requiredFile}`);
    }
  }
  verifyChecksumFile(zipPath, zipChecksum, 'Package');
  verifyChecksumFile(vsixPath, vsixChecksum, 'IDE package');

  const zipEntries = readZipArchive(readFileSync(zipPath));
  const prefix = 'antigrative-dashboard/';
  const zippedManifestRaw = zipEntries.get(`${prefix}plugin.json`)?.readText('utf8');
  if (!zippedManifestRaw || (JSON.parse(zippedManifestRaw) as { version?: string }).version !== version) {
    throw new Error('Packaged version differs');
  }
  const missingZip = RELEASE_ZIP_REQUIRED_FILES.filter((name) => !zipEntries.has(`${prefix}${name}`));
  if (missingZip.length > 0) {
    throw new Error(`Missing files in ${zipPath}: ${missingZip.join(', ')}`);
  }

  const vsixEntries = readZipArchive(readFileSync(vsixPath));
  const vsixManifestRaw = vsixEntries.get('extension/package.json')?.readText('utf8');
  if (!vsixManifestRaw) throw new Error('Missing extension/package.json in VSIX');
  const vsixPkg = JSON.parse(vsixManifestRaw) as { version?: string; name?: string; publisher?: string };
  if (
    vsixPkg.version !== version ||
    vsixPkg.name !== IDE_PACKAGE_NAME ||
    vsixPkg.publisher !== IDE_PUBLISHER
  ) {
    throw new Error('Packaged IDE identity/version differs');
  }
  const missingVsix = RELEASE_VSIX_REQUIRED_FILES.filter((name) => !vsixEntries.has(name));
  if (missingVsix.length > 0) {
    throw new Error(`Missing files in ${vsixPath}: ${missingVsix.join(', ')}`);
  }

  if (isNativeRequired(options)) {
    const missingZipNative = [...RELEASE_NATIVE_ADDONS, ...RELEASE_NATIVE_CLI_BINS].filter(
      (name) => !zipEntries.has(`${prefix}${name}`),
    );
    if (missingZipNative.length > 0) {
      throw new Error(`Missing native binaries in ${zipPath}: ${missingZipNative.join(', ')}`);
    }
    const missingVsixNative = RELEASE_NATIVE_ADDONS.filter((name) => !vsixEntries.has(`extension/${name}`));
    if (missingVsixNative.length > 0) {
      throw new Error(`Missing native addons in ${vsixPath}: ${missingVsixNative.join(', ')}`);
    }
  }

  return { version, zip: zipPath, zipChecksum, vsix: vsixPath, vsixChecksum, notes: notesPath };
}
