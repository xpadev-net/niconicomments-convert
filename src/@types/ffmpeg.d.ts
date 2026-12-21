export type FfprobeOutput = {
  format?: { duration?: number | string };
  streams: {
    width?: number;
    height?: number;
    duration?: number | string;
  }[];
};

export type FfmpegOptions = {
  [key: string]: string;
};
