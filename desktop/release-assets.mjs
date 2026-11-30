/**
 * Pinned third-party assets used by the Windows desktop app.
 *
 * The app ships without ASR/translation runtimes and without Whisper weights.
 * Both prepare-*.mjs (developer/offline builds) and the lazy runtime cache
 * import these values, so a hash or URL is only ever maintained here.
 */

export const WHISPER_REPOSITORY = 'ggerganov/whisper.cpp';

// Commit and LFS metadata verified against the Hugging Face API on 2026-11-29.
export const WHISPER_REVISION = '5359861c739e955e79d9a303bcbc70fb988958b1';

export const WHISPER_MODELS = Object.freeze({
  base: Object.freeze({
    file: 'ggml-base-q5_1.bin',
    sizeBytes: 59_707_625,
    sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898',
  }),
  small: Object.freeze({
    file: 'ggml-small-q5_1.bin',
    sizeBytes: 190_085_487,
    sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb',
  }),
  turbo: Object.freeze({
    file: 'ggml-large-v3-turbo-q5_0.bin',
    sizeBytes: 574_041_195,
    sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
  }),
});

const VIBE_BUNDLE_NAME = 'vibe-server-windows-amd64-with-ffmpeg.zip';

export const VIBE_RUNTIME = Object.freeze({
  id: 'vibe-server-0.6.17',
  version: 'v0.6.17',
  archive: Object.freeze({
    name: VIBE_BUNDLE_NAME,
    url: `https://github.com/thewh1teagle/vibe/releases/download/server-v0.6.17/${VIBE_BUNDLE_NAME}`,
    sha256: 'd8c654ba2826a7bd67dd652f4408196190bea3c054b0f49676cfaf4ca1b586fa',
    sizeBytes: 63_518_037,
  }),
  files: Object.freeze(['vibe-server.exe', 'ffmpeg.exe']),
  licenses: Object.freeze([
    Object.freeze({
      name: 'LICENSE-vibe.txt',
      url: 'https://raw.githubusercontent.com/thewh1teagle/vibe/server-v0.6.17/server/LICENSE',
    }),
    Object.freeze({
      name: 'LICENSE-whisper.txt',
      url: 'https://raw.githubusercontent.com/openai/whisper/main/LICENSE',
    }),
    Object.freeze({
      name: 'COPYING-ffmpeg-GPLv3.txt',
      url: 'https://raw.githubusercontent.com/FFmpeg/FFmpeg/n9.0.2/COPYING.GPLv3',
    }),
  ]),
  notice: `This application downloads the standalone Vibe engine v0.6.17, its
FFmpeg distribution, and the multilingual Whisper models you choose on first
use. They are stored in the écoute data folder and launched as separate
executables, or read as model data.

Vibe server v0.6.17 is MIT licensed. See LICENSE-vibe.txt.
Source and binaries: https://github.com/thewh1teagle/vibe/releases/tag/server-v0.6.17

Whisper model files are MIT licensed. See LICENSE-whisper.txt.
Model conversion and files: https://github.com/ggerganov/whisper.cpp
Original model and code: https://github.com/openai/whisper

The FFmpeg executable is the Gyan Windows essentials build from the upstream
Vibe bundle. See COPYING-ffmpeg-GPLv3.txt.
Build and source references: https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2
FFmpeg 9.0.2 source: https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz
Vibe upstream bundle recipe: https://github.com/thewh1teagle/vibe/blob/server-v0.6.17/server/chorefile
`,
});

const LLAMA_NAME = 'llama-b12846-bin-win-vulkan-x64.zip';

export const TRANSLATION_RUNTIME = Object.freeze({
  id: 'llama.cpp-b12846',
  version: 'b12846',
  build: '12846',
  archive: Object.freeze({
    name: LLAMA_NAME,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/b12846/${LLAMA_NAME}`,
    sha256: 'cd029315e174ebf56b6a97d2537825d9b6e2198bce7b312f754094b7c851d19e',
    sizeBytes: 39_399_520,
  }),
  requiredFiles: Object.freeze([
    'llama-server.exe',
    'llama-server-impl.dll',
    'llama-common.dll',
    'llama.dll',
    'mtmd.dll',
    'ggml.dll',
    'ggml-base.dll',
    'ggml-vulkan.dll',
    'libomp.dll',
    'LICENSE-LLVM-OpenMP',
  ]),
  licenseFiles: Object.freeze([
    'LICENSE-llama.cpp.txt',
    'LICENSE-Hy-MT2-Apache-2.0.txt',
    'THIRD-PARTY.txt',
  ]),
  licenses: Object.freeze([
    Object.freeze({
      name: 'LICENSE-llama.cpp.txt',
      url: 'https://raw.githubusercontent.com/ggml-org/llama.cpp/b12846/LICENSE',
    }),
    Object.freeze({
      name: 'LICENSE-Hy-MT2-Apache-2.0.txt',
      url: 'https://huggingface.co/tencent/Hy-MT2-7B-GGUF/resolve/'
        + 'ab8472660ac61fac25f1af43fac2599d52a8a775/LICENSE.txt',
    }),
  ]),
  notice: `This application downloads the llama.cpp b12846 Windows x64 Vulkan
runtime on first use and downloads Hy-MT2 model weights only when requested.

llama.cpp is MIT licensed. See LICENSE-llama.cpp.txt.
Source and binaries: https://github.com/ggml-org/llama.cpp/releases/tag/b12846

The runtime includes libomp.dll from the LLVM OpenMP runtime.
See LICENSE-LLVM-OpenMP. Source: https://github.com/llvm/llvm-project

Hy-MT2-7B-GGUF and Hy-MT2-1.8B-GGUF weights are Apache 2.0 licensed.
See LICENSE-Hy-MT2-Apache-2.0.txt.
7B: https://huggingface.co/tencent/Hy-MT2-7B-GGUF/tree/ab8472660ac61fac25f1af43fac2599d52a8a775
1.8B: https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/tree/a0c709d9fac510f2c807aa3af52872340dc37a4a

The model files are not included in this package. They are downloaded on
demand by the application and verified against the publisher's SHA-256.
`,
});

/**
 * Files copied out of the translation archive: the server, its DLLs, every
 * ggml-cpu variant (so the CPU fallback works on different CPUs), and the LLVM
 * OpenMP license that the archive carries.
 */
export function isTranslationRuntimeFile(name) {
  return TRANSLATION_RUNTIME.requiredFiles.includes(name)
    || /^ggml-cpu-.+\.dll$/i.test(name)
    || name === 'LICENSE-LLVM-OpenMP';
}
