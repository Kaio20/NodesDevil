type DesktopCore = {
  invoke<T>(command: string, args?: Record<string, unknown> | ArrayBuffer, options?: { headers: Record<string, string> }): Promise<T>;
  convertFileSrc(path: string): string;
};

const core = typeof window === "undefined" ? undefined
  : (window as Window & { __TAURI__?: { core: DesktopCore } }).__TAURI__?.core;
export { core as desktopCore };
const prefix = "local-media:";
const mediaKey = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[a-z0-9]{1,6}$/;
const chunkSize = 1024 * 1024;
let libraryRoot: string | undefined;
const prepared = new Set<string>();

export const isDesktop = core !== undefined;

export async function initializeDesktopMedia() {
  if (!core) return;
  const library = await core.invoke<{ root: string; prepared: string[] }>("media_library");
  libraryRoot = library.root;
  for (const key of library.prepared) prepared.add(key);
}

function parseManagedUrl(url: string) {
  if (!url.startsWith(prefix)) return;
  const path = url.slice(prefix.length);
  const prefersPrepared = path.startsWith("prepared/");
  const key = prefersPrepared ? path.slice("prepared/".length) : path;
  if (mediaKey.test(key)) return { key, prefersPrepared };
}

export function resolveManagedMedia(url: string) {
  const media = parseManagedUrl(url);
  if (!core || !libraryRoot || !media) return url;
  const { key, prefersPrepared } = media;
  const location = prefersPrepared && prepared.has(key) ? `prepared/${key}.mp4` : `library/${key}`;
  return core.convertFileSrc(`${libraryRoot}/${location}`);
}

export function canPrepareMedia(url: string) {
  const media = parseManagedUrl(url);
  return !!(core && media && (!media.prefersPrepared || !prepared.has(media.key)));
}

async function stageMedia(file: File, signal?: AbortSignal) {
  if (!core) throw new Error("Media library is only available in the desktop app");
  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  const key = await core.invoke<string>("begin_media_import", { extension });
  try {
    for (let offset = 0; offset < file.size; offset += chunkSize) {
      signal?.throwIfAborted();
      const chunk = await file.slice(offset, offset + chunkSize).arrayBuffer();
      await core.invoke("write_media_chunk", chunk, {
        headers: { "x-media-key": key, "x-media-offset": String(offset) },
      });
    }
    signal?.throwIfAborted();
    return { key, size: file.size };
  } catch (error) {
    await core.invoke("cancel_media_import", { key }).catch(() => undefined);
    throw error;
  }
}

export async function copyMediaToLibrary(file: File, signal: AbortSignal) {
  const { key, size } = await stageMedia(file, signal);
  try {
    await core!.invoke("finish_media_import", { key, size });
    return prefix + key;
  } catch (error) {
    await core!.invoke("cancel_media_import", { key }).catch(() => undefined);
    throw error;
  }
}

export async function importDesktopTabMedia(files: AsyncIterable<File>) {
  const staged: { key: string; size: number }[] = [];
  try {
    for await (const file of files) staged.push(await stageMedia(file));
    if (staged.length) await core!.invoke("finish_tab_media_import", { files: staged });
    return staged.map(({ key }) => prefix + key);
  } catch (error) {
    await Promise.all(staged.map(({ key }) => core!.invoke("cancel_media_import", { key }).catch(() => undefined)));
    throw error;
  }
}

export async function prepareDesktopMedia(url: string) {
  const media = parseManagedUrl(url);
  if (!core || !media) throw new Error("Choose a video from the local media library");
  const encoder = await core.invoke<"nvenc" | "cpu" | null>("prepare_media", { key: media.key });
  prepared.add(media.key);
  return { url: `${prefix}prepared/${media.key}`, encoder };
}

export async function downloadDesktopYouTube(videoId: string): Promise<string> {
  if (!core) throw new Error("YouTube import is only available in the desktop app");
  const key = await core.invoke<string>("download_youtube", { videoId });
  return prefix + key;
}

export async function cancelDesktopPreparation(url: string) {
  const media = parseManagedUrl(url);
  if (core && media) await core.invoke("cancel_media_preparation", { key: media.key });
}
