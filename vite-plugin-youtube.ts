import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Plugin } from "vite";

const run = promisify(execFile);
const route = "/__nodesdevil/youtube";
const maxBytes = 512 * 1024 * 1024;
const format = "bv[ext=mp4][vcodec^=avc1][height<=720]+ba[ext=m4a]/b[ext=mp4][vcodec^=avc1][height<=720]";

async function download(id: string, root: string, target: string, executable: string) {
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, "import-"));
  const output = join(staging, "video.mp4");
  try {
    const args = [
      "--ignore-config", "--no-plugin-dirs", "--no-playlist", "--no-progress",
      "--js-runtimes", `node:${process.execPath}`,
      "--match-filter", "!is_live & !is_upcoming", "--socket-timeout", "20",
      "--max-filesize", "512M", "--format", format, "--merge-output-format", "mp4",
      "--output", output,
    ];
    if (process.env.NODESDEVIL_FFMPEG) args.push("--ffmpeg-location", process.env.NODESDEVIL_FFMPEG);
    await run(executable, [
      ...args, "--", `https://www.youtube.com/watch?v=${id}`,
    ], { windowsHide: true, timeout: 10 * 60_000 });
    const file = await stat(output).catch(() => undefined);
    if (!file?.isFile() || !file.size || file.size > maxBytes) {
      throw new Error("No playable file was downloaded. Import a finished video up to 512 MB.");
    }
    await rename(output, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function json(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendVideo(req: IncomingMessage, res: ServerResponse, path: string, size: number) {
  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Accept-Ranges", "bytes");
  let start = 0;
  let end = size - 1;
  if (req.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (range && range[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range && range[2]) {
      start = Math.max(0, size - Number(range[2]));
    } else {
      start = size;
    }
    if (start >= size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    res.statusCode = 206;
    res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  res.setHeader("Content-Length", end - start + 1);
  if (req.method === "HEAD") { res.end(); return; }
  const stream = createReadStream(path, { start, end });
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.destroy()).pipe(res);
}

export default function youtubePlugin(): Plugin {
  return {
    name: "nodesdevil-youtube",
    configureServer(server) {
      const root = join(server.config.root, "artifacts", "youtube");
      const localTool = join(server.config.root, "artifacts", "tools",
        process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
      let active: { id: string; job: Promise<void> } | undefined;
      return () => server.middlewares.use(async (req, res, next) => {
        const path = (req.originalUrl ?? req.url)?.split("?")[0];
        if (!path?.startsWith(route + "/")) { next(); return; }
        const request = /^\/([\w-]{11})(\.mp4)?$/.exec(path.slice(route.length));
        if (!request) { json(res, 400, { error: "Expected a YouTube video ID" }); return; }
        const [, id, extension] = request;
        const target = join(root, id + ".mp4");
        const cached = await stat(target).catch(() => undefined);
        if (extension && (req.method === "GET" || req.method === "HEAD")) {
          if (cached?.isFile() && cached.size) sendVideo(req, res, target, cached.size);
          else json(res, 404, { error: "Video is missing" });
          return;
        }
        const { origin, host } = req.headers;
        if (extension || req.method !== "POST" || req.headers["x-nodesdevil-import"] !== "youtube" ||
            (origin && origin !== `http://${host}` && origin !== `https://${host}`)) {
          json(res, 403, { error: "Use the NodesDevil media picker to import videos" });
          return;
        }
        try {
          if (!cached?.isFile() || !cached.size) {
            const executable = process.env.NODESDEVIL_YTDLP ||
              ((await stat(localTool).catch(() => undefined))?.isFile() ? localTool : "yt-dlp");
            if (active && active.id !== id) {
              json(res, 409, { error: "A YouTube import is already running. Retry when it finishes." });
              return;
            }
            active ??= { id, job: download(id, root, target, executable).finally(() => { active = undefined; }) };
            await active.job;
          }
          json(res, 200, { url: `${route}/${id}.mp4` });
        } catch (error) {
          const failure = error as Error & { code?: string; stderr?: string; killed?: boolean };
          const message = failure.code === "ENOENT"
            ? "Install yt-dlp on PATH or set NODESDEVIL_YTDLP, then restart NodesDevil."
            : failure.killed
              ? "YouTube import timed out."
              : failure.stderr?.trim().split(/\r?\n/).at(-1)?.slice(0, 400) || failure.message;
          json(res, 502, { error: message });
        }
      });
    },
  };
}
