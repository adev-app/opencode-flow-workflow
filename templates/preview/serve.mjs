// The static server of a preview.
//
// It serves the folder of a static build inside the container of the
// preview. It has no dependency, so the image of the preview needs nothing
// but Node.
//
//   node serve.mjs <folder> <port>
//
// A path that is not a file of the folder gets the index file, so that an
// application with routes of its own works the way it works in a browser.

import { createReadStream, existsSync, statSync } from "node:fs"
import { createServer } from "node:http"
import { extname, join, normalize, resolve } from "node:path"

const folder = resolve(process.argv[2] ?? "dist")
const port = Number(process.argv[3] ?? process.env.PORT ?? 8080)

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
}

function fileOf(url) {
  const path = decodeURIComponent(new URL(url, "http://localhost").pathname)
  const candidate = join(folder, normalize(path))
  // A path that climbs out of the folder never reaches a file.
  if (!candidate.startsWith(folder)) return join(folder, "index.html")
  if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  return join(folder, "index.html")
}

const server = createServer((request, response) => {
  const file = fileOf(request.url ?? "/")
  if (!existsSync(file)) {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" })
    response.end("Not found\n")
    return
  }
  response.writeHead(200, {
    "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
    "Cache-Control": "no-store",
  })
  createReadStream(file).pipe(response)
})

server.listen(port, "0.0.0.0", () => {
  console.log(`The preview of ${folder} listens on port ${port}.`)
})
