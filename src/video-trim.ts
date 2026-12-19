export type VideoTrim = { begin: number; end: number };

export function savedVideoTrim(trim: VideoTrim | undefined): VideoTrim | undefined {
  if (trim && Number.isFinite(trim.begin) && Number.isFinite(trim.end) &&
      trim.begin >= 0 && trim.end <= 1 && trim.begin < trim.end &&
      (trim.begin !== 0 || trim.end !== 1)) return trim;
}

export function trimmedDuration(duration: number, trim?: VideoTrim): number {
  return trim ? (trim.end - trim.begin) * duration : duration;
}
