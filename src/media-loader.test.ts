import { describe, it, expect, vi } from "vitest";
import { entryRenderKey, reconcileGrid, setupMediaLoader } from "./media-loader";
import { clearAll, getAllEntries, initRegistry, setOnChange, type MediaEntry } from "./media-registry";

const base = (o: Partial<MediaEntry> = {}): MediaEntry =>
  ({ id: "1", name: "clip", url: "http://x/c.mp4", type: "video", ...o });

const e = (id: string, name: string, o: Partial<MediaEntry> = {}): MediaEntry =>
  ({ id, name, url: `http://x/${name}.mp4`, type: "video", ...o });

describe("media add bar", () => {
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
