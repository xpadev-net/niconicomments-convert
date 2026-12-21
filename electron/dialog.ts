import * as path from "node:path";
import type { OpenDialogReturnValue, SaveDialogOptions } from "electron";
import { dialog } from "electron";

import type { FfprobeOutput } from "@/@types/ffmpeg.js";
import type {
  ApiResponseDropFiles,
  ApiResponseMessage,
  ApiResponseSelectComment,
  ApiResponseSelectMovie,
} from "@/@types/response.controller.js";
import type { SpawnResult } from "@/@types/spawn.js";
import { isPositiveFinite } from "../src/domain/validation.js";

import { ffprobePath } from "./assets.js";
import { sendMessageToController } from "./controller-window.js";
import { encodeError } from "./lib/json.js";
import { getLogger } from "./lib/log.js";
import { ProcessError, spawn } from "./lib/spawn.js";
import { store } from "./store.js";
import { identifyCommentFormat } from "./utils/niconicomments.js";

const logger = getLogger("[dialog]");

const selectFile = async (
  pattern: Electron.FileFilter[],
): Promise<OpenDialogReturnValue> => {
  return await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: pattern,
  });
};

const MOVIE_EXTENSIONS = new Set([
  ".mp4",
  ".webm",
  ".avi",
  ".mkv",
  ".wmv",
  ".mov",
  ".ts",
  ".m2ts",
]);

const COMMENT_EXTENSIONS = new Set([".json", ".xml", ".txt"]);

type AnalyzeMovieResult =
  | { movie: ApiResponseSelectMovie["data"] }
  | { message: ApiResponseMessage };

const createDialogLikeResult = (
  filePath: string,
): OpenDialogReturnValue & { filePaths: [string] } => {
  return {
    canceled: false,
    filePaths: [filePath],
    bookmarks: [],
  };
};

const analyzeMovieFile = async (
  filePath: string,
  dialogResult?: OpenDialogReturnValue,
): Promise<AnalyzeMovieResult> => {
  let ffprobe: SpawnResult;
  let metadata: FfprobeOutput;
  try {
    ffprobe = await spawn(ffprobePath, [
      filePath,
      "-hide_banner",
      "-v",
      "quiet",
      "-print_format",
      "json",
      // Exclude cover art and avoid using the duration of a later audio track.
      "-select_streams",
      "V:0",
      "-show_entries",
      "stream=width,height,duration:format=duration",
    ]).promise;
  } catch (e: unknown) {
    const error = e instanceof ProcessError ? e : undefined;
    logger.error("failed to execute ffprobe", "error:", e);
    return {
      message: {
        type: "message",
        title: "動画ファイルの解析に失敗しました",
        message: `ffprobeの実行に失敗しました\n終了コード:\n${error?.code ?? "不明"}\nエラー内容:\n${e instanceof Error ? e.message : String(e)}\n標準出力:\n${error?.stdout ?? ""}\n標準エラー出力:\n${error?.stderr ?? ""}\ndialog / selectMovie / failed to execute ffprobe`,
      },
    };
  }
  try {
    if (ffprobe.stdoutTruncated) {
      throw new Error("ffprobeの標準出力が保持上限を超えました");
    }
    metadata = JSON.parse(ffprobe.stdout) as FfprobeOutput;
  } catch (e) {
    logger.error(
      "failed to parse ffprobe output",
      "error:",
      e,
      "stdout:",
      ffprobe.stdout,
    );
    return {
      message: {
        type: "message",
        title: "動画ファイルの解析に失敗しました",
        message: `ffprobeの出力のパースに失敗しました\nffprobeの出力:\n${
          ffprobe.stdout
        }\nエラー内容:\n${encodeError(
          e,
        )}\ndialog / selectMovie / failed to parse ffprobe output`,
      },
    };
  }
  if (!metadata.streams || !Array.isArray(metadata.streams)) {
    logger.error("movie source not found", "metadata:", metadata);
    return {
      message: {
        type: "message",
        title: "動画ファイルの解析に失敗しました",
        message:
          "動画ソースが見つかりませんでした\ndialog / selectMovie / empty streams",
      },
    };
  }
  const video = metadata.streams[0];
  const { width, height } = video ?? {};
  const parseDuration = (value: unknown) =>
    typeof value === "string" ? Number(value) : value;
  const streamDuration = parseDuration(video?.duration);
  // Matroska and WebM often expose duration only on the container.
  const duration = isPositiveFinite(streamDuration)
    ? streamDuration
    : parseDuration(metadata.format?.duration);
  if (
    !isPositiveFinite(height) ||
    !isPositiveFinite(width) ||
    !isPositiveFinite(duration)
  ) {
    logger.error("failed to get resolution or duration", "metadata:", metadata);
    return {
      message: {
        type: "message",
        title: "動画ファイルの解析に失敗しました",
        message:
          "解像度または動画の長さを取得できませんでした\n動画ファイルが破損していないか確認してください\ndialog / selectMovie / incorrect input file",
      },
    };
  }
  const openDialogValue = dialogResult ?? createDialogLikeResult(filePath);
  return {
    movie: {
      path: openDialogValue,
      width,
      height,
      duration,
    },
  };
};

const createCommentResponse = async (
  filePath: string,
): Promise<ApiResponseSelectComment | undefined> => {
  const format = await identifyCommentFormat(filePath);
  if (!format) {
    return undefined;
  }
  store.set("commentFileExt", path.extname(filePath));
  return {
    type: "selectComment",
    path: filePath,
    format,
  };
};

const createUnsupportedCommentMessage = (
  filePath: string,
): ApiResponseMessage => {
  return {
    type: "message",
    title: "非対応のフォーマットです",
    message: `入力されたデータの識別に失敗しました\n対応していないフォーマットの可能性があります\n対応しているフォーマットについては以下のリンクを御覧ください\nhttps://xpadev-net.github.io/niconicomments/#p_format\n※フォーマットの識別は拡張子をもとに行っています\ndialog / selectComment\npath: ${filePath}`,
  };
};

const selectMovie = async (): Promise<
  ApiResponseMessage | ApiResponseSelectMovie | undefined
> => {
  const path = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: [
      {
        name: "Movies",
        extensions: ["mp4", "webm", "avi", "mkv", "wmv", "mov", "ts", "m2ts"],
      },
      {
        name: "All Files",
        extensions: ["*"],
      },
    ],
  });
  if (path.canceled) {
    return;
  }
  const result = await analyzeMovieFile(path.filePaths[0], path);
  if ("message" in result) {
    return result.message;
  }
  return {
    type: "selectMovie",
    data: result.movie,
  };
};
const selectComment = async (): Promise<
  ApiResponseSelectComment | undefined
> => {
  const lastExt = `${store.get("commentFileExt")}`;
  const formats = [
    { name: "formatted/legacy/v1/owner JSON", extensions: ["json"] },
    { name: "niconicome XML", extensions: ["xml"] },
    { name: "legacyOwner TXT", extensions: ["txt"] },
    {
      name: "All Files",
      extensions: ["*"],
    },
  ].sort((item) => {
    return item.extensions.includes(lastExt.slice(1)) ? -1 : 0;
  });
  const pathResult = await dialog.showOpenDialog({
    properties: ["openFile"],
    filters: formats,
  });
  if (pathResult.canceled) return;
  const filePath = pathResult.filePaths[0];
  const comment = await createCommentResponse(filePath);
  if (!comment) {
    console.error("failed to identify comment format", "filePath:", filePath);
    sendMessageToController(createUnsupportedCommentMessage(filePath));
    return;
  }
  return comment;
};

const selectOutput = async (
  options: SaveDialogOptions,
): Promise<string | undefined> => {
  const outputPath = await dialog.showSaveDialog(options);
  return outputPath.canceled ? undefined : outputPath.filePath;
};

const handleDropFiles = async (
  filePaths: string[],
): Promise<ApiResponseDropFiles> => {
  const response: ApiResponseDropFiles = {
    type: "dropFiles",
  };
  const messages: ApiResponseMessage[] = [];

  for (const filePath of filePaths) {
    const ext = path.extname(filePath).toLowerCase();
    if (!response.comment && COMMENT_EXTENSIONS.has(ext)) {
      const comment = await createCommentResponse(filePath);
      if (comment) {
        response.comment = {
          path: comment.path,
          format: comment.format,
        };
        continue;
      }
      messages.push(createUnsupportedCommentMessage(filePath));
      continue;
    }

    if (!response.movie && MOVIE_EXTENSIONS.has(ext)) {
      const result = await analyzeMovieFile(filePath);
      if ("movie" in result) {
        response.movie = result.movie;
      } else {
        messages.push(result.message);
      }
    }
  }

  for (const message of messages) {
    sendMessageToController(message);
  }

  return response;
};

export {
  handleDropFiles,
  selectComment,
  selectFile,
  selectMovie,
  selectOutput,
};
