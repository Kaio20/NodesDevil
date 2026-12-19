import { desktopCore } from "./desktop-media";

type ProjectFile = { name: string; text: string };
type SaveFilePicker = (options: {
  suggestedName: string;
  excludeAcceptAllOption: boolean;
  types: { description: string; accept: Record<string, string[]> }[];
}) => Promise<FileSystemFileHandle>;

export async function saveProjectFile(name: string, text: string) {
  const filename = `${name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/, "") || "Project"}.txt`;
  if (desktopCore) return desktopCore.invoke<string | null>("save_project", { name: filename, text });
  const picker = (window as Window & { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  try {
    if (picker) {
      const file = await picker.call(window, {
        suggestedName: filename,
        excludeAcceptAllOption: true,
        types: [{ description: "NodesDevil project", accept: { "text/plain": [".txt"] } }],
      });
      if (!/\.txt$/i.test(file.name)) throw new Error("Choose a project file with a .txt extension.");
      const writable = await file.createWritable();
      await writable.write(text);
      await writable.close();
      return file.name;
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return null;
}

export function openProjectFile(): Promise<ProjectFile | null> {
  if (desktopCore) return desktopCore.invoke<ProjectFile | null>("open_project");
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".txt";
    input.addEventListener("cancel", () => resolve(null), { once: true });
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      try {
        if (!/\.txt$/i.test(file.name)) throw new Error("Choose a project file with a .txt extension.");
        resolve({ name: file.name, text: await file.text() });
      } catch (error) { reject(error); }
    }, { once: true });
    input.click();
  });
}
