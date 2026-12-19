import { getConfiguredServerUrl, getServerUrl, resolveUrl, migrateLegacyServerUrl } from "./server-config";
import { MAX_UPLOAD_BYTES } from "./config";
import type { NodeDrop } from "./node-graph";
import { savedVideoTrim, trimmedDuration, type VideoTrim } from "./video-trim";
import { downloadDesktopYouTube, isDesktop } from "./desktop-media";
import { youtubeVideoId } from "./youtube-url";
import type { UrlMediaEntry } from "./url-state";

declare const __NODESDEVIL_LOCAL_YOUTUBE__: boolean;

const THUMB_STORAGE_PREFIX = "picodevil:thumb:";

export type MediaCollection = "videos" | "textures";

export type MediaEntry = {
  /** Stable identity — survives renames, persisted to localStorage */
  id: string;
  name: string;
  url: string;
  /** Source URL retained when the playable URL changes during import. */
  originalUrl?: string;
  /** Local filename or folder-relative path, independent of the editable name. */
  originalFileName?: string;
  type: "video" | "image" | "stream";
  /** Missing on older media, which belong to Videos. */
  collection?: MediaCollection;
  thumbnail?: string;
  /** Video duration in seconds, populated when metadata loads */
  duration?: number;
  /** Kept portion of the original video, as fractions of its full duration. */
  trim?: VideoTrim;
  /** Set while a YouTube download is in progress */
  downloading?: boolean;
  /** Which phase a YouTube download is in, while downloading (from /ready) */
  phase?: "download" | "transcode";
  /** Progress 0–1 within the current `phase` (from /ready), if known */
  phasePercent?: number;
  /** Set while a local file upload+transcode is in progress */
  uploading?: boolean;
  /** The desktop media helper is preparing a seek-friendly copy. */
  preparing?: boolean;
  /** Upload phase progress 0–1 (undefined during transcode phase) */
  uploadProgress?: number;
  /**
   * The original File object for local uploads. Kept in memory (not persisted)
   * so the retry button can re-upload without calling downloadYouTube.
   */
  pendingFile?: File;
  /** Error message from last download/upload attempt */
  error?: string;
  /**
   * Set when the source itself failed to load/decode — an unsupported codec
   * (e.g. a dropped 10-bit HEVC clip), a corrupt file, or a dead URL. Detected
   * when the thumbnail probe can't read a frame. Surfaced as a warning in the media
   * list instead of a thumbnail, and cleared if the source later loads.
   */
  unavailable?: boolean;
  /** For stream entries: "webcam" or "screen" */
  streamKind?: "webcam" | "screen";
  /** For webcam streams: saved device ID for re-acquisition */
  deviceId?: string;
};

const registry: MediaEntry[] = [];
const youtubeDownloads = new WeakMap<MediaEntry, object>();
const blobsPendingRevocation = new Set<string>();
let onChange: (() => void) | null = null;
const extraListeners: Set<() => void> = new Set();

function save() {
  for (const url of blobsPendingRevocation) {
    if (registry.some(entry => entry.url === url)) continue;
    blobsPendingRevocation.delete(url);
    URL.revokeObjectURL(url);
  }
  onChange?.();
  for (const fn of extraListeners) fn();
}

/**
 * Initialise the registry from a decoded URL state (replaces any existing contents).
 * Thumbnails are merged from localStorage by entry ID.
 * Call this once at startup before any other registry operations.
 * @internal
 */
export function initRegistry(entries: Pick<MediaEntry, "id" | "name" | "url" | "type" | "collection" | "duration" | "trim" | "streamKind" | "deviceId" | "thumbnail" | "originalUrl" | "originalFileName">[]) {
  registry.length = 0;
  for (const entry of entries) {
    const migratedUrl = entry.url ? migrateLegacyServerUrl(entry.url) : entry.url;
    // Prefer a thumbnail carried on the entry (a remote CDN/server URL that travelled
    // in the share link) over the per-device localStorage cache. Either one lets the
    // row render an <img> straight away instead of regenerating a frame client-side —
    // which iOS Safari can't do for video sources.
    const thumb = entry.thumbnail ?? localStorage.getItem(THUMB_STORAGE_PREFIX + entry.id) ?? undefined;
    const originalUrl = entry.originalUrl ?? (migratedUrl !== entry.url ? entry.url : undefined);
    registry.push({ ...entry, url: migratedUrl, trim: entry.type === "video" ? savedVideoTrim(entry.trim) : undefined,
      ...(originalUrl ? { originalUrl } : {}), ...(thumb ? { thumbnail: thumb } : {}) });
  }
  discardRemovedThumbnails();
  onChange?.();
  // Drop orphaned thumbnail cache entries — localStorage thumbs whose id is no
  // longer in the registry (media removed in a past session). No expiry; presence
  // in the registry is the only liveness signal.
  pruneOrphanThumbs();
  // Generate thumbnails for entries that don't have one (e.g. first load on a new device)
  for (const entry of registry) {
    if (!entry.thumbnail && entry.url && !entry.url.startsWith("blob:") && entry.type !== "stream" && !isYouTubeUrl(entry.url)) {
      generateThumbnail(entry);
    }
  }
}

/** Remove a single entry's cached thumbnail from localStorage. */
function removeThumb(id: string) {
  try { localStorage.removeItem(THUMB_STORAGE_PREFIX + id); } catch { /* storage unavailable */ }
}

function cacheThumbnail(id: string, thumbnail: string) {
  try { localStorage.setItem(THUMB_STORAGE_PREFIX + id, thumbnail); } catch { /* storage full */ }
}

/**
 * Remove every `picodevil:thumb:*` localStorage key whose id isn't in the current
 * registry. These accumulate as media is removed across sessions; without this
 * they leak until the storage quota fills and thumbnails silently stop saving.
 */
export function pruneOrphanThumbs() {
  try {
    const live = new Set(registry.map(e => e.id));
    const stale: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key && key.startsWith(THUMB_STORAGE_PREFIX) && !live.has(key.slice(THUMB_STORAGE_PREFIX.length))) {
        stale.push(key);
      }
    }
    for (const key of stale) localStorage.removeItem(key);
  } catch { /* storage unavailable */ }
}

const VIDEO_EXTS = new Set(["mp4", "webm", "mov", "mkv", "avi", "ogv"]);

function guessType(url: string): "video" | "image" {
  if (isYouTubeUrl(url)) return "video";
  const ext = url.split(/[?#]/)[0].split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_EXTS.has(ext) ? "video" : "image";
}

/**
 * Classify a dropped/picked File as video or image. Prefers the OS-provided
 * MIME type, falling back to the filename extension when it's absent. Use this
 * instead of `guessType(url)` for files turned into blob: URLs — a blob URL
 * carries no extension, so `guessType` would mistype every dropped file as an
 * image.
 */
export function guessTypeFromFile(file: File): "video" | "image" {
  if (file.type.startsWith("video/")) return "video";
  if (file.type.startsWith("image/")) return "image";
  return guessType(file.name);
}

function deriveNameFromUrl(url: string): string {
  const id = youtubeVideoId(url);
  if (id) return id;
  const path = url.split(/[?#]/)[0];
  const filename = path.split("/").pop() ?? "media";
  const dotIndex = filename.lastIndexOf(".");
  return dotIndex > 0 ? filename.slice(0, dotIndex) : filename;
}

function uniqueName(base: string): string {
  if (!registry.some(e => e.name === base)) return base;
  let i = 2;
  while (registry.some(e => e.name === `${base}${i}`)) i++;
  return `${base}${i}`;
}

export function isYouTubeUrl(url: string): boolean {
  return youtubeVideoId(url) !== undefined;
}

function getEntryById(id: string): MediaEntry | undefined {
  return registry.find(e => e.id === id);
}

export function addMedia(
  url: string, name?: string, type?: "video" | "image", collection: MediaCollection = "videos", thumbnail?: string,
  originalFileName?: string,
): MediaEntry {
  const baseName = name ?? deriveNameFromUrl(url);
  const finalName = uniqueName(baseName);
  const entry: MediaEntry = {
    id: crypto.randomUUID(), name: finalName, url, type: type ?? guessType(url),
    ...(collection === "textures" ? { collection } : {}),
    ...(thumbnail ? { thumbnail } : {}),
    ...(originalFileName ? { originalFileName } : {}),
  };
  registry.push(entry);
  save();
  if (!thumbnail && !isYouTubeUrl(url)) generateThumbnail(entry);
  return entry;
}

export function duplicateVideo(entry: MediaEntry): MediaEntry | undefined {
  const index = registry.indexOf(entry);
  if (index < 0 || entry.type !== "video" || entry.collection === "textures" ||
      !entry.url || entry.uploading || entry.downloading) return;
  const { url, originalUrl, originalFileName, collection, duration, thumbnail, trim, unavailable } = entry;
  const copy: MediaEntry = {
    id: crypto.randomUUID(), name: uniqueName(`${entry.name}-copy`), type: "video",
    url, originalUrl, originalFileName, collection, duration, thumbnail, unavailable,
    trim: trim && { ...trim },
  };
  registry.splice(index + 1, 0, copy);
  if (thumbnail?.startsWith("data:")) cacheThumbnail(copy.id, thumbnail);
  save();
  if (!thumbnail && !unavailable && !isYouTubeUrl(url)) generateThumbnail(copy);
  return copy;
}

export function addStream(kind: "webcam" | "screen", name?: string, deviceId?: string, collection: MediaCollection = "videos"): MediaEntry {
  const baseName = name ?? kind;
  const finalName = uniqueName(baseName);
  const entry: MediaEntry = {
    id: crypto.randomUUID(), name: finalName, url: "", type: "stream",
    streamKind: kind, deviceId, ...(collection === "textures" ? { collection } : {}),
  };
  registry.push(entry);
  save();
  return entry;
}

export function removeMedia(name: string) {
  const i = registry.findIndex(e => e.name === name);
  if (i >= 0) {
    removeThumb(registry[i].id);
    registry.splice(i, 1);
    discardRemovedThumbnails();
  }
  save();
}

export function renameMedia(oldName: string, newName: string): string | null {
  const entry = registry.find(e => e.name === oldName);
  if (!entry) return null;
  if (oldName === newName) return newName;
  const finalName = uniqueName(newName);
  entry.name = finalName;
  save();
  return finalName;
}

/** Reorder: move `name` to sit immediately before `beforeName`, or to the end
 *  when `beforeName` is null/absent. Registry order is what both the videos list
 *  and the thumbnail grid render (and it persists via the URL state on save()),
 *  so a drag-reorder in either view goes through here. No-op if `name` is unknown
 *  or equals `beforeName`. @internal */
export function moveMediaBefore(name: string, beforeName: string | null) {
  if (name === beforeName) return;
  const from = registry.findIndex(e => e.name === name);
  if (from < 0) return;
  const [entry] = registry.splice(from, 1);
  const to = beforeName == null ? registry.length : registry.findIndex(e => e.name === beforeName);
  registry.splice(to < 0 ? registry.length : to, 0, entry);
  save();
}

export function updateUrl(name: string, url: string, type = guessType(url)) {
  const entry = registry.find(e => e.name === name);
  if (!entry) return;
  if (entry.url !== url) {
    youtubeDownloads.delete(entry);
    entry.originalUrl = undefined;
    entry.originalFileName = undefined;
    entry.trim = undefined;
    entry.downloading = undefined;
    entry.phase = undefined;
    entry.phasePercent = undefined;
    entry.error = undefined;
    removeThumb(entry.id);
  }
  entry.url = url;
  entry.duration = undefined;
  entry.unavailable = undefined;
  entry.type = type;
  entry.thumbnail = undefined;
  save();
  if (!isYouTubeUrl(url)) generateThumbnail(entry);
}

export function updateEntry(name: string, updates: Partial<MediaEntry>) {
  const entry = registry.find(e => e.name === name);
  if (!entry) return;
  Object.assign(entry, updates);
  save();
}

export function setVideoTrim(entry: MediaEntry, source: string, range: VideoTrim, duration = entry.duration) {
  if (!registry.includes(entry) || entry.type !== "video" || entry.url !== source) return;
  const trim = savedVideoTrim(range);
  const thumbnailChanged = entry.trim?.begin !== trim?.begin;
  const rangeChanged = thumbnailChanged || entry.trim?.end !== trim?.end;
  if (!rangeChanged && entry.duration === duration) return;
  if (rangeChanged) entry.trim = trim;
  entry.duration = duration;
  if (thumbnailChanged) {
    entry.thumbnail = undefined;
    removeThumb(entry.id);
    generateThumbnail(entry);
  }
  save();
}

export function mediaPlaybackDuration(entry: MediaEntry | undefined): number | undefined {
  return entry?.duration === undefined ? undefined : trimmedDuration(entry.duration, entry.trim);
}

/** Look up cached duration by media URL. Returns undefined if not yet known. @internal */
export function getDurationByUrl(url: string): number | undefined {
  return registry.find(e => e.url === url && e.duration != null)?.duration;
}

/** Update duration for entries sharing a URL when metadata loads in the pool. @internal */
export function setDurationByUrl(url: string, duration: number) {
  let changed = false;
  for (const entry of registry) {
    if (entry.url !== url || entry.duration) continue;
    entry.duration = duration;
    changed = true;
  }
  if (changed) save();
}

export function resolveMedia(name: string): MediaEntry | undefined {
  return registry.find(e => e.name === name);
}

export function resolveMediaId(id: string): MediaEntry | undefined {
  return registry.find(entry => entry.id === id);
}

export function getAllEntries(collection?: MediaCollection): MediaEntry[] {
  return collection ? registry.filter(entry => (entry.collection ?? "videos") === collection) : registry.slice();
}

export function isTexture(entry: MediaEntry) {
  return entry.collection === "textures" && entry.type === "image";
}

export function moveImagesToTextures(urls: ReadonlySet<string>) {
  let changed = false;
  for (const entry of registry) {
    if (entry.type !== "image" || isTexture(entry) || !urls.has(entry.url)) continue;
    entry.collection = "textures";
    changed = true;
  }
  if (changed) save();
}

export function mediaNodeDrop(entry: MediaEntry): NodeDrop {
  if (entry.type === "video" && !isTexture(entry)) return { kind: "video", data: { "clip-1": entry.id } };
  return { kind: isTexture(entry) ? "texture" : "media", data: { media: entry.id } };
}

export function exportAll(collection?: MediaCollection): string {
  return JSON.stringify(
    getAllEntries(collection).map(({ name, url, type, collection, originalUrl, originalFileName, trim }) => (
      { name, url, type, collection, originalUrl, originalFileName, trim }
    )),
    null,
    2
  );
}

export function importAll(json: string, collection?: MediaCollection) {
  const arr: MediaEntry[] = JSON.parse(json);
  for (const raw of arr) {
    if (raw.name && raw.url) {
      const name = uniqueName(raw.name);
      const id = raw.id && !getEntryById(raw.id) ? raw.id : crypto.randomUUID();
      const entry: MediaEntry = { ...raw, id, name, trim: raw.type === "video" ? savedVideoTrim(raw.trim) : undefined };
      if (collection) entry.collection = collection === "textures" ? collection : undefined;
      appendImportedMedia(entry);
    }
  }
  save();
}

function appendImportedMedia(entry: MediaEntry) {
  registry.push(entry);
  if (!entry.thumbnail && entry.url && !entry.url.startsWith("blob:") && entry.type !== "stream" && !isYouTubeUrl(entry.url)) {
    generateThumbnail(entry);
  }
}

export function importTabMedia(media: readonly UrlMediaEntry[]) {
  const byId = new Map<string, MediaEntry>();
  const byName = new Map<string, MediaEntry>();
  let changed = false;
  for (const raw of media) {
    const trim = raw.type === "video" ? savedVideoTrim(raw.trim) : undefined;
    const existing = getEntryById(raw.id);
    const matches = existing && existing.url === raw.url && existing.type === raw.type &&
      existing.collection === raw.collection && existing.streamKind === raw.streamKind &&
      existing.deviceId === raw.deviceId && existing.trim?.begin === trim?.begin && existing.trim?.end === trim?.end;
    const entry = matches ? existing : { ...raw, trim, id: existing ? crypto.randomUUID() : raw.id, name: uniqueName(raw.name) };
    if (entry !== existing) {
      appendImportedMedia(entry);
      changed = true;
    }
    byId.set(raw.id, entry);
    byName.set(raw.name, entry);
  }
  if (changed) save();
  return { byId, byName };
}

export type SourceItem = { name?: string; url: string; type?: MediaEntry["type"]; thumbnail?: string };

/**
 * Of a sources.json-shaped list, return the subset that isn't already present —
 * i.e. whose resolved URL doesn't match any existing entry. Also dedups within
 * the list itself. This is the single source of truth for "what would adding
 * this list actually bring in" — used both by `addFromServer` and by callers
 * deciding whether to even show an "add" affordance (e.g. the Defaults button).
 * @internal
 */
export function missingFromServer(items: SourceItem[], collection?: MediaCollection): SourceItem[] {
  const seen = new Set(getAllEntries(collection).map(e => resolveUrl(e.url)));
  const missing: SourceItem[] = [];
  for (const item of items) {
    if (!item?.url) continue;
    const resolved = resolveUrl(item.url);
    if (seen.has(resolved)) continue;
    seen.add(resolved); // dedup within the batch too
    missing.push(item);
  }
  return missing;
}

/**
 * Bulk-add entries fetched from a sources.json list (the server's `GET /list`
 * endpoint, or the static defaults bundle). Skips any whose resolved URL already
 * exists, so pressing an "add" button repeatedly is idempotent and won't
 * duplicate media already present (even if the user renamed it). List order is
 * preserved. Returns the number of new entries actually added.
 * @internal
 */
export function addFromServer(items: SourceItem[], collection?: MediaCollection): number {
  const missing = missingFromServer(items, collection);
  for (const item of missing) {
    const finalName = uniqueName(item.name || deriveNameFromUrl(item.url));
    const entry: MediaEntry = {
      id: crypto.randomUUID(),
      name: finalName,
      url: item.url,
      type: item.type ?? guessType(item.url),
      ...(collection === "textures" ? { collection } : {}),
    };
    if (item.thumbnail) {
      // Server pre-generated thumbnail. Resolve against the server URL now (same
      // treatment as video URLs) so bare /thumbs/… paths don't resolve to the
      // Vite dev server origin. CDN absolute URLs pass through unchanged.
      // No localStorage cache needed — the browser HTTP cache handles URL-based thumbnails.
      entry.thumbnail = resolveUrl(item.thumbnail);
    } else {
      generateThumbnail(entry);
    }
    registry.push(entry);
  }
  if (missing.length) save();
  return missing.length;
}

/**
 * Register a video by name.
 * If the URL is a YouTube link, the server will download it automatically.
 * Use the name with `video()` or `s()` after calling this.
 *
 * @param {string} name short identifier used in patterns
 * @param {string} url  video URL (MP4 or YouTube)
 * @param {VideoTrim} trim optional playback range as fractions of the original video
 * @example
 * loadVideo('cat', 'https://example.com/cat.mp4')
 * $: video('cat')
 * @example
 * loadVideo('yt', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ')
 * $: s('yt')
 */
export function loadVideo(name: string, url: string, trim?: VideoTrim): void {
  const existing = resolveMedia(name);
  if (existing?.url === url && existing.type === "video") {
    if (trim) setVideoTrim(existing, url, trim);
    return;
  }
  if (existing) updateUrl(name, url, "video");
  const entry = existing ?? addMedia(url, name, "video");
  if (trim) setVideoTrim(entry, url, trim);
  if (isYouTubeUrl(url)) {
    downloadYouTube(name);
  }
}

/**
 * Register an image by name. Idempotent — no-op if name+url already match.
 * Use the name with `image()` or `s()` after calling this.
 *
 * @param {string} name short identifier used in patterns
 * @param {string} url  image URL (PNG, JPEG, GIF, etc.)
 * @example
 * loadImage('logo', 'https://example.com/logo.png')
 * $: image('logo')
 */
export function loadImage(name: string, url: string): void {
  const existing = resolveMedia(name);
  if (existing) {
    if (existing.url === url && existing.type === "image") return;
    updateUrl(name, url);
    updateEntry(name, { type: "image" });
  } else {
    addMedia(url, name);
    updateEntry(name, { type: "image" });
  }
}

export function clearAll(collection?: MediaCollection) {
  for (let i = registry.length - 1; i >= 0; i--) {
    const entry = registry[i];
    if (collection && (entry.collection ?? "videos") !== collection) continue;
    removeThumb(entry.id);
    registry.splice(i, 1);
  }
  discardRemovedThumbnails();
  save();
}

export function setOnChange(cb: (() => void) | null) {
  onChange = cb;
}

/** Add an additional listener that is called alongside the primary onChange. @internal */
export function addOnChange(cb: () => void) {
  extraListeners.add(cb);
  return () => extraListeners.delete(cb); // returns an unsubscribe fn
}

type ReadyResponse = {
  ready: boolean;
  error?: string;
  phase?: "download" | "transcode";
  percent?: number;
};

/**
 * Poll /ready/<stem> until the server reports done or errored.
 * `flag` is the in-progress entry field to clear on completion ("uploading" for
 * uploads, "downloading" for YouTube). YouTube downloads also carry live
 * { phase, percent } which we surface on the entry for the progress UI; uploads
 * omit those. `rawError` uses the server's error string verbatim (download) vs
 * prefixing "Transcode failed:" (upload).
 */
function pollTranscodeReady(
  entryId: string,
  stem: string,
  serverBase: string,
  { flag = "uploading", rawError = false, interval = 2000, expectedUrl }:
    { flag?: "uploading" | "downloading"; rawError?: boolean; interval?: number; expectedUrl?: string } = {},
) {
  // Give up after enough consecutive failures that the server is clearly gone,
  // so a server that dies mid-job doesn't leave the row spinning forever (B6).
  // ~20 misses (e.g. 16s at the upload interval, 40s at downloads) is generous.
  const MAX_CONSECUTIVE_FAILURES = 20;
  let failures = 0;
  const timer = setInterval(async () => {
    const isCurrent = (entry?: MediaEntry): entry is MediaEntry =>
      !!entry && (expectedUrl === undefined || (entry.url === expectedUrl && !!entry.downloading));
    if (!isCurrent(getEntryById(entryId))) { clearInterval(timer); return; }
    try {
      const res = await fetch(`${serverBase}/ready/${encodeURIComponent(stem)}`);
      const data = await res.json() as ReadyResponse;
      failures = 0; // a successful poll resets the counter
      const current = getEntryById(entryId);
      if (!isCurrent(current)) { clearInterval(timer); return; }
      if (data.ready || data.error) {
        clearInterval(timer);
        current[flag] = false;
        current.phase = undefined;
        current.phasePercent = undefined;
        if (data.error) current.error = rawError ? data.error : `Transcode failed: ${data.error}`;
        else generateThumbnail(current);
        save();
      } else if (data.phase) {
        // Still in progress — surface phase/percent so the row can show a bar.
        current.phase = data.phase;
        current.phasePercent = data.percent;
        save();
      }
    } catch {
      // Server not reachable — tolerate transient blips, but give up if it stays
      // unreachable so the spinner resolves into an error instead of hanging.
      if (++failures >= MAX_CONSECUTIVE_FAILURES) {
        clearInterval(timer);
        const current = getEntryById(entryId);
        if (isCurrent(current)) {
          current[flag] = false;
          current.phase = undefined;
          current.phasePercent = undefined;
          current.error = "Lost contact with the server";
          save();
        }
      }
    }
  }, interval);
}

/** Upload a local file to the server, re-encode as I-frame-only MP4, then update the entry URL. @internal */
export function uploadToServer(name: string, file: File, serverBase?: string): Promise<void> {
  serverBase = serverBase ?? getServerUrl() ?? "";
  return new Promise((resolve, reject) => {
    const entry = registry.find(e => e.name === name);
    if (!entry) return reject(new Error(`Entry not found: ${name}`));
    const { id } = entry;
    entry.originalFileName ??= file.name;

    // The server caps the upload body (default 1 GiB) and would 413 anyway, so
    // reject up front rather than push a doomed multi-hundred-MB transfer. The
    // entry keeps its local blob URL — playable this session, just not persisted.
    if (file.size > MAX_UPLOAD_BYTES) {
      const limitGb = (MAX_UPLOAD_BYTES / (1024 * 1024 * 1024)).toFixed(0);
      entry.uploading = false;
      entry.uploadProgress = undefined;
      entry.pendingFile = undefined;
      entry.error = `Too large to upload (max ${limitGb} GB) — using local copy only`;
      save();
      return reject(new Error(entry.error));
    }

    entry.uploading = true;
    entry.uploadProgress = 0;
    entry.error = undefined;
    entry.pendingFile = file;
    save();

    const safeName = name.replace(/[^a-zA-Z0-9_.-]/g, '_');
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${serverBase}/upload?name=${encodeURIComponent(safeName)}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');

    xhr.upload.onprogress = (e) => {
      const current = getEntryById(id);
      if (!current) return;
      current.uploadProgress = e.lengthComputable ? e.loaded / e.total : undefined;
      save();
    };

    xhr.onload = () => {
      const current = getEntryById(id);
      if (!current) return resolve();
      if (xhr.status >= 200 && xhr.status < 300) {
        const data = JSON.parse(xhr.responseText);
        const oldUrl = current.url;
        current.url = data.url;
        // Duplicates may still be playing from the local file after this entry switches to the server.
        if (oldUrl.startsWith('blob:')) blobsPendingRevocation.add(oldUrl);
        current.type = 'video';
        current.uploadProgress = undefined;
        current.pendingFile = undefined;
        if (data.ready) {
          current.uploading = false;
          save();
          generateThumbnail(current);
        } else {
          // Transcoding in progress — keep the indicator visible and poll for completion
          save();
          const stem = data.url.split('/').pop()?.replace(/\.mp4$/, '') ?? '';
          pollTranscodeReady(id, stem, serverBase, { flag: "uploading" });
        }
        resolve();
      } else {
        current.uploading = false;
        current.uploadProgress = undefined;
        current.error = `Upload failed: ${xhr.status}`;
        save();
        reject(new Error(current.error));
      }
    };

    const fail = () => {
      const current = getEntryById(id);
      if (current) {
        current.uploading = false;
        current.uploadProgress = undefined;
        current.error = 'Upload failed';
        save();
      }
      reject(new Error('Upload failed'));
    };
    xhr.onerror = fail;
    xhr.onabort = fail;

    xhr.send(file);
  });
}

async function downloadLocalWebYouTube(videoId: string): Promise<string> {
  const res = await fetch(`/__nodesdevil/youtube/${videoId}`, {
    method: "POST",
    headers: { "X-NodesDevil-Import": "youtube" },
  });
  const data = await res.json() as { url?: string; error?: string };
  if (!res.ok || !data.url) throw new Error(data.error ?? `YouTube import failed (HTTP ${res.status})`);
  return data.url;
}

/** Downloads a YouTube video and replaces the source with its playable media URL. */
export async function downloadYouTube(name: string, serverBase?: string) {
  const entry = registry.find(e => e.name === name);
  if (!entry || entry.downloading) return;
  const { id, url: source } = entry;
  const job = {};
  const currentEntry = () => {
    const current = getEntryById(id);
    if (current === entry && current.url === source && youtubeDownloads.get(entry) === job) return current;
  };
  const ytUrl = entry.originalUrl && isYouTubeUrl(entry.originalUrl) ? entry.originalUrl : entry.url;
  const videoId = youtubeVideoId(ytUrl);
  if (!videoId) return;
  const useDesktop = serverBase === undefined && isDesktop;
  const useLocalWeb = serverBase === undefined && !useDesktop && !getConfiguredServerUrl() &&
    typeof __NODESDEVIL_LOCAL_YOUTUBE__ !== "undefined" && __NODESDEVIL_LOCAL_YOUTUBE__;
  serverBase ??= getServerUrl() ?? undefined;
  youtubeDownloads.set(entry, job);
  entry.downloading = true;
  entry.error = undefined;
  entry.phase = "download";
  entry.phasePercent = undefined;
  save();
  try {
    let data: { url: string; ready: boolean };
    if (useDesktop) {
      data = { url: await downloadDesktopYouTube(videoId), ready: true };
    } else if (useLocalWeb) {
      data = { url: await downloadLocalWebYouTube(videoId), ready: true };
    } else {
      if (!serverBase) throw new Error("Connect a media server in Server settings to import YouTube videos.");
      const link = `https://www.youtube.com/watch?v=${videoId}`;
      const res = await fetch(`${serverBase}/download?v=${encodeURIComponent(link)}`);
      if (!res.ok) throw new Error(`Media server returned HTTP ${res.status}`);
      data = await res.json();
      if (typeof data?.url !== "string" || !data.url) throw new Error("Media server returned no video URL");
    }
    const current = currentEntry();
    if (!current) return;
    current.originalUrl = ytUrl;
    current.url = data.url;
    current.type = "video";
    current.unavailable = undefined;
    if (data.ready) {
      // Cache hit — server already had the transcoded file.
      current.downloading = false;
      current.phase = undefined;
      current.phasePercent = undefined;
      save();
      generateThumbnail(current);
    } else if (serverBase) {
      // Download+transcode runs on the server; poll /ready for { phase, percent }.
      save();
      const stem = data.url.split('/').pop()?.replace(/\.mp4$/, '') ?? '';
      pollTranscodeReady(id, stem, serverBase, { flag: "downloading", rawError: true, interval: 800, expectedUrl: data.url });
    }
  } catch (error) {
    const current = currentEntry();
    if (!current) return;
    current.downloading = false;
    current.phase = undefined;
    current.phasePercent = undefined;
    current.error = error instanceof Error ? error.message : String(error);
    save();
  } finally {
    if (youtubeDownloads.get(entry) === job) youtubeDownloads.delete(entry);
  }
}

// Longest edge of a captured thumb. The thumbs tab shows 120×90 cells, so 320
// keeps a 16:9 clip's short edge at 180px = 2× the cell (retina-sharp) after
// object-fit:cover crops it; the 40×30 videos-tab thumb just downscales it.
// Already-cached thumbs keep their old size until cleared — see the cache-bust
// snippet, or bump THUMB_STORAGE_PREFIX to force everyone to regenerate.
const THUMB_MAX = 320;

/** Fit (srcW×srcH) into a max-longest-edge box, preserving aspect, never
 *  upscaling. Falls back to 4:3 when the intrinsic size isn't known yet (0). */
export function thumbSize(srcW: number, srcH: number, max = THUMB_MAX): { w: number; h: number } {
  const sw = srcW > 0 ? srcW : max;
  const sh = srcH > 0 ? srcH : Math.round((max * 3) / 4);
  const scale = Math.min(1, max / Math.max(sw, sh));
  return { w: Math.max(1, Math.round(sw * scale)), h: Math.max(1, Math.round(sh * scale)) };
}

function captureThumbnail(source: HTMLVideoElement | HTMLImageElement, entry: MediaEntry) {
  try {
    // Preserve the source aspect ratio. The sidebar handles thumbnail fitting.
    const iw = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
    const ih = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
    const { w, h } = thumbSize(iw, ih);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(source, 0, 0, w, h);
    const format = entry.collection === "textures" && entry.type === "image" ? "image/webp" : "image/jpeg";
    const dataUrl = canvas.toDataURL(format, 0.72);
    entry.thumbnail = dataUrl;
    // Decoded a frame → it's playable; clear any stale unavailable flag.
    if (entry.unavailable) entry.unavailable = false;
    // Persist thumbnail separately by ID — registry state lives in the URL, not localStorage.
    cacheThumbnail(entry.id, dataUrl);
    save();
  } catch { /* tainted canvas or other failure, skip */ }
}

// Queue to avoid creating too many video elements at once
let thumbQueue: MediaEntry[] = [];
let activeThumbnail: { entry: MediaEntry; cancel: () => void } | undefined;

function discardRemovedThumbnails() {
  thumbQueue = thumbQueue.filter(entry => registry.includes(entry));
  if (activeThumbnail && !registry.includes(activeThumbnail.entry)) activeThumbnail.cancel();
}

function generateThumbnail(entry: MediaEntry) {
  if (!thumbQueue.includes(entry)) thumbQueue.push(entry);
  processThumbQueue();
}

function processThumbQueue() {
  if (activeThumbnail || thumbQueue.length === 0) return;
  const entry = thumbQueue.shift()!;
  const { url, type } = entry;
  const start = entry.trim?.begin;
  const isCurrent = () => entry.url === url && entry.type === type && entry.trim?.begin === start;
  const resolved = resolveUrl(url);
  const isCrossOrigin = resolved.startsWith("http");
  const controller = new AbortController();
  const options = { signal: controller.signal };
  let releaseSource = () => {};
  const timeout = setTimeout(done, 5000);
  activeThumbnail = { entry, cancel: done };

  function done() {
    if (controller.signal.aborted) return;
    controller.abort();
    clearTimeout(timeout);
    releaseSource();
    activeThumbnail = undefined;
    processThumbQueue();
  }

  if (type === "video") {
    const vid = document.createElement("video");
    if (isCrossOrigin) vid.crossOrigin = "anonymous";
    vid.muted = true;
    vid.playsInline = true; // iOS Safari won't decode/seek a frame inline without this
    vid.preload = "metadata";

    releaseSource = () => {
      vid.removeAttribute("src");
      vid.load();
    };

    vid.addEventListener("loadeddata", () => {
      if (!isCurrent()) return done();
      if (isFinite(vid.duration) && vid.duration > 0 && !entry.duration) {
        entry.duration = vid.duration;
        save();
      }
      const time = start === undefined ? Math.min(1, vid.duration * 0.1) : start * vid.duration;
      if (time === vid.currentTime) {
        captureThumbnail(vid, entry);
        done();
      } else vid.currentTime = time;
    }, { ...options, once: true });
    vid.addEventListener("seeked", () => {
      if (isCurrent()) captureThumbnail(vid, entry);
      done();
    }, options);
    vid.addEventListener("error", () => {
      // The browser couldn't decode a single frame — it won't play either
      // (unsupported codec like 10-bit HEVC, corrupt file, or dead URL). Flag it.
      if (isCurrent() && !entry.unavailable) { entry.unavailable = true; save(); }
      done();
    }, options);
    vid.src = resolved;
  } else {
    const img = new Image();
    if (isCrossOrigin) img.crossOrigin = "anonymous";
    releaseSource = () => img.removeAttribute("src");
    img.addEventListener("load", () => {
      if (isCurrent()) captureThumbnail(img, entry);
      done();
    }, options);
    img.addEventListener("error", () => {
      if (isCurrent() && !entry.unavailable) { entry.unavailable = true; save(); }
      done();
    }, options);
    img.src = resolved;
  }
}
