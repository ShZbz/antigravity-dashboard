import { readFileSync } from 'node:fs';
import { UPDATE_REPO } from '../platform/manifest.ts';

export interface ReleaseAssetUpload {
  path: string;
  name: string;
  contentType: string;
}

export interface GitHubReleaseClient {
  find?(tag: string): Promise<Record<string, unknown> | null>;
  request(
    method: string,
    url: string,
    body?: Uint8Array | string | Record<string, unknown>,
    contentType?: string,
  ): Promise<Record<string, unknown> | Array<Record<string, unknown>> | null>;
}

export function createGitHubReleaseClient(token: string, repo = UPDATE_REPO): GitHubReleaseClient {
  const baseHeaders = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': `${repo}-publisher`,
  };
  return {
    async request(method, url, body, contentType = 'application/json') {
      const headers: Record<string, string> = { ...baseHeaders };
      let payload: BodyInit | undefined;
      if (body !== undefined) {
        if (typeof body === 'string') {
          payload = body;
          headers['Content-Type'] = contentType;
        } else if (body instanceof Uint8Array) {
          payload = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
          headers['Content-Type'] = contentType;
        } else {
          payload = JSON.stringify(body);
          headers['Content-Type'] = 'application/json';
        }
      }
      const res = await fetch(url, { method, headers, body: payload });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`GitHub ${method} ${url} failed (${res.status}): ${text}`);
      }
      if (!text.trim()) return null;
      return JSON.parse(text) as Record<string, unknown> | Array<Record<string, unknown>>;
    },
  };
}

async function findReleaseByTag(
  client: GitHubReleaseClient,
  api: string,
  tag: string,
): Promise<Record<string, unknown> | null> {
  if (typeof client.find === 'function') {
    return client.find(tag);
  }
  for (let page = 1; ; page += 1) {
    const releases = await client.request('GET', `${api}/releases?per_page=100&page=${page}`);
    if (!Array.isArray(releases)) return null;
    const found = releases.find((item) => item && item.tag_name === tag);
    if (found) return found;
    if (releases.length < 100) return null;
  }
}

/**
 * Stages a draft GitHub Release, replaces and verifies all assets while private, and then publishes atomically.
 * Refuses to overwrite an already-public release unless withdrawn to draft first.
 */
export async function publishRelease(
  client: GitHubReleaseClient,
  tag: string,
  commit: string,
  notes: string,
  assets: readonly ReleaseAssetUpload[],
  repo = UPDATE_REPO,
): Promise<{ releaseId: number; htmlUrl: string; tag: string }> {
  const api = `https://api.github.com/repos/${repo}`;
  const existing = await findReleaseByTag(client, api, tag);
  if (existing && !existing.draft) {
    throw new Error('Release is already public; withdraw it before replacing its package');
  }

  // All replacements happen while the release is private (draft: true).
  // Failed uploads leave a private draft, never a publicly visible broken release.
  const draftPayload: Record<string, unknown> = {
    tag_name: tag,
    target_commitish: commit,
    name: `Antigrative Dashboard ${tag}`,
    body: notes,
    draft: true,
    prerelease: false,
  };

  const release = (
    existing && typeof existing.id === 'number'
      ? await client.request('PATCH', `${api}/releases/${existing.id}`, draftPayload)
      : await client.request('POST', `${api}/releases`, draftPayload)
  ) as Record<string, unknown>;

  const existingAssets = Array.isArray(release.assets) ? (release.assets as Array<Record<string, unknown>>) : [];
  for (const oldAsset of existingAssets) {
    if (oldAsset && typeof oldAsset.id === 'number') {
      await client.request('DELETE', `${api}/releases/assets/${oldAsset.id}`);
    }
  }

  const uploadBase = String(release.upload_url ?? '').split('{')[0];
  for (const upload of assets) {
    const uploadUrl = `${uploadBase}?name=${encodeURIComponent(upload.name)}`;
    await client.request('POST', uploadUrl, readFileSync(upload.path), upload.contentType);
  }

  const uploaded = (await client.request('GET', `${api}/releases/${release.id}`)) as Record<string, unknown> | null;
  const uploadedAssets =
    uploaded && Array.isArray(uploaded.assets) ? (uploaded.assets as Array<Record<string, unknown>>) : [];
  const expectedNames = new Set(assets.map((item) => item.name));
  const actualNames = new Set(uploadedAssets.map((item) => String(item.name ?? '')));
  if (
    !uploaded ||
    expectedNames.size !== actualNames.size ||
    [...expectedNames].some((name) => !actualNames.has(name))
  ) {
    throw new Error('Uploaded release assets do not match verified local artifacts');
  }

  const published = (await client.request('PATCH', `${api}/releases/${release.id}`, {
    draft: false,
    make_latest: 'true',
  })) as Record<string, unknown>;

  return {
    releaseId: Number(published?.id ?? release.id ?? 0),
    htmlUrl: String(published?.html_url ?? release.html_url ?? ''),
    tag,
  };
}
