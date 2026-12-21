import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";
import { type Dispatcher, EnvHttpProxyAgent, fetch } from "undici";
import {
  closeBinaryDownloaderWindow,
  createBinaryDownloaderWindow,
  sendMessageToBinaryDownloader,
} from "./binary-downloader-window.js";
import { binPath } from "./context.js";
import { spawn } from "./lib/spawn.js";

type lib = "ffmpeg" | "ffprobe";

const ext = process.platform === "win32" ? ".exe" : "";

const ffmpegPath = path.join(binPath, `ffmpeg${ext}`);
const ffprobePath = path.join(binPath, `ffprobe${ext}`);
let proxyDispatcher: Dispatcher | undefined;
// Share the connection pool for the lifetime of the process.
const getFetchInit = (): { dispatcher?: Dispatcher } => {
  const env = process.env;
  const fallback = env.all_proxy || env.ALL_PROXY;
  const httpProxy = env.http_proxy || env.HTTP_PROXY || fallback;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY || httpProxy;
  if (!httpProxy && !httpsProxy) {
    return {};
  }
  if (!proxyDispatcher) {
    try {
      // Use this package's fetch; Electron may bundle an incompatible dispatcher API.
      proxyDispatcher = new EnvHttpProxyAgent({ httpProxy, httpsProxy });
    } catch {
      // Do not silently switch to a direct connection or expose credentials.
      throw new Error("プロキシの設定を確認してください。");
    }
  }
  return { dispatcher: proxyDispatcher };
};

const assetsBaseUrl = {
  ffmpeg:
    "https://github.com/descriptinc/ffmpeg-ffprobe-static/releases/download/b6.1.2-rc.1/",
};
const version = {
  // The pinned release ships 7.1 for macOS x64. Keep existing 6.1 caches valid.
  ffmpeg:
    process.platform === "darwin" && os.arch() === "x64"
      ? ["6.1", "7.1"]
      : ["6.1"],
};
const getDistro = (): string => {
  const arch = os.arch();
  const dist = process.platform;
  if (dist === "win32" && arch === "x64") {
    return "win32-x64";
  }
  if (dist === "darwin" && arch === "arm64") {
    return "darwin-arm64";
  }
  if (dist === "darwin" && arch === "x64") {
    return "darwin-x64";
  }
  throw new Error("unknown os or architecture");
};

const isValidBinary = async (
  path: string,
  versions: readonly string[],
  signal: AbortSignal,
): Promise<boolean> => {
  signal.throwIfAborted();
  try {
    if (!fs.existsSync(path)) {
      return false;
    }
    const result = await spawn(path, ["-version"], {
      signal,
      timeout: 10_000,
    }).promise;
    return versions.some((version) => result.stdout.includes(version));
  } catch (e) {
    signal.throwIfAborted();
    console.warn(e);
    return false;
  }
};

const onStartUp = async (signal: AbortSignal): Promise<void> => {
  const target: lib[] = [];
  if (!(await isValidBinary(ffmpegPath, version.ffmpeg, signal))) {
    target.push("ffmpeg");
  }
  if (!(await isValidBinary(ffprobePath, version.ffmpeg, signal))) {
    target.push("ffprobe");
  }
  if (target.length === 0) return;
  try {
    await createBinaryDownloaderWindow();
    signal.throwIfAborted();
    await downloadBinary(target, signal);
  } finally {
    closeBinaryDownloaderWindow();
  }
};

const downloadBinary = async (
  target: lib[],
  signal: AbortSignal,
): Promise<void> => {
  const distro = getDistro();
  await fs.promises.mkdir(binPath, { recursive: true });
  for (const name of target) {
    await downloadFile(
      name,
      `${assetsBaseUrl.ffmpeg}${name}-${distro}`,
      name === "ffmpeg" ? ffmpegPath : ffprobePath,
      signal,
    );
  }
};
const downloadFile = async (
  name: string,
  url: string,
  path: string,
  signal: AbortSignal,
): Promise<void> => {
  sendMessageToBinaryDownloader({
    type: "downloadProgress",
    name,
    progress: null,
  });
  const temporaryPath = `${path}.${randomUUID()}.part${ext}`;
  try {
    await transferFile(name, url, temporaryPath, signal);
    if (process.platform === "darwin") {
      await fs.promises.chmod(temporaryPath, 0o755);
    }
    if (!(await isValidBinary(temporaryPath, version.ffmpeg, signal))) {
      throw new Error(`Downloaded ${name} failed version validation`);
    }
    signal.throwIfAborted();
    await fs.promises.rename(temporaryPath, path);
    sendMessageToBinaryDownloader({
      type: "downloadProgress",
      name,
      progress: 1,
    });
  } finally {
    await fs.promises.rm(temporaryPath, { force: true }).catch((error) => {
      console.warn(
        `Failed to clean up partial download at ${temporaryPath}:`,
        error,
      );
    });
  }
};

const transferFile = async (
  name: string,
  url: string,
  temporaryPath: string,
  parent: AbortSignal,
): Promise<void> => {
  const idle = new AbortController();
  const signal = AbortSignal.any([parent, idle.signal]);
  let timer: NodeJS.Timeout | undefined;
  const resetDeadline = () => {
    clearTimeout(timer);
    timer = setTimeout(() => idle.abort(), 60_000);
  };
  resetDeadline();
  try {
    const response = await fetch(url, { ...getFetchInit(), signal });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch((error) => {
        console.warn("Failed to cancel error response", error);
      });
      throw new Error(`${response.status} ${response.statusText}`);
    }
    resetDeadline();
    const total = Number(response.headers.get("content-length"));
    let loaded = 0;
    const stream = Readable.fromWeb(
      response.body as ReadableStream<Uint8Array>,
    );
    stream.on("data", (chunk: Buffer) => {
      resetDeadline();
      loaded += chunk.byteLength;
      if (!Number.isSafeInteger(total) || total <= 0) return;
      sendMessageToBinaryDownloader({
        type: "downloadProgress",
        name,
        progress: Math.min(loaded / total, 1),
      });
    });
    await pipeline(stream, fs.createWriteStream(temporaryPath), { signal });
  } catch (error) {
    parent.throwIfAborted();
    if (idle.signal.aborted) {
      throw new Error(`${name} のダウンロードがタイムアウトしました。`, {
        cause: error,
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to download ${name}: ${message}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
};

export { ffmpegPath, ffprobePath, onStartUp };
