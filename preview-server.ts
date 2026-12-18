// The preview of the plugin.
//
// The plugin is a package that runs inside the server of OpenCode: it has no
// web app of its own. The preview of the worktree serves the surface of the
// plugin — the tools it adds and the handover of the ports of the proxy — so
// that the tests of the categories run against the code of the worktree and
// not against a server that they bring themselves.
//
// The server answers with the tools of the plugin, it runs a tool of the
// plugin, and it performs the handover of the ports of the proxy. Every
// answer is the answer of the worktree: the container is built from it.

import { Agent, createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createNetServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addTools } from "./index.ts"
import { startProxy } from "./proxy.ts"

/** One tool of the plugin, as the server of OpenCode receives it. */
type PluginTool = {
  name: string
  description: string
  input?: unknown
  execute: (input: unknown, context: unknown) => Promise<{ content: string }>
}

/**
 * The context of the plugin, without a server of OpenCode.
 *
 * The preview runs the tools of the plugin: it gives them the session and the
 * storage that they ask for, and it keeps everything they write in the
 * container of the preview.
 */
const previewContext = {
  location: { directory: process.cwd(), project: { id: "preview" } },
  session: {
    get: async () => ({ location: { directory: process.cwd() }, projectID: "preview" }),
    synthetic: async () => undefined,
    interrupt: async () => undefined,
    update: async () => undefined,
  },
  permission: { assert: async () => undefined },
  model: { default: async () => undefined },
  storage: { set: async () => undefined, scan: async () => ({}) },
  tool: { transform: async (fn: (editor: unknown) => void) => fn({ add: () => undefined }) },
}

/** The tools of the plugin, as the server of OpenCode receives them. */
function toolsOfThePlugin(): PluginTool[] {
  const tools: PluginTool[] = []
  addTools(previewContext)({
    add: (tool: PluginTool) => {
      tools.push(tool)
    },
  })
  return tools
}

/** The text of a value, without the meaning of the markup. */
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** The page of the plugin: its tools and what they do. */
function page(tools: PluginTool[]): string {
  const rows = tools
    .map((tool) => `      <li><code>${escapeHtml(tool.name)}</code> &mdash; ${escapeHtml(tool.description)}</li>`)
    .join("\n")
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The flow plugin</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; line-height: 1.5; color: #1a1a1a; background: #ffffff; }
  main { max-width: 46rem; margin: 0 auto; }
  h1 { font-size: 1.5rem; }
  code { background: #f0f0f0; padding: 0.1rem 0.3rem; border-radius: 3px; }
  li { margin: 0.4rem 0; }
</style>
</head>
<body>
<main>
<h1>The flow plugin</h1>
<p>This preview serves the plugin of the worktree. It is the package that runs the flow workflow inside OpenCode.</p>
<h2>The tools of the plugin</h2>
<ul>
${rows}
</ul>
</main>
</body>
</html>
`
}

/** Read the body of a request. */
function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    request.on("error", reject)
  })
}

/** Answer with a JSON value. */
function json(response: ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value, null, 2)
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  })
  response.end(body)
}

/** Ask the proxy of the preview, with a connection that stays open. */
function askTheProxy(port: number, agent: Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path: "/", headers: { host: "preview.local" }, agent },
      (response) => {
        response.resume()
        response.on("end", () => resolve(response.statusCode ?? 0))
      },
    )
    request.on("error", reject)
    request.end()
  })
}

/** Is the port free right now? */
function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer()
    probe.once("error", () => resolve(false))
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)))
  })
}

/**
 * The handover of the ports of the proxy, as the machine of the plugin does it.
 *
 * The proxy starts, a browser keeps its connection open, the proxy stops and
 * the next instance of the plugin takes the port of the machine.
 */
async function handover(): Promise<Record<string, unknown>> {
  const options = {
    domain: "preview.local",
    devDomain: "dev.preview.local",
    httpPort: 0,
    httpsPort: 0,
    routesPath: join(tmpdir(), "flow-preview-routes.json"),
    caCertPath: join(tmpdir(), "flow-preview-ca.crt"),
    leafCertPath: join(tmpdir(), "flow-preview-leaf.crt"),
    leafKeyPath: join(tmpdir(), "flow-preview-leaf.key"),
  }
  const first = await startProxy(options)
  const port = first.status.httpPort ?? 0
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  await askTheProxy(port, agent)

  const started = Date.now()
  await first.close()
  const closeMs = Date.now() - started
  const portFreeAfterClose = await isPortFree(port)

  // The next instance of the plugin takes the port of the machine.
  const second = await startProxy({ ...options, httpPort: port })
  const report = {
    firstPort: port,
    closeMs,
    portFreeAfterClose,
    secondPort: second.status.httpPort ?? 0,
    tookTheSamePort: second.status.httpPort === port,
    fallback: second.status.fallback,
    notes: second.status.notes,
    errors: second.status.errors,
  }
  await second.close()
  agent.destroy()
  return report
}

/** The answer of the preview. */
async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const path = (request.url ?? "/").split("?")[0] ?? "/"
  const tools = toolsOfThePlugin()
  if (path === "/" || path === "") {
    const body = page(tools)
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
      "Cache-Control": "no-store",
    })
    response.end(body)
    return
  }
  if (path === "/tools") {
    json(
      response,
      200,
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input: tool.input ?? null,
      })),
    )
    return
  }
  if (path === "/health") {
    json(response, 200, { ok: true, tools: tools.length })
    return
  }
  if (path === "/tool" && request.method === "POST") {
    const body = JSON.parse((await readBody(request)) || "{}") as {
      name?: string
      input?: unknown
    }
    const tool = tools.find((entry) => entry.name === body.name)
    if (!tool) {
      json(response, 404, { error: `The plugin has no tool that is called ${body.name ?? ""}.` })
      return
    }
    const answer = await tool.execute(body.input ?? {}, { sessionID: "preview" })
    json(response, 200, answer)
    return
  }
  if (path === "/handover" && request.method === "POST") {
    json(response, 200, await handover())
    return
  }
  json(response, 404, { error: `The preview of the plugin has no page at ${path}.` })
}

const port = Number(process.env.PORT ?? 3000)
const server = createServer((request, response) => {
  handle(request, response).catch((error: unknown) => {
    json(response, 500, { error: error instanceof Error ? error.message : String(error) })
  })
})
server.listen(port, "0.0.0.0", () => {
  console.log(`[flow] the preview of the plugin listens on port ${port}`)
})
