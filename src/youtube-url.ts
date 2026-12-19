const videoId = /^[\w-]{11}$/;
const youtubeHosts = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"]);

export function youtubeVideoId(value: string): string | undefined {
  const input = value.trim();
  if (!input || /\s/.test(input)) return;
  const href = input.startsWith("//") ? `https:${input}` :
    /^[a-z][a-z\d+.-]*:/i.test(input) ? input : `https://${input}`;
  try {
    const url = new URL(href);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return;
    const segments = url.pathname.split("/");
    let id: string | null | undefined;
    if (url.hostname === "youtu.be") id = segments[1];
    else if (youtubeHosts.has(url.hostname)) {
      if (url.pathname === "/watch") id = url.searchParams.get("v");
      else if (["shorts", "live", "embed"].includes(segments[1])) id = segments[2];
    }
    if (id && videoId.test(id)) return id;
  } catch { /* Not a URL */ }
}
