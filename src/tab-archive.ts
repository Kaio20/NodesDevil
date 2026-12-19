import { mini2ast, type MiniAst } from "@strudel/mini";
import type { FileEntry, Reader } from "@zip.js/zip.js";
import { getAllEntries, importTabMedia, type MediaEntry } from "./media-registry";
import { listInputCount, listInputId, VIDEO_TEST_CARD, type Graph } from "./node-graph";
import { parseProject, restoreDocument, type NodeDocument } from "./node-session";
import { resolveUrl } from "./server-config";
import { storeTabMedia } from "./tab-media-store";
import { catalogTexture } from "./texture-library";
import { persistableMediaEntry, type UrlMediaEntry } from "./url-state";

const manifestPath = "tab.json";
const assetPrefix = "tab-asset:";
const maxManifestSize = 16 * 1024 * 1024;
const assetPath = /^assets\/[1-9][0-9]*\.[a-z0-9]{1,6}$/;
const storedExtensions = /^(mp4|m4v|mov|webm|mkv|avi|ogv|mpg|mpeg|wmv|ts|m2ts|mts|3gp|flv|vob|mxf|png|apng|jpe?g|gif|webp|avif|ico|heic|heif|jxl)$/;

type TabManifest = NodeDocument & {
  format: "nodesdevil-tab";
  version: 1;
  media: UrlMediaEntry[];
  assets: Record<string, string>;
};

function mapPatternNames(pattern: string, change: (name: string) => string) {
  let ast: MiniAst;
  try { ast = mini2ast(`"${pattern}"`); }
  catch { return pattern; }
  const replacements: { start: number; end: number; name: string }[] = [];
  function visit(node: MiniAst) {
    if (node.type_ === "pattern") node.source_.forEach(visit);
    else if (node.type_ === "element") visit(node.source_);
    else if (node.type_ === "atom") {
      const [name] = node.source_.split(":");
      const offset = node.location_.start.offset - 1;
      const end = node.location_.end.offset - 1;
      const start = offset + pattern.slice(offset, end).indexOf(node.source_);
      const replacement = change(name);
      if (replacement !== name) replacements.push({ start, end: start + name.length, name: replacement });
    }
  }
  visit(ast);
  return replacements.sort((a, b) => b.start - a.start).reduce(
    (source, { start, end, name }) => source.slice(0, start) + name + source.slice(end), pattern,
  );
}

function mapSources(graph: Graph, byId: (id: string, texture: boolean) => string,
  byClip: (value: string) => string, byName: (name: string) => string): Graph {
  return { ...graph, nodes: graph.nodes.map(node => {
    const { kind, data } = node;
    if ((kind === "texture" || kind === "media") && typeof data.media === "string" && data.media !== VIDEO_TEST_CARD) {
      return { ...node, data: { ...data, media: byId(data.media, kind === "texture") } };
    }
    if (kind === "video") {
      const next = { ...data };
      for (let index = 0; index < listInputCount(node); index++) {
        const input = listInputId("video", index);
        if (typeof data[input] === "string" && data[input].trim()) next[input] = byClip(data[input]);
      }
      return { ...node, data: next };
    }
    if (kind === "screen" && typeof data.pattern === "string") {
      return { ...node, data: { ...data, pattern: mapPatternNames(data.pattern, byName) } };
    }
    return node;
  }) };
}

function shouldPack(url: string, hasLocalFile: boolean) {
  return /^(blob:|data:|file:|local-media:|local-texture:|tab-media:|\/__nodesdevil\/youtube\/)/i.test(url)
    || (hasLocalFile && !url.startsWith("/textures/") && !catalogTexture(url));
}

function assetExtension(url: string, entry: UrlMediaEntry, mime: string) {
  const hint = url.startsWith("blob:") || url.startsWith("data:") ? "" : url;
  const from = (value: string) => /\.([a-z0-9]{1,6})$/i.exec(value.split(/[?#]/)[0])?.[1].toLowerCase();
  const subtype = /^(?:image|video)\/(?:x-)?([a-z0-9]+)(?:[+;]|$)/i.exec(mime)?.[1].toLowerCase();
  const fromMime = subtype === "quicktime" ? "mov" : subtype && subtype.length <= 6 ? subtype : undefined;
  return from(hint) ?? fromMime ?? from(entry.originalFileName ?? "") ?? "bin";
}

export function prepareTabArchive({ draft, view }: NodeDocument) {
  const media = getAllEntries();
  const byId = new Map(media.map(entry => [entry.id, entry]));
  const byName = new Map(media.map(entry => [entry.name, entry]));
  const selected = new Map<string, UrlMediaEntry>();
  function include(entry: MediaEntry) {
    if (selected.has(entry.id)) return;
    const persisted = persistableMediaEntry(entry);
    if (persisted.thumbnail?.startsWith("blob:")) delete persisted.thumbnail;
    if (persisted.type === "stream") delete persisted.deviceId;
    selected.set(entry.id, persisted);
  }
  const graph = mapSources(draft, (id, texture) => {
    const entry = byId.get(id) ?? (texture ? catalogTexture(id) : undefined);
    if (entry) {
      include(byId.has(id) ? entry : { ...entry, collection: "textures" });
    }
    return id;
  }, value => {
    const name = value.trim();
    const entry = byId.get(name) ?? byName.get(name);
    if (entry) {
      include(entry);
      return entry.id;
    }
    if (shouldPack(name, false)) {
      const id = crypto.randomUUID();
      include({ id, name: "Video", url: name, type: "video" });
      return id;
    }
    return value;
  }, name => {
    const entry = byName.get(name);
    if (entry) include(entry);
    return name;
  });
  const document = structuredClone({ draft: graph, view });

  return async (stream: WritableStream) => {
    const { BlobReader, TextReader, ZipWriter } = await import("@zip.js/zip.js");
    const writer = new ZipWriter(stream, { useWebWorkers: false });
    const assets: Record<string, string> = {};
    const packed = new Map<string, string>();
    const archived: UrlMediaEntry[] = [];
    for (const entry of selected.values()) {
      if (entry.type === "stream" || !shouldPack(entry.url, !!entry.originalFileName)) {
        archived.push(entry);
        continue;
      }
      const source = resolveUrl(entry.url);
      let path = packed.get(source);
      if (!path) {
        let blob: Blob;
        try {
          const response = await fetch(source);
          if (!response.ok) throw new Error(String(response.status));
          blob = await response.blob();
          if (!blob.size) throw new Error("Empty file");
        } catch {
          throw new Error(`The asset “${entry.name}” could not be read.`);
        }
        const ext = assetExtension(source, entry, blob.type);
        path = `assets/${packed.size + 1}.${ext}`;
        await writer.add(path, new BlobReader(blob), { level: storedExtensions.test(ext) ? 0 : 6 });
        assets[path] = blob.type;
        packed.set(source, path);
      }
      const { thumbnail, originalUrl, ...media } = entry;
      archived.push({ ...media, url: assetPrefix + path,
        ...(originalUrl && /^https?:\/\//i.test(originalUrl) && { originalUrl }),
      });
    }
    const manifest: TabManifest = { format: "nodesdevil-tab", version: 1, ...document, media: archived, assets };
    const json = JSON.stringify(manifest);
    if (new TextEncoder().encode(json).length > maxManifestSize) throw new Error("The tab metadata is too large.");
    await writer.add(manifestPath, new TextReader(json));
    await writer.close();
  };
}

function validMedia(value: UrlMediaEntry | undefined): value is UrlMediaEntry {
  return !!value && typeof value.id === "string" && !!value.id && typeof value.name === "string" &&
    typeof value.url === "string" && ["image", "video", "stream"].includes(value.type) &&
    (value.type === "stream" || !!value.url) &&
    [value.originalUrl, value.originalFileName, value.thumbnail, value.deviceId].every(item => item === undefined || typeof item === "string") &&
    (value.collection === undefined || value.collection === "textures" || value.collection === "videos") &&
    (value.streamKind === undefined || value.streamKind === "webcam" || value.streamKind === "screen") &&
    (value.duration === undefined || (Number.isFinite(value.duration) && value.duration >= 0));
}

async function readArchive(reader: Reader<unknown>): Promise<NodeDocument & { media: UrlMediaEntry[] }> {
  const { BlobWriter, TextWriter, ZipReader } = await import("@zip.js/zip.js");
  const zip = new ZipReader(reader, { useWebWorkers: false });
  try {
    const entries = new Map<string, FileEntry>();
    for (const entry of await zip.getEntries()) {
      if (entry.directory || (entry.filename !== manifestPath && !assetPath.test(entry.filename))) continue;
      if (entries.has(entry.filename)) throw new Error(`The archive contains duplicate entries for “${entry.filename}”.`);
      entries.set(entry.filename, entry);
    }
    const header = entries.get(manifestPath);
    if (!header || header.uncompressedSize > maxManifestSize) throw new Error("The ZIP has no valid NodesDevil tab manifest.");
    const manifest = JSON.parse(await header.getData(new TextWriter(), { checkSignature: true })) as TabManifest | null;
    if (manifest?.format !== "nodesdevil-tab" || manifest.version !== 1 || !Array.isArray(manifest.media) ||
        !manifest.media.every(validMedia) || new Set(manifest.media.map(entry => entry.id)).size !== manifest.media.length ||
        !manifest.assets || typeof manifest.assets !== "object" || Array.isArray(manifest.assets)) {
      throw new Error("The ZIP has no valid NodesDevil tab manifest.");
    }
    const document = restoreDocument(manifest);
    if (!document) throw new Error("The ZIP has no valid node graph.");
    const paths = [...new Set(manifest.media.filter(entry => entry.url.startsWith(assetPrefix))
      .map(entry => entry.url.slice(assetPrefix.length)))];
    for (const path of paths) {
      const entry = entries.get(path);
      if (!assetPath.test(path) || typeof manifest.assets[path] !== "string" ||
          !entry || entry.encrypted || !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize <= 0) {
        throw new Error(`The tab archive contains a missing or invalid asset (${path}).`);
      }
    }
    const types = manifest.assets;
    async function* unpack() {
      for (const path of paths) {
        const type = types[path];
        const blob = await entries.get(path)!.getData(new BlobWriter(type), { checkSignature: true });
        yield new File([blob], path.slice("assets/".length), { type });
      }
    }
    const urls = await storeTabMedia(unpack());
    const mapping = new Map(paths.map((path, index) => [assetPrefix + path, urls[index]]));
    const media = manifest.media.map(entry => persistableMediaEntry({ ...entry, url: mapping.get(entry.url) ?? entry.url }));
    return { ...document, media };
  } finally {
    await zip.close();
  }
}

export async function readTab({ name, reader }: { name: string; reader: Reader<unknown> }) {
  let tab: NodeDocument & { media: UrlMediaEntry[] };
  if (/\.txt$/i.test(name)) {
    await reader.init?.();
    if (reader.size > maxManifestSize) throw new Error("The legacy project file is too large.");
    const legacy = parseProject(new TextDecoder().decode(await reader.readUint8Array(0, reader.size)));
    if (!legacy) throw new Error("The file is not a valid NodesDevil project.");
    tab = { ...legacy, media: legacy.media.filter(validMedia).map(persistableMediaEntry) };
  } else {
    tab = await readArchive(reader);
  }
  const { byId, byName } = importTabMedia(tab.media);
  const draft = mapSources(tab.draft, id => byId.get(id)?.id ?? id,
    value => (byId.get(value.trim()) ?? byName.get(value.trim()))?.id ?? value,
    name => byName.get(name)?.name ?? name);
  return { draft, view: tab.view };
}
