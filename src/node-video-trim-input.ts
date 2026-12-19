import { clampUnit } from "./color-value";
import type { trackPointerDrag } from "./node-number-input";

export type VideoTrimInput = "begin" | "end" | "duration";

export function videoTrimTimeline(
  mode: "range" | "duration",
  begin: number,
  limit: number,
  wired: { begin: boolean; limit: boolean },
  edit: (input: VideoTrimInput, value: number, commit: boolean, previewPosition?: number) => void,
  trackDrag: (...args: Parameters<typeof trackPointerDrag>) => void,
  options?: { minimumSpan: number; preview: (position: number) => void },
) {
  const duration = mode === "duration";
  const field = document.createElement("div");
  field.className = "nd-trim-timeline";
  field.setAttribute("role", "group");
  field.setAttribute("aria-label", "Video trim timeline");
  const track = document.createElement("div");
  track.className = "nd-trim-track";
  const selection = document.createElement("div");
  selection.className = "nd-trim-selection";
  selection.hidden = wired.begin || wired.limit;
  track.append(selection);
  field.append(track);

  const rawEnd = () => duration ? Number((begin + limit).toFixed(12)) : limit;
  const endPosition = () => {
    const end = rawEnd();
    return end > 1 ? end - 1 : end;
  };
  const handles = (["begin", "end"] as const).map(boundary => {
    const isStart = boundary === "begin";
    const input = isStart ? "begin" : duration ? "duration" : "end";
    const disabled = isStart ? wired.begin : wired.limit || (duration && wired.begin);
    const handle = document.createElement("div");
    handle.className = "nd-trim-handle";
    handle.dataset.boundary = boundary;
    handle.tabIndex = disabled ? -1 : 0;
    handle.setAttribute("role", "slider");
    handle.setAttribute("aria-label", isStart ? "Trim start" : "Trim end");
    handle.setAttribute("aria-valuemin", "0");
    handle.setAttribute("aria-valuemax", "100");
    if (disabled) handle.setAttribute("aria-disabled", "true");
    track.append(handle);

    const position = () => isStart ? begin : endPosition();
    const valueAt = (point: number) => {
      if (options) {
        const { minimumSpan } = options;
        point = clampUnit(isStart ? Math.min(point, limit - minimumSpan) : Math.max(point, begin + minimumSpan));
      }
      const offset = input === "duration" ? point - begin : point;
      return Number((offset < 0 ? 1 + offset : offset).toFixed(6));
    };
    if (!disabled) {
      handle.addEventListener("focus", () => options?.preview(position()));
      handle.addEventListener("keydown", event => {
        const direction = Number(["ArrowRight", "ArrowUp"].includes(event.key)) - Number(["ArrowLeft", "ArrowDown"].includes(event.key));
        if (!direction && event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        const current = position();
        const next = direction ? clampUnit(current + direction * (event.shiftKey ? 0.05 : 0.01)) : Number(event.key === "End");
        if (next === current) return;
        const value = valueAt(next);
        update(input, value);
        edit(input, value, true);
        options?.preview(position());
      });
      handle.addEventListener("pointerdown", start => {
        if (start.button !== 0 || !start.isPrimary) return;
        start.preventDefault();
        handle.focus({ preventScroll: true });
        const initialPosition = position();
        options?.preview(initialPosition);
        const initialValue = isStart ? begin : limit;
        const width = track.getBoundingClientRect().width;
        let lastValue = initialValue;
        let moved = false;
        const move = (event: PointerEvent) => {
          if (!handle.isConnected) return;
          const point = clampUnit(initialPosition + (event.clientX - start.clientX) / width);
          const value = point === initialPosition ? initialValue : valueAt(point);
          if (value === lastValue) return;
          moved = true;
          lastValue = value;
          update(input, value);
          edit(input, value, false, position());
          options?.preview(position());
        };
        trackDrag(start, move, end => {
          if (!handle.isConnected) return;
          if (end) move(end);
          if (!moved) return;
          const value = end ? lastValue : initialValue;
          update(input, value);
          edit(input, value, value !== initialValue);
          options?.preview(position());
        });
      });
    }
    return { handle, position };
  });

  function update(input: VideoTrimInput, value: number) {
    if (input === "begin") begin = value;
    else limit = value;
    draw();
  }

  function draw() {
    const end = endPosition();
    const wraps = duration ? rawEnd() > 1 : end < begin;
    track.style.setProperty("--nd-trim-start", `${begin * 100}%`);
    track.style.setProperty("--nd-trim-end", `${end * 100}%`);
    track.classList.toggle("nd-trim-wraps", wraps);
    for (const { handle, position } of handles) {
      const percent = Number((position() * 100).toFixed(2));
      if (options) {
        if (handle.dataset.boundary === "begin") handle.setAttribute("aria-valuemax", String(limit * 100));
        else handle.setAttribute("aria-valuemin", String(begin * 100));
      }
      handle.setAttribute("aria-valuenow", String(percent));
      handle.setAttribute("aria-valuetext", handle.getAttribute("aria-disabled") ? "Controlled by a connection" : `${percent}%`);
    }
  }

  draw();
  return { field, track, update };
}
