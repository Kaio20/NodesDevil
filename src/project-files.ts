import type { Reader } from "@zip.js/zip.js";
import { desktopCore } from "./desktop-media";

type TabFile = { name: string; reader: Reader<unknown>; close?: () => Promise<void> };
type NativeTabFile = { name: string; rid: number; size: number };
type SaveFilePicker = (options: {
  suggestedName: string;
  excludeAcceptAllOption: boolean;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

const zipType = "application/zip";
const chunkSize = 1024 * 1024;

export async function saveTabFile(name: string, write: (stream: WritableStream) => Promise<void>) {
  const filename = `${name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "") || "Tab"}.zip`;
  const core = desktopCore;
  if (core) {
    const file = await core.invoke<NativeTabFile | null>("begin_tab_save", { name: filename });
    if (!file) return null;
    const stream = new WritableStream<Uint8Array>({
      async write(bytes) {
        for (let start = 0; start < bytes.byteLength; start += chunkSize) {
          const chunk = bytes.slice(start, start + chunkSize);
          await core.invoke("write_tab_chunk", chunk.buffer, { headers: { "x-tab-file": String(file.rid) } });
        }
      },
    });
    try {
      await write(stream);
      await core.invoke("finish_tab_save", { rid: file.rid });
      return file.name;
    } catch (error) {
      await core.invoke("close_tab_file", { rid: file.rid }).catch(() => undefined);
      throw error;
    }
  }

  const picker = (window as Window & { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  if (picker) {
    let file: FileSystemFileHandle;
    try {
      file = await picker.call(window, {
        suggestedName: filename,
        excludeAcceptAllOption: true,
        types: [{ description: "NodesDevil tab", accept: { [zipType]: [".zip"] } }],
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return null;
      throw error;
    }
    if (!/\.zip$/i.test(file.name)) throw new Error("Choose a tab file with a .zip extension.");
    const stream = await file.createWritable();
    try {
      await write(stream);
      return file.name;
    } catch (error) {
      await stream.abort().catch(() => undefined);
      throw error;
    }
  }

  const { BlobWriter } = await import("@zip.js/zip.js");
  const destination = new BlobWriter(zipType);
  try { await write(destination.writable); }
  catch (error) {
    await destination.writable.abort().catch(() => undefined);
    throw error;
  }
  const url = URL.createObjectURL(await destination.getData());
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}

export async function openTabFile(): Promise<TabFile | null> {
  const core = desktopCore;
  if (core) {
    const { Reader } = await import("@zip.js/zip.js");
    const file = await core.invoke<NativeTabFile | null>("open_tab_file");
    if (!file) return null;
    const { rid, name, size } = file;
    const reader = new class extends Reader<NativeTabFile> {
      override size = size;

      override async readUint8Array(offset: number, length: number) {
        const bytes = new Uint8Array(Math.max(0, Math.min(length, this.size - offset)));
        for (let start = 0; start < bytes.length; start += chunkSize) {
          const chunk = await core.invoke<ArrayBuffer>("read_tab_chunk", {
            rid, offset: offset + start, length: Math.min(chunkSize, bytes.length - start),
          });
          bytes.set(new Uint8Array(chunk), start);
        }
        return bytes;
      }
    }(file);
    return {
      name,
      reader,
      close: () => core.invoke("close_tab_file", { rid }),
    };
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".zip,.txt";
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      if (!/\.(zip|txt)$/i.test(file.name)) return reject(new Error("Choose a .zip or .txt tab file."));
      try {
        const { BlobReader } = await import("@zip.js/zip.js");
        resolve({ name: file.name, reader: new BlobReader(file) });
      } catch (error) { reject(error); }
    }, { once: true });
    input.click();
  });
}
