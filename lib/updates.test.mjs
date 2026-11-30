import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ANDROID_ABIS,
  DEFAULT_TIMEOUT_MS,
  GITHUB_REPOSITORY,
  LATEST_RELEASE_URL,
  PLATFORM_ASSETS,
  RELEASE_DOWNLOAD_BASE,
  RELEASE_PAGE_BASE,
  checkForUpdates,
  compareVersions,
  createUpdateService,
  interpretRelease,
  isUpdateAvailable,
  normalizeAppInfo,
  parseReleaseTag,
} from './updates.mjs';

const TAG = 'v0.2.0-build.3';
const WINDOWS_ASSET = 'Ecoute-0.2.0-Windows-x64-Portable.exe';
const ANDROID_ASSET = 'Ecoute-0.2.0-Android.apk';

function releasePayload(overrides = {}) {
  return {
    tag_name: TAG,
    draft: false,
    prerelease: false,
    assets: [
      {
        name: WINDOWS_ASSET,
        state: 'uploaded',
        size: 2048,
        browser_download_url: 'https://evil.example/portable.exe',
      },
      {
        name: ANDROID_ASSET,
        state: 'uploaded',
        size: 1024,
        browser_download_url: 'https://evil.example/ecoute.apk',
      },
    ],
    ...overrides,
  };
}

function stubFetch(payload, calls = []) {
  return async (url, options) => {
    calls.push({ url, options });
    return {
      ok: true,
      status: 200,
      json: async () => payload,
    };
  };
}

test('fixed public endpoints have no credentials or user input', () => {
  assert.equal(GITHUB_REPOSITORY, 'dinayuil/french-listening');
  assert.equal(LATEST_RELEASE_URL,
    'https://api.github.com/repos/dinayuil/french-listening/releases/latest');
  assert.match(LATEST_RELEASE_URL, /^https:\/\/api\.github\.com\//);
  assert.equal(RELEASE_PAGE_BASE,
    'https://github.com/dinayuil/french-listening/releases/tag');
  assert.equal(RELEASE_DOWNLOAD_BASE,
    'https://github.com/dinayuil/french-listening/releases/download');
  assert.equal(DEFAULT_TIMEOUT_MS, 8000);
  assert.equal(PLATFORM_ASSETS.windows('1.2.3'), 'Ecoute-1.2.3-Windows-x64-Portable.exe');
  assert.equal(PLATFORM_ASSETS.android('1.2.3'), 'Ecoute-1.2.3-Android.apk');
});

test('release tags parse exactly as vX.Y.Z-build.N', () => {
  assert.deepEqual(parseReleaseTag('v0.2.0-build.3'), { version: '0.2.0', build: 3 });
  assert.deepEqual(parseReleaseTag('v12.34.56-build.789'), { version: '12.34.56', build: 789 });
  for (const tag of [
    '0.2.0-build.3',
    'v0.2.0',
    'v0.2.0-build',
    'v0.2.0-build.0',
    'v0.2.0-build.01',
    'v0.2-build.3',
    'v0.2.0.0-build.3',
    'v0.2.0-build.3-extra',
    'v0.2.0-build.3 ',
    'v01.2.0-build.3',
    'v0.2.0-BUILD.3',
    'v0.2.0-build.3\n',
    '',
    null,
    42,
  ]) {
    assert.equal(parseReleaseTag(tag), null, `must reject ${JSON.stringify(tag)}`);
  }
  assert.equal(parseReleaseTag('v0.2.0-build.9007199254740992'), null, 'unsafe build is rejected');
  assert.equal(parseReleaseTag('v0.2.0-build.9007199254740991').build, Number.MAX_SAFE_INTEGER);
});

test('versions compare numerically segment by segment', () => {
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.equal(compareVersions('0.2.0', '0.1.9'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.9'), 1, 'numeric, not lexicographic');
  assert.equal(compareVersions('1.0.0', '0.99.99'), 1);
  assert.equal(compareVersions('0.9.0', '0.10.0'), -1);
  assert.throws(() => compareVersions('v0.2.0', '0.2.0'), /canonical/);
  assert.throws(() => compareVersions('0.2.0', '0.2'), /canonical/);
});

test('app info normalization accepts a numeric string build and rejects junk', () => {
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0', build: 3 }), { version: '0.2.0', build: 3 });
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0', build: '42' }), { version: '0.2.0', build: 42 });
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0', build: null }), { version: '0.2.0', build: null });
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0' }), { version: '0.2.0', build: null });
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0', build: 0 }), { version: '0.2.0', build: null });
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0', build: -1 }), { version: '0.2.0', build: null });
  assert.deepEqual(normalizeAppInfo({ version: '0.2.0', build: 1.5 }), { version: '0.2.0', build: null });
  assert.deepEqual(normalizeAppInfo({ version: 'v0.2.0', build: 3 }), { version: null, build: 3 });
  assert.deepEqual(normalizeAppInfo(), { version: null, build: null });
});

test('release interpretation builds exact GitHub URLs and ignores browser_download_url', () => {
  const latest = interpretRelease(releasePayload(), 'windows');
  assert.deepEqual(latest, {
    version: '0.2.0',
    build: 3,
    tag: TAG,
    releaseUrl: `${RELEASE_PAGE_BASE}/${TAG}`,
    downloadUrl: `${RELEASE_DOWNLOAD_BASE}/${TAG}/${WINDOWS_ASSET}`,
  });
  assert.ok(!latest.downloadUrl.includes('evil.example'));
  assert.ok(latest.releaseUrl.startsWith('https://github.com/dinayuil/french-listening/'));

  const android = interpretRelease(releasePayload(), 'android');
  assert.equal(android.downloadUrl,
    `${RELEASE_DOWNLOAD_BASE}/${TAG}/${ANDROID_ASSET}`);
  assert.equal(android.version, '0.2.0');
});

test('Android updates use the running ABI and can still read older universal releases', async () => {
  const asset = name => ({ name, state: 'uploaded', size: 1024 });
  const names = Object.values(ANDROID_ABIS).map(abi => `Ecoute-0.2.0-Android-${abi}.apk`);
  const split = releasePayload({ assets: names.map(asset) });
  for (const [index, abi] of Object.values(ANDROID_ABIS).entries()) {
    const service = createUpdateService({
      current: { version: '0.2.0', build: 2 }, platform: 'android', abi,
      fetchImpl: stubFetch(split),
    });
    const result = await service.check();
    assert.equal(result.updateAvailable, true);
    assert.equal(result.latest.downloadUrl, `${RELEASE_DOWNLOAD_BASE}/${TAG}/${names[index]}`);
    assert.equal(interpretRelease(releasePayload(), 'android', abi)?.downloadUrl,
      `${RELEASE_DOWNLOAD_BASE}/${TAG}/${ANDROID_ASSET}`);
  }
  assert.equal(interpretRelease(split, 'android'), null);
  assert.equal(interpretRelease(split, 'android', 'riscv64'), null);
  assert.equal(interpretRelease(split, 'android', 'armeabi-v7a'), null);
  assert.equal(interpretRelease(releasePayload({ assets: [asset(names[0])] }), 'android', ANDROID_ABIS.x64), null);
});

test('a release with a missing, foreign, duplicated or empty asset is rejected', () => {
  const missing = releasePayload({ assets: [] });
  assert.equal(interpretRelease(missing, 'windows'), null);

  const foreign = releasePayload({
    assets: [{
      name: 'Ecoute-0.2.0-Windows-x64-Portable.exe.bak',
      state: 'uploaded',
      size: 2048,
      browser_download_url: 'https://evil.example/portable.exe',
    }],
  });
  assert.equal(interpretRelease(foreign, 'windows'), null);

  const wrongPlatform = releasePayload({
    assets: [{
      name: ANDROID_ASSET,
      state: 'uploaded',
      size: 1024,
    }],
  });
  assert.equal(interpretRelease(wrongPlatform, 'windows'), null);

  const duplicated = releasePayload({
    assets: [
      { name: WINDOWS_ASSET, state: 'uploaded', size: 2048 },
      { name: WINDOWS_ASSET, state: 'uploaded', size: 2048 },
    ],
  });
  assert.equal(interpretRelease(duplicated, 'windows'), null);

  const empty = releasePayload({
    assets: [{ name: WINDOWS_ASSET, state: 'uploaded', size: 0 }],
  });
  assert.equal(interpretRelease(empty, 'windows'), null);

  const missingSize = releasePayload({
    assets: [{ name: WINDOWS_ASSET, state: 'uploaded' }],
  });
  assert.equal(interpretRelease(missingSize, 'windows'), null);

  const notUploaded = releasePayload({
    assets: [{ name: WINDOWS_ASSET, state: 'new', size: 2048 }],
  });
  assert.equal(interpretRelease(notUploaded, 'windows'), null);

  const noAssetsField = releasePayload({ assets: undefined });
  assert.equal(interpretRelease(noAssetsField, 'windows'), null);
});

test('draft, prerelease, invalid tags and non-objects are ignored', () => {
  assert.equal(interpretRelease(releasePayload({ draft: true }), 'windows'), null);
  assert.equal(interpretRelease(releasePayload({ prerelease: true }), 'windows'), null);
  assert.equal(interpretRelease(releasePayload({ tag_name: 'v0.2.0' }), 'windows'), null);
  assert.equal(interpretRelease(releasePayload({ tag_name: 'v0.2.0-build.0' }), 'windows'), null);
  assert.equal(interpretRelease(null, 'windows'), null);
  assert.equal(interpretRelease([], 'windows'), null);
  assert.equal(interpretRelease('release', 'windows'), null);
  assert.throws(() => interpretRelease(releasePayload(), 'linux'), /Unknown update platform/);
});

test('same version with a newer build updates, an unnumbered local build does not nag', () => {
  const latest = { version: '0.2.0', build: 5 };
  assert.equal(isUpdateAvailable({ version: '0.2.0', build: 3 }, latest), true);
  assert.equal(isUpdateAvailable({ version: '0.2.0', build: 5 }, latest), false);
  assert.equal(isUpdateAvailable({ version: '0.2.0', build: 6 }, latest), false);
  assert.equal(isUpdateAvailable({ version: '0.2.0', build: null }, latest), false);
  assert.equal(isUpdateAvailable({ version: '0.2.0' }, latest), false);
});

test('newer versions update; older or future local versions do not', () => {
  assert.equal(isUpdateAvailable({ version: '0.1.9', build: 999 }, { version: '0.2.0', build: 1 }), true);
  assert.equal(isUpdateAvailable({ version: '0.2.0', build: 1 }, { version: '0.2.0', build: 1 }), false);
  assert.equal(isUpdateAvailable({ version: '0.3.0', build: 1 }, { version: '0.2.0', build: 99 }), false);
  assert.equal(isUpdateAvailable({ version: '1.0.0', build: null }, { version: '0.9.9', build: 1 }), false);
  assert.equal(isUpdateAvailable({ version: null, build: 1 }, { version: '0.2.0', build: 1 }), false);
});

test('checkForUpdates returns the full contract for a valid release', async () => {
  const calls = [];
  const result = await checkForUpdates({
    current: { version: '0.1.0', build: null },
    platform: 'windows',
    fetchImpl: stubFetch(releasePayload(), calls),
  });
  assert.deepEqual(result, {
    current: { version: '0.1.0', build: null },
    latest: {
      version: '0.2.0',
      build: 3,
      tag: TAG,
      releaseUrl: `${RELEASE_PAGE_BASE}/${TAG}`,
      downloadUrl: `${RELEASE_DOWNLOAD_BASE}/${TAG}/${WINDOWS_ASSET}`,
    },
    updateAvailable: true,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, LATEST_RELEASE_URL);
  // No credentials, cookies, auth header or redirect following.
  assert.equal(calls[0].options.credentials, 'omit');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.method, 'GET');
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  const headerNames = Object.keys(calls[0].options.headers).map(name => name.toLowerCase());
  assert.ok(!headerNames.includes('authorization'));
  assert.ok(!headerNames.includes('cookie'));
});

test('same-version server build drives the result', async () => {
  const newer = await checkForUpdates({
    current: { version: '0.2.0', build: 2 },
    platform: 'windows',
    fetchImpl: stubFetch(releasePayload()),
  });
  assert.equal(newer.updateAvailable, true);
  assert.deepEqual(newer.current, { version: '0.2.0', build: 2 });

  const equal = await checkForUpdates({
    current: { version: '0.2.0', build: 3 },
    platform: 'windows',
    fetchImpl: stubFetch(releasePayload()),
  });
  assert.equal(equal.updateAvailable, false);

  const local = await checkForUpdates({
    current: { version: '0.2.0', build: null },
    platform: 'windows',
    fetchImpl: stubFetch(releasePayload()),
  });
  assert.equal(local.updateAvailable, false);
});

test('network, HTTP, parse and timeout failures degrade to latest null', async () => {
  const cases = [
    async () => { throw new Error('offline'); },
    async () => ({ ok: false, status: 403, json: async () => ({ message: 'rate limited' }) }),
    async () => ({ ok: false, status: 500, json: async () => ({}) }),
    async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }),
    async () => ({ ok: true, status: 200, json: async () => null }),
    async () => null,
  ];
  for (const fetchImpl of cases) {
    const result = await checkForUpdates({
      current: { version: '0.1.0', build: 1 },
      platform: 'android',
      fetchImpl,
    });
    assert.deepEqual(result, {
      current: { version: '0.1.0', build: 1 },
      latest: null,
      updateAvailable: false,
    });
  }

  const aborted = await checkForUpdates({
    current: { version: '0.1.0', build: 1 },
    platform: 'android',
    timeoutMs: 15,
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
  });
  assert.equal(aborted.latest, null);
  assert.equal(aborted.updateAvailable, false);
});

test('createUpdateService pins the snapshot and platform without exposing fetch', async () => {
  const calls = [];
  const service = createUpdateService({
    current: { version: '0.2.0', build: 3 },
    platform: 'android',
    fetchImpl: stubFetch(releasePayload(), calls),
  });
  assert.deepEqual(service.getInfo(), { version: '0.2.0', build: 3 });
  assert.deepEqual(Object.keys(service).sort(), ['check', 'getInfo']);
  assert.equal(service.fetchImpl, undefined);

  const result = await service.check();
  assert.equal(result.latest.downloadUrl,
    `${RELEASE_DOWNLOAD_BASE}/${TAG}/${ANDROID_ASSET}`);
  assert.equal(result.updateAvailable, false);
  assert.equal(calls[0].url, LATEST_RELEASE_URL);

  assert.throws(
    () => createUpdateService({ platform: 'linux' }),
    /Unknown update platform/,
  );
});
