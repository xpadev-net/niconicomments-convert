export type ApiResponseToBinaryDownloader = {
  target: "downloader";
};
export type ApiResponseDownloadProgress = {
  type: "downloadProgress";
  name: string;
  progress: number | null;
};

export type ApiResponsesToBinaryDownloader = ApiResponseDownloadProgress;
