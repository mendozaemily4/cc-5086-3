import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const PORT = Number(process.env.PORT || 5173);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".ico": "image/x-icon",
};

export function start(port = PORT) {
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://localhost");
      let p = normalize(url.pathname).replace(/^([/\\])+/, "");
      if (p === "" || p.startsWith("..")) p = "index.html";
      const target = join(ROOT, p);
      if (!target.startsWith(ROOT)) { res.writeHead(403).end("forbidden"); return; }
      const info = await stat(target).catch(() => null);
      if (!info || info.isDirectory()) { res.writeHead(404).end("not found"); return; }
      const body = await readFile(target);
      res.writeHead(200, {
        "content-type": MIME[extname(target)] || "application/octet-stream",
        "cache-control": "no-cache",
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500).end(String(err));
    }
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const s = await start();
  console.log(`regen-downhill on http://127.0.0.1:${s.address().port}`);
}
