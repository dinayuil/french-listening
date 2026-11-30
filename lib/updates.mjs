/**
 * GitHub release update checks shared by the desktop main process and the
 * Android host. This module is transport-agnostic: callers inject `fetch`
 * (production uses the platform's HTTPS-capable global fetch) so the whole
 * decision path can be tested without network access.
 *
 * Security contract:
 *   - The only network target is the public, unauthenticated GitHub API
 *     `GET /repos/<repo>/releases/latest` over HTTPS with no credentials,
 *     cookies or redirects. A redirect is an error, never followed.
 *   - Release metadata is untrusted. The tag must parse exactly as
 *     `vX.Y.Z-build.N` with a positive safe-integer build, and the release
 *     must carry exactly one uploaded, non-empty asset with the exact expected
 *     name for the running platform.
 *   - `browser_download_url` is ignored entirely. Download links are rebuilt
 *     from the fixed repository base, the validated tag and the exact asset
 *     name, so a tampered release JSON cannot point the client elsewhere.
 *
 * Version order is compared numerically, most significant first. When the
 * running build is unknown (a local, unnumbered build), the same release
 * version does not nag; a strictly newer version still does. A known local
 * build only updates when the remote build number is greater.
 */

export const GITHUB_REPOSITORY = 'dinayuil/french-listening';
export const LATEST_RELEASE_URL =
  'https://api.github.com/repos/dinayuil/french-listening/releases/latest';
export const RELEASE_PAGE_BASE = 'https://github.com/dinayuil/french-listening/releases/tag';
export const RELEASE_DOWNLOAD_BASE = 'https://github.com/dinayuil/french-listening/releases/download';
export const DEFAULT_TIMEOUT_MS = 8000;
export const ANDROID_ABIS = Object.freeze({
  arm64: 'arm64-v8a',
  arm: 'armeabi-v7a',
  x64: 'x86_64',
});

/** The release asset names are a public contract with the release workflow. */
export const PLATFORM_ASSETS = Object.freeze({
  windows: version => `Ecoute-${version}-Windows-x64-Portable.exe`,
  android: (version, abi) => `Ecoute-${version}-Android${abi ? `-${abi}` : ''}.apk`,
});

const VERSION_PATTERN = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const TAG_PATTERN = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-build\.([1-9]\d*)$/;
const POSITIVE_INTEGER = /^[1-9]\d*$/;

/** Normalize an app info snapshot to `{ version, build }`. */
export function normalizeAppInfo(input = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const version = typeof source.version === 'string' && VERSION_PATTERN.test(source.version)
    ? source.version
    : null;
  let build = source.build;
  if (typeof build === 'string' && POSITIVE_INTEGER.test(build.trim())) build = Number(build.trim());
  if (!Number.isSafeInteger(build) || build <= 0) build = null;
  return { version, build };
}

/**
 * Parse a release tag into `{ version, build }`, or null. The build must be a
 * positive safe integer with no leading zero; the version must be canonical
 * `X.Y.Z` with no leading zeros.
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string') return null;
  const match = TAG_PATTERN.exec(tag);
  if (!match) return null;
  const build = Number(match[2]);
  if (!Number.isSafeInteger(build) || build <= 0) return null;
  return { version: match[1], build };
}

function compareDecimal(left, right) {
  if (left.length !== right.length) return left.length < right.length ? -1 : 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** Compare two canonical `X.Y.Z` versions numerically. */
export function compareVersions(left, right) {
  if (typeof left !== 'string' || !VERSION_PATTERN.test(left)) {
    throw new TypeError('left must be a canonical X.Y.Z version.');
  }
  if (typeof right !== 'string' || !VERSION_PATTERN.test(right)) {
    throw new TypeError('right must be a canonical X.Y.Z version.');
  }
  const a = left.split('.');
  const b = right.split('.');
  for (let index = 0; index < 3; index += 1) {
    const order = compareDecimal(a[index], b[index]);
    if (order !== 0) return order;
  }
  return 0;
}

/** True when `latest` is strictly newer than `current` under the update rules. */
export function isUpdateAvailable(current, latest) {
  if (!latest || typeof latest !== 'object') return false;
  if (typeof latest.version !== 'string' || !VERSION_PATTERN.test(latest.version)) return false;
  if (!Number.isSafeInteger(latest.build) || latest.build <= 0) return false;
  const info = normalizeAppInfo(current ?? {});
  if (!info.version) return false;
  const order = compareVersions(latest.version, info.version);
  if (order !== 0) return order > 0;
  // Same version: an unnumbered local build does not nag, a numbered one only
  // updates for a strictly greater remote build.
  return info.build !== null && latest.build > info.build;
}

function releaseUrlFor(tag) {
  return `${RELEASE_PAGE_BASE}/${encodeURIComponent(tag)}`;
}

function downloadUrlFor(tag, assetName) {
  return `${RELEASE_DOWNLOAD_BASE}/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

/**
 * Interpret an untrusted release JSON body. Returns the platform-specific
 * latest release or null; never throws on malformed or hostile input.
 */
export function interpretRelease(payload, platform = 'windows', abi = null) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const assetNameFor = PLATFORM_ASSETS[platform];
  if (!assetNameFor) throw new TypeError(`Unknown update platform: ${platform}`);
  if (payload.draft === true || payload.prerelease === true) return null;
  const parsed = parseReleaseTag(payload.tag_name);
  if (!parsed) return null;

  if (!Array.isArray(payload.assets)) return null;
  const universalName = assetNameFor(parsed.version);
  const splitName = platform === 'android' && Object.values(ANDROID_ABIS).includes(abi)
    ? assetNameFor(parsed.version, abi)
    : null;
  const expectedName = splitName && payload.assets.some(asset => asset?.name === splitName)
    ? splitName
    : universalName;
  const matches = payload.assets.filter(asset => asset && typeof asset === 'object'
    && asset.name === expectedName);
  if (matches.length !== 1) return null;
  const [asset] = matches;
  if (asset.state !== 'uploaded') return null;
  if (!Number.isSafeInteger(asset.size) || asset.size <= 0) return null;

  return {
    version: parsed.version,
    build: parsed.build,
    tag: payload.tag_name,
    releaseUrl: releaseUrlFor(payload.tag_name),
    downloadUrl: downloadUrlFor(payload.tag_name, expectedName),
  };
}

async function fetchLatestRelease({ platform, abi, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(LATEST_RELEASE_URL, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'Ecoute-Update-Check',
      },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response || response.ok !== true) return null;
    let payload;
    try {
      payload = await response.json();
    } catch {
      return null;
    }
    return interpretRelease(payload, platform, abi);
  } catch {
    // Offline, timeout, abort, DNS/TLS failure, rate limit or unparseable
    // response: callers get "no release available", never an exception.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run one update check and return the renderer-facing contract:
 * `{ current: {version, build}, latest: object|null, updateAvailable }`.
 */
export async function checkForUpdates({
  current = null,
  platform = 'windows',
  abi = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!PLATFORM_ASSETS[platform]) throw new TypeError(`Unknown update platform: ${platform}`);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('timeoutMs must be a positive safe integer.');
  }
  const info = normalizeAppInfo(current ?? {});
  const latest = await fetchLatestRelease({ platform, abi, fetchImpl, timeoutMs });
  return {
    current: info,
    latest,
    updateAvailable: isUpdateAvailable(info, latest),
  };
}

/**
 * Bind the current app snapshot and platform once, then reuse the same check.
 * The returned object exposes only `getInfo()` and `check()`; the captured
 * `fetchImpl` is never exposed.
 */
export function createUpdateService({
  current = null,
  platform = 'windows',
  abi = null,
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!PLATFORM_ASSETS[platform]) throw new TypeError(`Unknown update platform: ${platform}`);
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');
  const info = normalizeAppInfo(current ?? {});
  return {
    getInfo: () => ({ ...info }),
    check: () => checkForUpdates({ current: info, platform, abi, fetchImpl, timeoutMs }),
  };
}
