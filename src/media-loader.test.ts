import { describe, it, expect, vi } from "vitest";
import { entryRenderKey, loadExampleMedia, reconcileGrid, setupMediaLoader } from "./media-loader";
import { clearAll, getAllEntries, initRegistry, setOnChange, type MediaEntry } from "./media-registry";
import { decodeUrlState, encodeUrlState } from "./url-state";
import { queryNeeded } from "./source-query";
import { video } from "./video-pattern";
import { videoDuration } from "./node-video";

const base = (o: Partial<MediaEntry> = {}): MediaEntry =>
  ({ id: "1", name: "clip", url: "http://x/c.mp4", type: "video", ...o });

const e = (id: string, name: string, o: Partial<MediaEntry> = {}): MediaEntry =>
  ({ id, name, url: `http://x/${name}.mp4`, type: "video", ...o });

describe("media add bar", () => {
  it.each(["text/plain", "text/uri-list", "insertFromPaste"])("imports YouTube from %s", async (pasteType) => {
    const url = "https://youtu.be/dQw4w9WgXcQ?si=share";
    const request = vi.spyOn(window, "fetch").mockImplementation(async (resource) => {
      if (String(resource).includes("/download?")) {
        return Response.json({ url: "/test-assets/red.mp4", ready: true });
      }
      return Response.json([]);
    });
    const videos = document.createElement("div");
    try {
      initRegistry([]);
      setupMediaLoader(videos, false);
      const input = videos.querySelector<HTMLInputElement>("input[type=search]")!;
      if (pasteType === "insertFromPaste") {
        input.value = url;
        input.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", bubbles: true }));
      } else {
        const clipboardData = new DataTransfer();
        clipboardData.setData(pasteType, url);
        const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
        input.dispatchEvent(paste);
        expect(paste.defaultPrevented).toBe(true);
      }
      expect(input.value).toBe("");
      expect(getAllEntries("videos")[0]).toMatchObject({ type: "video", downloading: true });
      await vi.waitFor(() => expect(getAllEntries("videos")[0]).toMatchObject({
        url: "/test-assets/red.mp4", originalUrl: url, downloading: false,
      }));
      expect(request).toHaveBeenCalledWith(
        expect.stringContaining(encodeURIComponent("https://www.youtube.com/watch?v=dQw4w9WgXcQ")),
      );
    } finally {
      request.mockRestore();
      setOnChange(null);
      clearAll();
    }
  });

  it("opens each file picker with an empty field and filters the current tab by source as you type", () => {
    const defaults = vi.spyOn(window, "fetch").mockResolvedValue(new Response("[]"));
    const video = e("1", "renamed", { originalUrl: "https://youtu.be/source123", thumbnail: "/test-assets/texture.webp" });
    const texture = e("2", "grain", {
      collection: "textures", type: "image", originalFileName: "original paper.webp", thumbnail: "/test-assets/texture.webp",
    });
    const videos = document.createElement("div");
    const textures = document.createElement("div");
    const search = (tab: HTMLElement, value: string) => {
      const input = tab.querySelector<HTMLInputElement>("input[type=search]")!;
      input.value = value;
      input.dispatchEvent(new Event("input"));
      return input;
    };
    const labels = (tab: HTMLElement) => Array.from(tab.querySelectorAll(".thumb-label"), label => label.textContent);

    try {
      initRegistry([video, e("3", "other", { thumbnail: video.thumbnail }), texture]);
      setupMediaLoader(videos, false, textures);

      for (const tab of [videos, textures]) {
        const picker = tab.querySelector<HTMLInputElement>(".add-bar input[type=file]")!;
        const pick = vi.spyOn(picker, "click").mockImplementation(() => {});
        tab.querySelector<HTMLButtonElement>(".add-bar button")!.click();
        expect(pick).toHaveBeenCalledOnce();
        expect(picker.multiple).toBe(true);
      }

      const input = search(videos, video.originalUrl!);
      expect(labels(videos)).toEqual(["renamed"]);
      expect(input.autocomplete).toBe("off");
      expect(input.hasAttribute("list")).toBe(false);
      expect(labels(textures)).toEqual(["grain"]);

      const packs = textures.querySelector("select")!;
      packs.value = "particle-pack";
      packs.dispatchEvent(new Event("change"));
      search(textures, "original paper.webp");
      expect(labels(textures)).toEqual(["grain"]);
      search(textures, "/textures/pattern-pack/");
      expect(labels(textures).length).toBeGreaterThan(0);
      expect(labels(videos)).toEqual(["renamed"]);

      search(videos, "unknown name").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(videos.querySelector("[data-empty]")?.textContent).toBe("No matching media");
      expect(getAllEntries("videos")).toHaveLength(2);
      search(videos, "");
      expect(labels(videos)).toEqual(["renamed", "other"]);
    } finally {
      defaults.mockRestore();
      setOnChange(null);
      clearAll();
    }
  });
});

it("moves default PNGs to the Picodevil texture pack and preserves existing media IDs", async () => {
  const png = "/test-assets/sprite1.png";
  const video = "/test-assets/red.mp4";
  const thumbnail = "/test-assets/texture.webp";
  const defaults = vi.spyOn(window, "fetch").mockResolvedValue(Response.json([
    { name: "sprite", url: png, type: "image", thumbnail },
    { name: "another", url: "/test-assets/sprite2.png?rev=1", thumbnail },
    { name: "clip", url: video, type: "video", thumbnail },
  ]));
  const videos = document.createElement("div");
  const textures = document.createElement("div");
  const labels = (tab: HTMLElement) => Array.from(
    tab.querySelectorAll(".thumb-label"), label => label.textContent,
  );
  try {
    initRegistry([
      e("original-id", "renamed", { url: png, type: "image", thumbnail }),
      e("user-id", "custom", { url: "/test-assets/blue.png", type: "image", thumbnail }),
    ]);
    setupMediaLoader(videos, false, textures);
    const packs = textures.querySelector("select")!;
    await expect.poll(() => packs.querySelector('option[value="picodevil"]')?.textContent).toBe("Picodevil");
    expect(getAllEntries("textures")).toMatchObject([{ id: "original-id", name: "renamed", url: png }]);
    expect(labels(videos)).toEqual(["custom"]);

    packs.value = "picodevil";
    packs.dispatchEvent(new Event("change"));
    expect(labels(textures)).toEqual(["sprite", "another"]);

    const loadDefaults = Array.from(videos.querySelectorAll("button")).find(button => button.textContent === "Defaults")!;
    loadDefaults.click();
    expect(labels(videos)).toEqual(["custom", "clip"]);
    await loadExampleMedia(["another"]);
    expect(getAllEntries("textures").map(entry => entry.name)).toEqual(["renamed", "another"]);
  } finally {
    setOnChange(null);
    clearAll();
    defaults.mockRestore();
  }
});

it("previews, duplicates and independently resets a trimmed video", async () => {
  const defaults = vi.spyOn(window, "fetch").mockResolvedValue(new Response("[]"));
  const modeKey = "picodevil-videos-view";
  const oldMode = localStorage.getItem(modeKey);
  const tab = document.body.appendChild(document.createElement("div"));
  const url = new URL("/test-assets/HCP-4P0eoOo.mp4", location.href).href;
  const clip = e("trim-test", "trimmed-clip", { url, thumbnail: "/test-assets/texture.webp" });
  const edit = (name = clip.name) => {
    tab.querySelector<HTMLButtonElement>(`.vid-btn-trim[aria-label="Trim ${name}"]`)!.click();
    return document.querySelector<HTMLDialogElement>(".vid-trim-dialog[open]")!;
  };
  const seekedTo = (preview: HTMLVideoElement, fraction: number) => expect.poll(() =>
    !preview.seeking && Math.abs(preview.currentTime - preview.duration * fraction) < 0.01, { timeout: 5000 }).toBe(true);
  const waitForHandle = (dialog: HTMLDialogElement, boundary: string) => expect.poll(() =>
    dialog.querySelector(`[data-boundary="${boundary}"]`)?.getAttribute("aria-valuenow"), { timeout: 5000 });
  const filmstrip = (dialog: HTMLDialogElement) => Array.from(dialog.querySelectorAll<HTMLCanvasElement>(".vid-trim-filmstrip canvas"))
    .filter(canvas => canvas.width > 0);
  const click = (dialog: HTMLDialogElement, label: string) =>
    Array.from(dialog.querySelectorAll("button")).find(button => button.textContent === label)!.click();

  try {
    initRegistry([clip]);
    localStorage.setItem(modeKey, "edit");
    setupMediaLoader(tab);
    expect(tab.querySelector(".vid-btn-trim .ph-axe")).not.toBeNull();
    const dialog = edit();
    const preview = dialog.querySelector("video")!;
    await waitForHandle(dialog, "begin").toBe("0");
    const trackWidth = dialog.querySelector(".nd-trim-track")!.getBoundingClientRect().width;
    const drag = (boundary: string, delta: number) => {
      const handle = dialog.querySelector(`[data-boundary="${boundary}"]`)!;
      handle.dispatchEvent(new PointerEvent("pointerdown", { button: 0, isPrimary: true, clientX: 0 }));
      document.dispatchEvent(new PointerEvent("pointermove", { clientX: trackWidth * delta }));
    };
    const release = (delta: number) => document.dispatchEvent(new PointerEvent("pointerup", { clientX: trackWidth * delta }));
    drag("begin", 0.25);
    await seekedTo(preview, 0.25);
    release(0.25);
    drag("end", -0.25);
    await seekedTo(preview, 0.75);
    release(-0.25);
    await expect.poll(() => filmstrip(dialog).length, { timeout: 8000 }).toBe(6);
    const filmstripFrames = filmstrip(dialog).map(canvas => canvas.toDataURL());
    expect(new Set(filmstripFrames).size).toBeGreaterThan(1);
    expect(getAllEntries()[0].trim).toBeUndefined();
    click(dialog, "Apply");

    const entry = getAllEntries()[0];
    expect(entry).toMatchObject({ url, trim: { begin: 0.25, end: 0.75 } });
    expect(decodeUrlState(encodeUrlState("", [entry]))?.media[0].trim).toEqual(entry.trim);
    expect(videoDuration(entry.name)).toBeCloseTo(entry.duration! * 0.5);
    const durations = new Map([[url, entry.duration!]]);
    const { needed } = queryNeeded([video(entry.name)], 0, 0.5, durations, () => url);
    expect(needed[0].expectedTime).toBeCloseTo(entry.duration! * 0.25);

    await expect.poll(() => dialog.isConnected).toBe(false);
    const reopened = edit();
    await waitForHandle(reopened, "begin").toBe("25");
    await expect.poll(() => filmstrip(reopened).length, { timeout: 8000 }).toBe(6);
    expect(filmstrip(reopened).every((canvas, index) => canvas.toDataURL() === filmstripFrames[index])).toBe(true);
    click(reopened, "Reset");
    click(reopened, "Cancel");
    expect(entry.trim).toEqual({ begin: 0.25, end: 0.75 });
    await expect.poll(() => reopened.isConnected).toBe(false);
    tab.querySelector<HTMLButtonElement>(".vid-btn-duplicate")!.click();
    const [, copy] = getAllEntries();
    expect(copy).toMatchObject({ name: `${clip.name}-copy`, url, trim: entry.trim });
    expect(copy.id).not.toBe(entry.id);
    expect(tab.querySelectorAll(".vid-row[data-entry-id]")).toHaveLength(2);
    expect(decodeUrlState(encodeUrlState("", [entry, copy]))?.media.map(media => media.name)).toEqual([entry.name, copy.name]);

    const reset = edit(copy.name);
    await waitForHandle(reset, "end").toBe("75");
    click(reset, "Reset");
    click(reset, "Apply");
    expect(copy.trim).toBeUndefined();
    expect(entry.trim).toEqual({ begin: 0.25, end: 0.75 });
    expect(copy.url).toBe(entry.url);
  } finally {
    document.querySelector<HTMLDialogElement>(".vid-trim-dialog[open]")?.close();
    tab.remove();
    if (oldMode === null) localStorage.removeItem(modeKey);
    else localStorage.setItem(modeKey, oldMode);
    setOnChange(null);
    clearAll();
    defaults.mockRestore();
  }
});

describe("reconcileGrid", () => {
  it("creates one cell per entry, tagged for insert + flip", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a"), e("2", "b")]);
    const cells = grid.querySelectorAll<HTMLElement>(".thumb-cell");
    expect(cells.length).toBe(2);
    expect(cells[0].dataset.flipKey).toBe("a");
    expect(cells[0].dataset.entryId).toBe("1");
  });

  it("reuses the same DOM node when nothing visual changed", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a")]);
    const first = grid.querySelector(".thumb-cell");
    reconcileGrid(grid, [e("1", "a")]);
    expect(grid.querySelector(".thumb-cell")).toBe(first);
  });

  it("rebuilds a cell when a visual field changes (thumbnail arrives)", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a")]);
    const first = grid.querySelector(".thumb-cell");
    reconcileGrid(grid, [e("1", "a", { thumbnail: "data:x" })]);
    expect(grid.querySelector(".thumb-cell")).not.toBe(first);
  });

  it("removes cells for gone entries and shows the empty state", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a")]);
    reconcileGrid(grid, []);
    expect(grid.querySelector(".thumb-cell")).toBeNull();
    expect(grid.querySelector("[data-empty]")).not.toBeNull();
  });

  it("preserves order after a reorder", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a"), e("2", "b")]);
    reconcileGrid(grid, [e("2", "b"), e("1", "a")]);
    const order = Array.from(grid.querySelectorAll<HTMLElement>(".thumb-cell")).map(c => c.dataset.flipKey);
    expect(order).toEqual(["b", "a"]);
  });

  it("shows a progress badge while uploading, updated in place, removed when done", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a", { uploading: true, uploadProgress: 0.2 })]);
    const cell = grid.querySelector<HTMLElement>(".thumb-cell")!;
    const badge = cell.querySelector(".thumb-progress")!;
    expect(badge.querySelector(".ph-upload-simple")).not.toBeNull();
    expect(badge.textContent).toBe("20%");

    reconcileGrid(grid, [e("1", "a", { uploading: true, uploadProgress: 0.8 })]);
    expect(grid.querySelector(".thumb-cell")).toBe(cell); // reused, not rebuilt (no img reload)
    expect(cell.querySelector(".thumb-progress")).toBe(badge);
    expect(badge.textContent).toBe("80%");

    reconcileGrid(grid, [e("1", "a")]); // finished
    expect(cell.querySelector(".thumb-progress")).toBeNull();
  });

  it("uses a compact icon and percentage for download/transcode badges", () => {
    const grid = document.createElement("div");
    reconcileGrid(grid, [e("1", "a", { downloading: true, phase: "transcode", phasePercent: 0.5 })]);
    const badge = grid.querySelector(".thumb-progress")!;
    expect(badge.querySelector(".ph-gear")).not.toBeNull();
    expect(badge.textContent).toBe("50%");
  });
});

describe("entryRenderKey", () => {
  it("is stable across upload-progress ticks (row/input not rebuilt while typing)", () => {
    expect(entryRenderKey(base({ uploading: true, uploadProgress: 0.1 })))
      .toBe(entryRenderKey(base({ uploading: true, uploadProgress: 0.9 })));
  });

  it("is stable across download phase/percent ticks", () => {
    expect(entryRenderKey(base({ downloading: true, phase: "download", phasePercent: 0.2 })))
      .toBe(entryRenderKey(base({ downloading: true, phase: "transcode", phasePercent: 0.8 })));
  });

  it("still changes on a structural field (e.g. thumbnail arriving)", () => {
    expect(entryRenderKey(base())).not.toBe(entryRenderKey(base({ thumbnail: "data:image/jpeg,x" })));
  });

  it("still changes when upload starts/stops (structural)", () => {
    expect(entryRenderKey(base())).not.toBe(entryRenderKey(base({ uploading: true })));
  });
});
