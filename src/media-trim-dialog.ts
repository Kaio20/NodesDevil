import { setVideoTrim, thumbSize, type MediaEntry } from "./media-registry";
import { trackPointerDrag } from "./node-number-input";
import { videoTrimTimeline } from "./node-video-trim-input";
import { resolveUrl } from "./server-config";

export function openMediaTrim(entry: MediaEntry) {
  const source = entry.url;
  const range = entry.trim ? { ...entry.trim } : { begin: 0, end: 1 };
  const dialog = document.createElement("dialog");
  dialog.className = "vid-trim-dialog";
  const title = document.createElement("h2");
  title.id = "vid-trim-title";
  title.textContent = entry.name;
  dialog.setAttribute("aria-labelledby", title.id);
  const time = document.createElement("span");
  const header = document.createElement("header");
  header.append(title, time);

  const stage = document.createElement("div");
  stage.className = "vid-trim-stage";
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "metadata";
  const status = document.createElement("span");
  status.role = "status";
  status.textContent = "Loading video…";
  stage.append(video, status);

  const timeline = document.createElement("div");
  const bounds = document.createElement("div");
  bounds.className = "vid-trim-bounds";
  const inTime = document.createElement("span");
  const outTime = document.createElement("span");
  bounds.append(inTime, outTime);
  const actions = document.createElement("footer");
  const reset = button("Reset", () => {
    range.begin = 0;
    range.end = 1;
    handles?.update("begin", 0);
    handles?.update("end", 1);
    updateBounds();
    preview(0);
  });
  const cancel = button("Cancel", () => dialog.close());
  cancel.autofocus = true;
  const apply = button("Apply", () => {
    const duration = video.duration;
    dialog.close();
    setVideoTrim(entry, source, range, duration);
  });
  apply.classList.add("vid-trim-apply");
  apply.disabled = reset.disabled = true;
  actions.append(reset, cancel, apply);
  dialog.append(header, stage, timeline, bounds, actions);

  let handles: ReturnType<typeof videoTrimTimeline> | undefined;
  let stopDrag: (() => void) | undefined;
  let stopFilmstrip: (() => void) | undefined;
  let frame = 0;
  let target = 0;
  let requested: number | undefined;
  let failed = false;

  function seconds(fraction: number) { return `${(fraction * video.duration).toFixed(2)} s`; }

  function updateBounds() {
    inTime.textContent = `In ${seconds(range.begin)}`;
    outTime.textContent = `Out ${seconds(range.end)}`;
    reset.disabled = range.begin === 0 && range.end === 1;
  }

  function seek() {
    if (frame || video.seeking || failed || !dialog.open || target === requested) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      requested = target;
      if (Math.abs(video.currentTime - target) > 0.0001) video.currentTime = target;
    });
  }

  function preview(position: number) {
    time.textContent = seconds(position);
    target = position === 1 ? Math.max(0, video.duration - 0.001) : position * video.duration;
    seek();
  }

  function unavailable() {
    failed = true;
    stopFilmstrip?.();
    cancelAnimationFrame(frame);
    apply.disabled = reset.disabled = true;
    timeline.hidden = bounds.hidden = true;
    status.hidden = false;
    status.textContent = "This video could not be loaded for trimming.";
  }

  video.addEventListener("seeked", seek);
  video.addEventListener("error", unavailable);
  video.addEventListener("loadeddata", () => {
    if (!Number.isFinite(video.duration) || video.duration <= 0) return unavailable();
    const minimumSpan = Math.min(1, Math.ceil(1000 / video.duration) / 1e6);
    handles = videoTrimTimeline("range", range.begin, range.end, { begin: false, limit: false }, (input, value) => {
      if (failed || input === "duration") return;
      range[input] = value;
      updateBounds();
    }, (start, move, finish) => {
      stopDrag?.();
      stopDrag = trackPointerDrag(start, move, end => { stopDrag = undefined; finish(end); });
    }, { minimumSpan, preview });
    timeline.append(handles.field);
    status.hidden = true;
    apply.disabled = false;
    updateBounds();
    preview(range.begin);
    stopFilmstrip = addFilmstrip(handles.track, video.src);
  }, { once: true });

  dialog.addEventListener("close", () => {
    dialog.remove();
    stopDrag?.();
    stopFilmstrip?.();
    cancelAnimationFrame(frame);
    video.removeAttribute("src");
    video.load();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  video.src = resolveUrl(source);
}

function addFilmstrip(track: HTMLElement, url: string) {
  const strip = document.createElement("div");
  strip.className = "vid-trim-filmstrip";
  strip.setAttribute("aria-hidden", "true");
  const frames = Array.from({ length: 6 }, () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 0;
    strip.append(canvas);
    return canvas;
  });
  track.prepend(strip);

  // Sample the original video serially while the visible preview handles scrubbing.
  const reader = document.createElement("video");
  reader.preload = "metadata";
  reader.muted = true;
  reader.playsInline = true;
  const controller = new AbortController();
  const { signal } = controller;
  const timeout = setTimeout(stop, 8000);
  let index = 0;

  function stop() {
    if (signal.aborted) return;
    controller.abort();
    clearTimeout(timeout);
    reader.removeAttribute("src");
    reader.load();
  }

  function seekNext() {
    reader.currentTime = reader.duration * (index + 0.5) / frames.length;
  }

  reader.addEventListener("loadeddata", () => {
    if (!Number.isFinite(reader.duration) || reader.duration <= 0 || !reader.videoWidth) return stop();
    seekNext();
  }, { once: true, signal });
  reader.addEventListener("seeked", () => {
    const canvas = frames[index];
    const { w, h } = thumbSize(reader.videoWidth, reader.videoHeight, 128);
    canvas.width = w;
    canvas.height = h;
    canvas.getContext("2d")?.drawImage(reader, 0, 0, w, h);
    index++;
    if (index === frames.length) stop();
    else seekNext();
  }, { signal });
  reader.addEventListener("error", stop, { signal });
  reader.src = url;
  return stop;
}

function button(label: string, click: () => void) {
  const element = document.createElement("button");
  element.type = "button";
  element.className = "pd-btn";
  element.textContent = label;
  element.addEventListener("click", click);
  return element;
}
