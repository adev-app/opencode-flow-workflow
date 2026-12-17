import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  closeMachineProxy,
  createRequestHandler,
  ensureMachineProxy,
  isOriginAllowed,
  machineProxyStatus,
  readProxyState,
  startProxy,
  type ProxyHandle,
} from "../proxy.ts"
import { saveRoutes } from "../routes.ts"

const DOMAIN = "local.test"
const DEV_DOMAIN = "dev.local.test"

type Upstream = { server: Server; port: number }

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    if (cleanup) await cleanup()
  }
})

/** A preview server that answers with what it received. */
async function startUpstream(name: string): Promise<Upstream> {
  const sockets: { destroy: () => void }[] = []
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(
        JSON.stringify({
          name,
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      )
    })
  })
  server.on("upgrade", (_request, socket) => {
    sockets.push(socket)
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n")
    socket.write("hello from the upgrade")
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy()
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { server, port }
}

type Answer = { status: number; body: string; headers: IncomingHttpHeaders }

/** A request that the handler of the proxy can answer. */
function fakeRequest(host: string, url = "/"): IncomingMessage {
  return { headers: { host }, method: "GET", url } as unknown as IncomingMessage
}

/** A response that keeps what the handler of the proxy writes. */
function fakeAnswer(): { response: ServerResponse; status: number; body: string } {
  let status = 0
  let body = ""
  const response = {
    writeHead(code: number) {
      status = code
      return response
    },
    end(chunk?: string) {
      if (typeof chunk === "string") body += chunk
      return response
    },
  } as unknown as ServerResponse
  return {
    response,
    get status() {
      return status
    },
    get body() {
      return body
    },
  }
}

function ask(
  port: number,
  host: string,
  options: { path?: string; method?: string; body?: string; password?: string } = {},
): Promise<Answer> {
  const headers: Record<string, string> = { host }
  if (options.password !== undefined) {
    headers.authorization = `Basic ${Buffer.from(`flow:${options.password}`).toString("base64")}`
  }
  if (options.body !== undefined) headers["content-length"] = String(Buffer.byteLength(options.body))
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: options.path ?? "/",
        method: options.method ?? "GET",
        headers,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: response.headers,
          }),
        )
      },
    )
    request.on("error", reject)
    if (options.body !== undefined) request.write(options.body)
    request.end()
  })
}

/**
 * A WebSocket upgrade, and the answer of the proxy.
 *
 * The answer is the status of the handshake and the text that came with it.
 * A refused upgrade answers with a status and a text of its own, and an
 * accepted one answers with the status 101 and the bytes of the socket.
 */
function upgrade(
  port: number,
  host: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: "/socket",
      headers: {
        host,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        ...headers,
      },
    })
    request.on("upgrade", (response, socket, head) => {
      // The bytes that came with the answer of the server belong to the
      // stream of the socket, not to the head of the answer.
      if (head && head.length > 0) socket.unshift(head)
      let text = ""
      socket.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8")
        if (text.includes("hello from the upgrade")) {
          socket.destroy()
          resolve({ status: response.statusCode ?? 0, text })
        }
      })
      socket.on("error", reject)
    })
    request.on("response", (response) => {
      // The proxy refused the upgrade with an answer of its own.
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          text: Buffer.concat(chunks).toString("utf8"),
        }),
      )
    })
    request.on("error", reject)
    request.end()
  })
}

/** The proxy, with a registry that holds the two previews of a project. */
async function startProxyFor(routes: { project: string; kind: "production" | "development"; port: number }[], options: { password?: string; caCertificate?: string } = {}): Promise<{ handle: ProxyHandle; port: number; directory: string }> {
  const directory = mkdtempSync(join(tmpdir(), "flow-proxy-"))
  const routesFile = join(directory, "routes.json")
  saveRoutes(routesFile, { routes: routes.map((route) => ({ ...route, updatedAt: 0 })) })
  const caPath = join(directory, "ca.crt")
  writeFileSync(caPath, options.caCertificate ?? "-----BEGIN CERTIFICATE-----\nlocal\n-----END CERTIFICATE-----\n")
  const handle = await startProxy({
    domain: DOMAIN,
    devDomain: DEV_DOMAIN,
    httpPort: 0,
    httpsPort: 0,
    fallbackHttpPort: 0,
    fallbackHttpsPort: 0,
    ...(options.password !== undefined ? { password: options.password } : {}),
    routesPath: routesFile,
    caCertPath: caPath,
    leafCertPath: join(directory, "leaf.crt"),
    leafKeyPath: join(directory, "leaf.key"),
  })
  cleanups.push(() => handle.close())
  return { handle, port: handle.status.httpPort ?? 0, directory }
}

describe("the proxy of the previews", () => {
  it("sends the production host to the production preview", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const answer = await ask(port, `my-app.${DOMAIN}`, { path: "/page?a=1" })
    expect(answer.status).toBe(200)
    const body = JSON.parse(answer.body) as { name: string; url: string; headers: Record<string, string> }
    expect(body.name).toBe("production")
    expect(body.url).toBe("/page?a=1")
    expect(body.headers["x-forwarded-proto"]).toBe("http")
    expect(body.headers["x-forwarded-host"]).toBe(`my-app.${DOMAIN}`)
    expect(body.headers["x-forwarded-for"]).toBeTruthy()
  })

  it("sends the development host to the development preview", async () => {
    const production = await startUpstream("production")
    const development = await startUpstream("development")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
      { project: "my-app", kind: "development", port: development.port },
    ])

    const answer = await ask(port, `my-app.${DEV_DOMAIN}`)
    expect(answer.status).toBe(200)
    expect((JSON.parse(answer.body) as { name: string }).name).toBe("development")
  })

  it("passes the method, the body and the query through", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const answer = await ask(port, `my-app.${DOMAIN}`, {
      method: "POST",
      path: "/save?x=1",
      body: "hello",
    })
    const body = JSON.parse(answer.body) as { method: string; url: string; body: string }
    expect(body.method).toBe("POST")
    expect(body.url).toBe("/save?x=1")
    expect(body.body).toBe("hello")
  })

  it("answers an unknown host with a page that names the known routes", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const answer = await ask(port, `other.${DOMAIN}`)
    expect(answer.status).toBe(404)
    expect(answer.body).toContain("not known")
    expect(answer.body).toContain(`my-app.${DOMAIN}`)
  })

  it("answers a preview that does not run with a clear page", async () => {
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: 1 },
    ])

    const answer = await ask(port, `my-app.${DOMAIN}`)
    expect(answer.status).toBe(502)
    expect(answer.body).toContain("does not answer")
  })

  it("asks for the password when one is configured", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor(
      [{ project: "my-app", kind: "production", port: production.port }],
      { password: "secret-password" },
    )

    const withoutPassword = await ask(port, `my-app.${DOMAIN}`)
    expect(withoutPassword.status).toBe(401)
    expect(withoutPassword.headers["www-authenticate"]).toContain("Basic")

    const withPassword = await ask(port, `my-app.${DOMAIN}`, { password: "secret-password" })
    expect(withPassword.status).toBe(200)

    const withWrongPassword = await ask(port, `my-app.${DOMAIN}`, { password: "another-password" })
    expect(withWrongPassword.status).toBe(401)
  })

  it("serves the certificate of the machine at a direct path", async () => {
    const { port } = await startProxyFor([], { caCertificate: "-----BEGIN CERTIFICATE-----\nthe ca\n" })
    const answer = await ask(port, `ca.${DOMAIN}`, { path: "/ca.crt" })
    expect(answer.status).toBe(200)
    expect(answer.body).toContain("BEGIN CERTIFICATE")
    expect(answer.headers["content-type"]).toContain("x-x509-ca-cert")
  })

  it("serves the certificate of the machine without a password", async () => {
    const { port } = await startProxyFor([], {
      password: "secret-password",
      caCertificate: "-----BEGIN CERTIFICATE-----\nthe ca\n",
    })

    const page = await ask(port, `ca.${DOMAIN}`)
    expect(page.status).toBe(200)
    expect(page.body).toContain("<h1>")
    // The page says that the download needs no password.
    expect(page.body).toContain("no password")

    // A wrong password does not lock the host of the certificate out.
    const withWrongPassword = await ask(port, `ca.${DOMAIN}`, { password: "another-password" })
    expect(withWrongPassword.status).toBe(200)

    const certificate = await ask(port, `ca.${DOMAIN}`, { path: "/ca.crt" })
    expect(certificate.status).toBe(200)
    expect(certificate.body).toContain("BEGIN CERTIFICATE")
  })

  it("keeps the password of the proxy on the other hosts", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor(
      [{ project: "my-app", kind: "production", port: production.port }],
      { password: "secret-password" },
    )

    const withoutPassword = await ask(port, `my-app.${DOMAIN}`)
    expect(withoutPassword.status).toBe(401)
    expect(withoutPassword.headers["www-authenticate"]).toContain("Basic")

    const withWrongPassword = await ask(port, `my-app.${DOMAIN}`, { password: "another-password" })
    expect(withWrongPassword.status).toBe(401)
    expect(withWrongPassword.headers["www-authenticate"]).toContain("Basic")

    const withPassword = await ask(port, `my-app.${DOMAIN}`, { password: "secret-password" })
    expect(withPassword.status).toBe(200)
  })

  it("shows the instructions of the certificate of the machine", async () => {
    const { port } = await startProxyFor([])
    const answer = await ask(port, `ca.${DOMAIN}`)
    expect(answer.status).toBe(200)
    expect(answer.headers["content-type"]).toContain("text/html")
    for (const title of [
      "iPhone and iPad",
      "Android",
      "Linux",
      "Windows",
      "macOS",
      "Chrome",
      "Firefox",
      "Safari",
      "Edge",
    ]) {
      expect(answer.body).toContain(`<h2>${title}</h2>`)
    }
    expect(answer.body).toContain('href="/ca.crt"')
    expect(answer.body).toContain("flow-local-ca.crt")
  })

  it("makes the page of the certificate of the machine accessible", async () => {
    const { port } = await startProxyFor([])
    const answer = await ask(port, `ca.${DOMAIN}`)
    expect(answer.body).toContain('<html lang="en">')
    expect(answer.body).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">')
    expect(answer.body).toContain("<main>")
    // One h1, and the rest of the headings below it.
    expect(answer.body.match(/<h1>/g)?.length).toBe(1)
    expect(answer.body).toContain("<h2>")
    // The commands are in code blocks, and nothing of the outside is on the
    // page.
    expect(answer.body).toContain("<pre><code>")
    expect(answer.body).not.toContain("http://")
    expect(answer.body).not.toContain("https://")
  })

  it("serves the same page over plain HTTP and over HTTPS", () => {
    const options = {
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      httpPort: 0,
      httpsPort: 0,
      routesPath: join(mkdtempSync(join(tmpdir(), "flow-ca-")), "routes.json"),
      caCertPath: "ca.crt",
      leafCertPath: "leaf.crt",
      leafKeyPath: "leaf.key",
    }
    const overHttp = fakeAnswer()
    createRequestHandler(options, "http")(fakeRequest(`ca.${DOMAIN}`), overHttp.response)
    const overHttps = fakeAnswer()
    createRequestHandler(options, "https")(fakeRequest(`ca.${DOMAIN}`), overHttps.response)

    expect(overHttp.status).toBe(200)
    expect(overHttps.status).toBe(200)
    expect(overHttp.body).toBe(overHttps.body)
    expect(overHttp.body).toContain("<h1>")
  })

  it("passes a WebSocket upgrade through", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const message = await upgrade(port, `my-app.${DOMAIN}`)

    expect(message.status).toBe(101)
    expect(message.text).toContain("hello from the upgrade")
  })

  it("passes a WebSocket upgrade of the host of the route through", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const message = await upgrade(port, `my-app.${DOMAIN}`, {
      origin: `https://my-app.${DOMAIN}`,
    })

    expect(message.status).toBe(101)
    expect(message.text).toContain("hello from the upgrade")
  })

  it("refuses a WebSocket upgrade of another origin", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const message = await upgrade(port, `my-app.${DOMAIN}`, {
      origin: "https://another-site.example",
    })

    expect(message.status).toBe(403)
    expect(message.text).toContain("another site")
  })

  it("refuses a WebSocket upgrade of a sandboxed page", async () => {
    const production = await startUpstream("production")
    const { port } = await startProxyFor([
      { project: "my-app", kind: "production", port: production.port },
    ])

    const message = await upgrade(port, `my-app.${DOMAIN}`, { origin: "null" })

    expect(message.status).toBe(403)
  })

  it("says that the HTTPS port could not be bound when there is no certificate", async () => {
    const { handle } = await startProxyFor([])
    expect(handle.status.errors.length).toBeGreaterThan(0)
    expect(handle.status.errors[0]).toContain("HTTPS")
  })
})

/** A port that nothing listens on right now. */
async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

describe("the origin of a WebSocket upgrade", () => {
  it("allows an upgrade without an origin", () => {
    // A client that sends no origin is not a browser.
    expect(isOriginAllowed(undefined, `my-app.${DOMAIN}`)).toBe(true)
    expect(isOriginAllowed("", `my-app.${DOMAIN}`)).toBe(true)
  })

  it("allows the origin of the host of the route", () => {
    expect(isOriginAllowed(`https://my-app.${DOMAIN}`, `my-app.${DOMAIN}`)).toBe(true)
    expect(isOriginAllowed(`http://my-app.${DOMAIN}`, `my-app.${DOMAIN}`)).toBe(true)
    // The port of the proxy does not make another origin.
    expect(isOriginAllowed(`https://my-app.${DOMAIN}:8443`, `my-app.${DOMAIN}`)).toBe(true)
  })

  it("refuses the origin of another site", () => {
    expect(isOriginAllowed("https://another-site.example", `my-app.${DOMAIN}`)).toBe(false)
    // The host of another preview of the machine is another origin.
    expect(isOriginAllowed(`https://other-app.${DOMAIN}`, `my-app.${DOMAIN}`)).toBe(false)
  })

  it("refuses an origin that is not one", () => {
    expect(isOriginAllowed("null", `my-app.${DOMAIN}`)).toBe(false)
    expect(isOriginAllowed("not-an-origin", `my-app.${DOMAIN}`)).toBe(false)
  })
})

describe("the lifecycle of the proxy of the machine", () => {
  it("holds the configured ports after a reload of the plugin", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-lifecycle-"))
    const stateDir = join(directory, "state")
    const configPath = join(directory, "flow.json")
    const httpPort = await freePort()
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          setup: {
            domain: "local.test",
            dnsIp: "127.0.0.1",
            projectsRoot: directory,
            httpPort,
            httpsPort: 0,
          },
        },
        null,
        2,
      ),
    )

    const first = await ensureMachineProxy({ stateDir, configPath })
    expect(first.status.running).toBe(true)
    expect(first.status.httpPort).toBe(httpPort)
    expect(first.status.errors).toEqual([])
    expect(readProxyState(stateDir)?.pid).toBe(process.pid)

    // The plugin is loaded again. The proxy of the first copy goes first, so
    // that the second copy takes the same ports and not the fallback ones.
    const second = await ensureMachineProxy({ stateDir, configPath })
    expect(second.status.running).toBe(true)
    expect(second.status.httpPort).toBe(httpPort)
    expect(second.status.errors).toEqual([])
    expect(second.status.fallback).toBe(false)

    // The port answers, and only one proxy listens on it.
    const answer = await ask(httpPort, "my-app.local.test")
    expect(answer.status).toBe(404)

    await closeMachineProxy(second)
    const afterClose = machineProxyStatus({ stateDir })
    expect(afterClose).toBeUndefined()
    await expect(ask(httpPort, "my-app.local.test")).rejects.toThrow()
  })

  it("does not start the proxy while the setup of the machine is incomplete", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-lifecycle-"))
    const configPath = join(directory, "flow.json")
    writeFileSync(configPath, JSON.stringify({ setup: { dnsIp: "127.0.0.1" } }, null, 2))

    const proxy = await ensureMachineProxy({
      stateDir: join(directory, "state"),
      configPath,
    })
    expect(proxy.status.running).toBe(false)
    expect(proxy.reason).toContain("not complete")
    expect(proxy.reason).toContain("local domain")
    expect(proxy.handle).toBeUndefined()
  })

  it("adopts the proxy of another process instead of starting a second one", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-lifecycle-"))
    const stateDir = join(directory, "state")
    const configPath = join(directory, "flow.json")
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          setup: {
            domain: "local.test",
            dnsIp: "127.0.0.1",
            projectsRoot: directory,
          },
        },
        null,
        2,
      ),
    )
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(
      join(stateDir, "proxy.json"),
      JSON.stringify({
        // The process of the parent is alive and it is not this one.
        pid: process.ppid,
        token: "another-run",
        httpPort: 8081,
        httpsPort: 8444,
        fallback: false,
        errors: [],
        notes: [],
        startedAt: Date.now(),
      }),
    )

    const proxy = await ensureMachineProxy({ stateDir, configPath })
    expect(proxy.external).toBe(true)
    expect(proxy.status.httpPort).toBe(8081)
    expect(proxy.status.httpsPort).toBe(8444)
    expect(proxy.handle).toBeUndefined()
  })
})
