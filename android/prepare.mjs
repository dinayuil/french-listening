#!/usr/bin/env node
// 为 Android 应用准备运行时资源：Node.js 原生库、应用 JS 与静态资源。
//
// 产物写入 android/app/prepared/（已被 .gitignore 忽略）：
//   assets/app/**           拷入 APK assets 的运行时目录树，保持相对路径
//   bin/<abi>/libnode.so    nodejs-mobile 预编译原生库
//   include/node/**         JNI 编译所需的 Node 头文件
//   staging.json            本次准备的结果摘要
//
// 用法：node android/prepare.mjs
// 环境变量：
//   ECOUTE_ANDROID_ABIS              限定 ABI（逗号分隔），默认 arm64-v8a 与 x86_64
//   ECOUTE_ANDROID_VERSION_CODE      CI 构建号，写入 assets/app/mobile/build-info.json

import { createHash } from 'node:crypto';
import { cp, mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { inflateRawSync } from 'node:zlib';
import { tmpdir } from 'node:os';

export const ANDROID_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(ANDROID_DIR, '..');

/** 固定版本的 nodejs-mobile 发布包（官方完整 Android 包）。 */
export const NODE_MOBILE = Object.freeze({
  version: '24.20.0-0',
  asset: 'nodejs-mobile-android-24.20.0-0.zip',
  url: 'https://github.com/digidem/nodejs-mobile/releases/download/v24.20.0-0/nodejs-mobile-android-24.20.0-0.zip',
  sha256: 'f5ffbaf4f2679fa9180b0758c637c2f8fc8828300f95129badf213a028fb37bb',
  bytes: 77677749,
  abis: Object.freeze(['arm64-v8a', 'x86_64']),
  minLoadAlign: 0x4000,
});

/** 运行时随包分发所需的上游许可（Node.js 与 nodejs-mobile）。 */
export const LICENSES = Object.freeze([
  {
    asset: 'nodejs-mobile-LICENSE.txt',
    url: 'https://raw.githubusercontent.com/digidem/nodejs-mobile/v24.20.0-0/LICENSE',
    sha256: 'c373dabed995013e091b1908996a69a1647ef19d400e6c1fd4b7fb06d8bc0f66',
  },
  {
    asset: 'node-LICENSE.txt',
    url: 'https://raw.githubusercontent.com/nodejs/node/v24.20.0/LICENSE',
    sha256: '5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace',
  },
]);

/** 这些文件必须存在并原样进入运行时目录。 */
export const REQUIRED_APP_FILES = Object.freeze([
  'package.json',
  'server.mjs',
  'mobile/host.mjs',
  'mobile/bridge.js',
  'lib/podcasts.mjs',
  'lib/downloads.mjs',
  'lib/transcript-audio.mjs',
  'lib/updates.mjs',
  'desktop/library.mjs',
  'desktop/translation.mjs',
  'desktop/audio-cache.mjs',
]);

/** 生成到 APK assets 的构建信息文件名（相对运行时根）。 */
export const BUILD_INFO_FILE = 'mobile/build-info.json';

/** 这些目录整体拷贝（保持相对路径）。 */
export const REQUIRED_APP_DIRS = Object.freeze(['public']);

/** 不允许进入 Android 运行时的内容：原生模块、模型、翻译二进制与测试。 */
export const DENY_PATTERNS = Object.freeze([
  /(^|\/)node_modules\/.*\.node$/i,
  /(^|\/)node_modules\/.*\/(binding\.gyp)$/i,
  /\.(gguf|ggml|bin|onnx|safetensors|pt|pth|mlmodel)$/i,
  /(^|\/)(test|tests|__tests__)\//i,
  /\.test\.(mjs|js|cjs)$/i,
  /(^|\/)build\/(vibe|translation)\//i,
]);

/**
 * 只在开发/发布阶段有用、运行时用不到的文件：文档、源码映射、类型声明、
 * 示例、覆盖率报告与编辑器/CI 脚手架。命中这些模式的文件不进入 APK。
 */
export const NON_RUNTIME_PATTERNS = Object.freeze([
  /\.(md|markdown|mdx|map)$/i,
  /\.d\.(ts|cts|mts)$/i,
  /(^|\/)(docs?|documentation|examples?|samples?|benchmarks?|coverage)\//i,
  /(^|\/)(\.github|\.vscode|\.idea|\.devcontainer|\.git)\//i,
  /(^|\/)\.(npmignore|eslintrc[^/]*|prettierrc[^/]*|babelrc|editorconfig|jshintrc|gitattributes|gitignore|npmrc)$/i,
  /(^|\/)(tsconfig|jsconfig)(\.[^/]*)?\.json$/i,
  /(^|\/)(\.eslint|\.prettier|\.babel)[^/]*\.(json|js|cjs|mjs)$/i,
]);

/** 许可与版权文件永远随包分发（即使文件名带 .md 之类扩展名）。 */
export const LICENSE_FILE_PATTERN = /^(licen[cs]e|copying|notice|copyright)([._-].*)?$/i;

/** @returns {boolean} 该相对路径是否只是构建期的冗余内容。 */
export function isNonRuntimeFile(relativePath) {
  const name = relativePath.split('/').pop() ?? '';
  if (LICENSE_FILE_PATTERN.test(name)) return false;
  return NON_RUNTIME_PATTERNS.some(pattern => pattern.test(relativePath));
}

export function defaultAbis(env = process.env) {
  const raw = (env.ECOUTE_ANDROID_ABIS || '').trim();
  if (!raw) return [...NODE_MOBILE.abis];
  const abis = raw.split(',').map(value => value.trim()).filter(Boolean);
  for (const abi of abis) {
    if (!NODE_MOBILE.abis.includes(abi)) {
      throw new Error(`不支持的 ABI「${abi}」；可选：${NODE_MOBILE.abis.join(', ')}`);
    }
  }
  return [...new Set(abis)];
}

/**
 * 仅当 CI/发布环境显式提供正整数构建号时才返回数字，本地构建返回 null。
 * 这与 android/app/build.gradle 的 versionCode 同源（ECOUTE_ANDROID_VERSION_CODE）。
 */
export function androidBuildNumber(env = process.env) {
  const raw = typeof env?.ECOUTE_ANDROID_VERSION_CODE === 'string'
    ? env.ECOUTE_ANDROID_VERSION_CODE.trim()
    : '';
  if (!raw) return null;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`ECOUTE_ANDROID_VERSION_CODE 必须是正整数，当前为「${raw}」`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`ECOUTE_ANDROID_VERSION_CODE 超出安全整数范围：「${raw}」`);
  }
  return value;
}

/**
 * 写入 `mobile/build-info.json`。宿主只读取该文件，缺失时自然回退为未知构建号，
 * 因此本地构建无需携带任何构建元数据。
 */
export async function writeBuildInfo({ out, build = null }) {
  const directory = join(out, 'assets', 'app', 'mobile');
  await mkdir(directory, { recursive: true });
  const body = `${JSON.stringify({ build }, null, 2)}\n`;
  await writeFile(join(directory, 'build-info.json'), body);
  return body;
}

export async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function exists(path) {
  return Boolean(await stat(path).catch(() => null));
}

async function walkFiles(dir, base = dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walkFiles(full, base, out);
    else if (entry.isFile()) out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

/** 解析生产依赖闭包（只接受纯 JS，出现原生产物即失败）。 */
export async function collectProductionModules(root) {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const pending = Object.keys(manifest.dependencies ?? {});
  const modules = new Map();

  while (pending.length) {
    const name = pending.pop();
    if (modules.has(name)) continue;
    const dir = join(root, 'node_modules', name);
    const pkgPath = join(dir, 'package.json');
    if (!(await exists(pkgPath))) {
      throw new Error(`缺少生产依赖 ${name}；请先在仓库根目录执行 npm ci`);
    }
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    modules.set(name, { dir, version: pkg.version ?? null });
    for (const dependency of Object.keys(pkg.dependencies ?? {})) {
      if (!modules.has(dependency)) pending.push(dependency);
    }
  }

  for (const [name, info] of modules) {
    const files = await walkFiles(info.dir);
    const offender = files.find(file => DENY_PATTERNS[0].test(`node_modules/${name}/${file}`)
      || DENY_PATTERNS[1].test(`node_modules/${name}/${file}`)
      || /\.(so|dll|dylib|a|exe|node)$/i.test(file));
    if (offender) {
      throw new Error(`生产依赖 ${name} 含原生文件 ${offender}，Android 运行时只接受纯 JS 依赖`);
    }
  }
  return [...modules.keys()].sort();
}

/**
 * 这些包同时提供 `./lib` 下的 CJS 与浏览器压缩构建（fast-xml-parser 还有只给 CLI 用的
 * `src/cli/`），而 Android 运行时用的是它们 `exports['.'].import.default` 指向的 `./src`
 * ESM 源码，这些路径永远不会被加载。只在这条前提成立时才剔除，包结构一变就自动保留
 * （宁多多带，不少带）。
 */
export const SRC_ESM_PACKAGES = Object.freeze({
  'fast-xml-parser': Object.freeze(['lib/', 'src/cli/']),
  'fast-xml-builder': Object.freeze(['lib/']),
  'path-expression-matcher': Object.freeze(['lib/']),
});

function esmImportEntry(manifest) {
  const entry = manifest?.exports?.['.']?.import;
  const resolved = typeof entry === 'string' ? entry : entry?.default;
  return typeof resolved === 'string' ? resolved.replace(/^\.\//, '') : null;
}

/** @returns {Promise<string[]>} 该包里可以整体跳过的构建期目录（相对包根）。 */
export async function omittedVariantPrefixes(root, name) {
  const prefixes = SRC_ESM_PACKAGES[name];
  if (!prefixes) return [];
  const manifest = JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json'), 'utf8'));
  return (esmImportEntry(manifest) ?? '').startsWith('src/') ? [...prefixes] : [];
}

/**
 * 单个生产依赖里要打进 APK 的文件：默认保留全部源码与数据文件，只剔除构建期内容
 * （源码映射、类型声明、文档、测试/基准/示例、编辑器配置）。
 *
 * 刻意不做 import 图分析：静态扫描漏掉动态 require 时会静默少打包运行文件，
 * 而多带几个构建变体只值几十 KB。只有 SRC_ESM_PACKAGES 里、入口确实在 ./src 的包
 * 才额外跳过列出的替代构建目录。
 */
export async function planModuleRuntimeFiles({ root, name }) {
  const dir = join(root, 'node_modules', name);
  const omitted = await omittedVariantPrefixes(root, name);
  const files = [];
  for (const file of await walkFiles(dir)) {
    const base = file.split('/').pop() ?? '';
    if (LICENSE_FILE_PATTERN.test(base) || file === 'package.json') {
      files.push(file);
      continue;
    }
    if (isNonRuntimeFile(file)) continue;
    if (omitted.some(prefix => file.startsWith(prefix))) continue;
    files.push(file);
  }
  return files.sort();
}

/** 生成资源拷贝计划：source 绝对路径 → target 相对运行时根的路径。 */
export async function planAssets({ root }) {
  const files = [];
  for (const relativePath of REQUIRED_APP_FILES) {
    const source = join(root, relativePath);
    if (!(await exists(source))) {
      throw new Error(`缺少运行时文件 ${relativePath}；Android 运行时依赖它（mobile/ 与 lib/ 由 API 传输层与音频缓存负责）`);
    }
    files.push({ source, target: relativePath });
  }

  for (const relativeDir of REQUIRED_APP_DIRS) {
    const dir = join(root, relativeDir);
    if (!(await exists(dir))) throw new Error(`缺少运行时目录 ${relativeDir}`);
    for (const file of await walkFiles(dir)) {
      if (isNonRuntimeFile(`${relativeDir}/${file}`)) continue;
      files.push({ source: join(dir, file), target: `${relativeDir}/${file}` });
    }
  }

  for (const name of await collectProductionModules(root)) {
    for (const file of await planModuleRuntimeFiles({ root, name })) {
      files.push({
        source: join(root, 'node_modules', name, ...file.split('/')),
        target: `node_modules/${name}/${file}`,
      });
    }
  }

  for (const { target } of files) {
    const denied = DENY_PATTERNS.find(pattern => pattern.test(target));
    if (denied) throw new Error(`运行时目录不接受 ${target}（匹配 ${denied}）`);
  }
  return files;
}

function assertSafeOutput(out) {
  const resolved = resolve(out);
  const parent = dirname(resolved);
  const insideRepo = resolved.startsWith(REPO_ROOT + sep);
  const stagedLayout = resolved.endsWith(`${sep}app${sep}prepared`);
  const insideTemp = resolved.startsWith(resolve(tmpdir()) + sep);
  if (!(insideTemp || (insideRepo && stagedLayout))) {
    throw new Error(`拒绝清理输出目录 ${resolved}：它不是 android/app/prepared 或临时目录`);
  }
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value;
  }
  return table;
})();

export function crc32(buffer) {
  let value = -1;
  for (let index = 0; index < buffer.length; index += 1) {
    value = CRC_TABLE[(value ^ buffer[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ -1) >>> 0;
}

/** 读取 ZIP 中央目录（不支持加密、ZIP64 之外扩展）。 */
export function readZipDirectory(buffer) {
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= Math.max(0, buffer.length - 66000); offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) throw new Error('ZIP 文件缺少中央目录结尾标记');
  const total = buffer.readUInt16LE(eocd + 10);
  const offset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  let cursor = offset;
  for (let index = 0; index < total; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('ZIP 中央目录损坏');
    const method = buffer.readUInt16LE(cursor + 10);
    const crc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const headerOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    entries.set(name, { method, crc, compressedSize, size, headerOffset });
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

export function readZipEntry(buffer, entry) {
  const header = entry.headerOffset;
  if (buffer.readUInt32LE(header) !== 0x04034b50) throw new Error('ZIP 条目头损坏');
  const nameLength = buffer.readUInt16LE(header + 26);
  const extraLength = buffer.readUInt16LE(header + 28);
  const start = header + 30 + nameLength + extraLength;
  const raw = buffer.subarray(start, start + entry.compressedSize);
  let data;
  if (entry.method === 0) data = Buffer.from(raw);
  else if (entry.method === 8) data = inflateRawSync(raw);
  else throw new Error(`不支持的 ZIP 压缩方式 ${entry.method}`);
  if (data.length !== entry.size) throw new Error('ZIP 条目解压长度不符');
  if (crc32(data) !== entry.crc) throw new Error('ZIP 条目 CRC 校验失败');
  return data;
}

/** 返回 ELF 每个 PT_LOAD 段的 p_align（用于确认 16 KB 页对齐）。 */
export function elfLoadAlignments(buffer) {
  if (buffer.length < 64 || buffer.toString('latin1', 0, 4) !== '\x7fELF') throw new Error('不是 ELF 文件');
  const is64 = buffer[4] === 2;
  const littleEndian = buffer[5] !== 2;
  if (!littleEndian) throw new Error('暂不支持大端 ELF');
  const read = (offset, size) => {
    let value = 0;
    for (let index = size - 1; index >= 0; index -= 1) value = value * 256 + buffer[offset + index];
    return value;
  };
  const header = is64
    ? { phoff: read(32, 8), phentsize: buffer.readUInt16LE(54), phnum: buffer.readUInt16LE(56) }
    : { phoff: read(28, 4), phentsize: buffer.readUInt16LE(42), phnum: buffer.readUInt16LE(44) };
  const aligns = [];
  for (let index = 0; index < header.phnum; index += 1) {
    const offset = header.phoff + index * header.phentsize;
    if (read(offset, 4) !== 1) continue;
    aligns.push(is64 ? read(offset + 48, 8) : read(offset + 28, 4));
  }
  if (!aligns.length) throw new Error('ELF 没有 PT_LOAD 段');
  return aligns;
}

async function fetchArchive({ cacheDir, log, fetchImpl = fetch }) {
  const archive = join(cacheDir, NODE_MOBILE.asset);
  if (await exists(archive) && await sha256File(archive) === NODE_MOBILE.sha256) return archive;

  await mkdir(cacheDir, { recursive: true });
  const partial = `${archive}.part`;
  log(`下载 ${NODE_MOBILE.url}`);
  const response = await fetchImpl(NODE_MOBILE.url, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`下载 nodejs-mobile 失败：HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  const actual = await sha256File(partial);
  if (actual !== NODE_MOBILE.sha256) {
    await rm(partial, { force: true });
    throw new Error(`nodejs-mobile 压缩包 SHA256 不符：期望 ${NODE_MOBILE.sha256}，实际 ${actual}`);
  }
  await rm(archive, { force: true });
  await rename(partial, archive);
  return archive;
}

/** 解包原生库与头文件，并校验每个 ABI 的 16 KB 页对齐。 */
export async function stageNative({ archivePath, out, abis, log = () => {}, readFileImpl = readFile }) {
  const zip = await readFileImpl(archivePath);
  const directory = readZipDirectory(zip);
  const wanted = [];
  for (const abi of abis) wanted.push(`bin/${abi}/libnode.so`);
  if (!directory.has('include/node/node.h')) throw new Error('nodejs-mobile 压缩包缺少 include/node/node.h');
  for (const name of directory.keys()) {
    if (name.startsWith('include/node/') && !name.endsWith('/')) wanted.push(name);
  }

  const staged = { libs: {}, includes: 0, bytes: 0 };
  for (const name of wanted) {
    const entry = directory.get(name);
    if (!entry) throw new Error(`nodejs-mobile 压缩包缺少 ${name}`);
    const data = readZipEntry(zip, entry);
    if (name.endsWith('/libnode.so')) {
      const aligns = elfLoadAlignments(data);
      const misaligned = aligns.filter(align => align < NODE_MOBILE.minLoadAlign);
      if (misaligned.length) {
        throw new Error(`${name} 不是 16 KB 页对齐（p_align=${misaligned.map(a => '0x' + a.toString(16)).join(',')}）`);
      }
      staged.libs[name.split('/')[1]] = name;
    } else {
      staged.includes += 1;
    }
    staged.bytes += data.length;
    const destination = join(out, name);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, data);
  }
  log(`原生库就绪：${Object.keys(staged.libs).join(', ')}（${(staged.bytes / 1024 / 1024).toFixed(1)} MB，含 ${staged.includes} 个头文件）`);
  return staged;
}

async function stageLicenses({ cacheDir, out, log, fetchImpl = fetch }) {
  const staged = [];
  for (const license of LICENSES) {
    const cached = join(cacheDir, 'licenses', license.asset);
    if (!(await exists(cached)) || await sha256File(cached) !== license.sha256) {
      await mkdir(dirname(cached), { recursive: true });
      const response = await fetchImpl(license.url, { redirect: 'follow' });
      if (!response.ok) throw new Error(`下载许可文件失败：${license.url}（HTTP ${response.status}）`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== license.sha256) {
        throw new Error(`许可文件 SHA256 不符：${license.asset} 期望 ${license.sha256}，实际 ${actual}`);
      }
      await writeFile(cached, bytes);
    }
    await mkdir(join(out, 'assets', 'licenses'), { recursive: true });
    await cp(cached, join(out, 'assets', 'licenses', license.asset));
    staged.push(license.asset);
  }
  log(`许可文件就绪：${staged.join(', ')}`);
  return staged;
}

async function copyAssets({ files, out, log }) {
  let bytes = 0;
  for (const { source, target } of files) {
    const destination = join(out, 'assets', 'app', ...target.split('/'));
    await mkdir(dirname(destination), { recursive: true });
    await cp(source, destination);
    bytes += (await stat(destination)).size;
  }
  log(`应用资源就绪：${files.length} 个文件（${(bytes / 1024).toFixed(1)} KB）`);
  return { files: files.length, bytes };
}

export async function stage({
  root = REPO_ROOT,
  out = join(ANDROID_DIR, 'app', 'prepared'),
  cacheDir = join(ANDROID_DIR, '.cache'),
  abis = defaultAbis(),
  env = process.env,
  log = message => console.log(`[prepare] ${message}`),
  fetchImpl = fetch,
  skipNative = false,
} = {}) {
  assertSafeOutput(out);
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  // 先校验环境变量，避免在清理输出目录后才失败。
  const build = androidBuildNumber(env);
  const files = await planAssets({ root });

  // Windows 上杀毒/索引进程会短暂占用刚写出的文件，rm 需要重试（ENOTEMPTY/EPERM）。
  await rm(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await mkdir(join(out, 'assets', 'app'), { recursive: true });

  const assets = await copyAssets({ files, out, log });
  await writeBuildInfo({ out, build });
  const licenses = await stageLicenses({ cacheDir, out, log, fetchImpl });
  let native = { libs: {}, includes: 0, bytes: 0, skipped: true };
  if (!skipNative) {
    const archivePath = await fetchArchive({ cacheDir, log, fetchImpl });
    native = await stageNative({ archivePath, out, abis, log });
  }

  const summary = {
    appVersion: manifest.version,
    build,
    buildInfo: BUILD_INFO_FILE,
    nodeMobile: { version: NODE_MOBILE.version, asset: NODE_MOBILE.asset, sha256: NODE_MOBILE.sha256 },
    abis,
    assets,
    licenses,
    native,
    generatedBy: 'android/prepare.mjs',
  };
  await writeFile(join(out, 'staging.json'), `${JSON.stringify(summary, null, 2)}\n`);
  log(`完成：Ecoute ${manifest.version}${build ? ` build ${build}` : ''}，ABI ${abis.join(', ')}`);
  return summary;
}

const invokedDirectly = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  stage().catch(error => {
    console.error(`[prepare] 失败：${error.message}`);
    process.exitCode = 1;
  });
}
