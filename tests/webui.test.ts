import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { startProxy, type ProxyHandle } from "../proxy.ts"
import {
  parseWebServerEnv,
  readWebServerCredentials,
  webUiHostOf,
  webUiRouteOf,
  type WebUiRoute,
} from "../webui.ts"

const DOMAIN = "local.test"
const WEB_UI_HOST = "opencode.local.test"

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    if (cleanup) await cleanup()
  }
})

/** The web server of the machine. It answers with what it received. */
async function startWebServer(): Promise<{ port: number }> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(
        JSON.stringify({
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  )
  return { port }
}

type Answer = { status: number; body: string; headers: IncomingHttpHeaders }

/** A request that the proxy of the machine can answer. */
function ask(
  port: number,
  host: string,
  options: { path?: string; user?: string; password?: string; authorization?: string } = {},
): Promise<Answer> {
  const headers: Record<string, string> = { host }
  if (options.authorization !== undefined) {
    headers.authorization = options.authorization
  } else if (options.password !== undefined) {
    headers.authorization = `Basic ${Buffer.from(`${options.user ?? "flow"}:${options.password}`).toString("base64")}`
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, path: options.path ?? "/", method: "GET", headers },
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
    request.end()
  })
}

/** The proxy of the machine, with the route of the web UI. */
async function startProxyWithWebUi(
  route: Partial<WebUiRoute> & { port: number; envPath: string },
): Promise<{ handle: ProxyHandle; port: number }> {
  const directory = mkdtempSync(join(tmpdir(), "flow-webui-"))
  const handle = await startProxy({
    domain: DOMAIN,
    devDomain: "dev.local.test",
    httpPort: 0,
    httpsPort: 0,
    routesPath: join(directory, "routes.json"),
    caCertPath: join(directory, "ca.crt"),
    leafCertPath: join(directory, "leaf.crt"),
    leafKeyPath: join(directory, "leaf.key"),
    webUi: {
      host: WEB_UI_HOST,
      user: "flow",
      password: "secret-password",
      address: "127.0.0.1",
      ...route,
    },
  })
  cleanups.push(() => handle.close())
  return { handle, port: handle.status.httpPort ?? 0 }
}

describe("the web UI of OpenCode", () => {
  it("is served under the host of the domain of the machine", () => {
    expect(webUiHostOf("local.test")).toBe("opencode.local.test")
    expect(webUiHostOf("Local.Test")).toBe("opencode.local.test")
  })

  it("takes the route of the web UI from the settings of the machine", () => {
    const route = webUiRouteOf({ webUiPassword: "secret-password" }, DOMAIN)
    expect(route?.host).toBe(WEB_UI_HOST)
    expect(route?.user).toBe("opencode")
    expect(route?.address).toBe("10.10.10.27")
    expect(route?.port).toBe(9999)

    const own = webUiRouteOf(
      {
        webUiPassword: "secret-password",
        webUiHost: "opencode.machine.test",
        webUiUser: "me",
        webUiAddress: "10.10.10.30",
        webUiPort: 9000,
      },
      DOMAIN,
    )
    expect(own?.host).toBe("opencode.machine.test")
    expect(own?.user).toBe("me")
    expect(own?.address).toBe("10.10.10.30")
    expect(own?.port).toBe(9000)
  })

  it("has no route without a password", () => {
    expect(webUiRouteOf({}, DOMAIN)).toBeUndefined()
    expect(webUiRouteOf({ webUiHost: WEB_UI_HOST }, DOMAIN)).toBeUndefined()
  })

  it("reads the password of the web server of the machine", () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const path = join(directory, "web.env")
    writeFileSync(path, "# the password of the web server\nOPENCODE_PASSWORD=\"the-password\"\n")

    const credentials = readWebServerCredentials(path)
    expect(credentials?.user).toBe("opencode")
    expect(credentials?.password).toBe("the-password")

    // A file without the key, and a file that is not there.
    const empty = join(directory, "empty.env")
    writeFileSync(empty, "OPENCODE_USER=opencode\n")
    expect(readWebServerCredentials(empty)).toBeUndefined()
    expect(readWebServerCredentials(join(directory, "missing.env"))).toBeUndefined()
  })

  it("takes the password of the web server from the content of its file", () => {
    expect(parseWebServerEnv("OPENCODE_PASSWORD=secret\n")?.password).toBe("secret")
    expect(parseWebServerEnv("OPENCODE_PASSWORD='secret'\n")?.password).toBe("secret")
    expect(parseWebServerEnv("#OPENCODE_PASSWORD=secret\n")?.password).toBeUndefined()
    expect(parseWebServerEnv("")?.password).toBeUndefined()
  })
})

describe("the route of the web UI in the proxy", () => {
  it("sends the host of the web UI to the web server of the machine", async () => {
    const webServer = await startWebServer()
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const envPath = join(directory, "web.env")
    writeFileSync(envPath, "OPENCODE_PASSWORD=the-password\n")
    const { port } = await startProxyWithWebUi({ port: webServer.port, envPath })

    const answer = await ask(port, WEB_UI_HOST, { user: "flow", password: "secret-password" })
    expect(answer.status).toBe(200)
    const body = JSON.parse(answer.body) as { url: string; headers: Record<string, string> }
    expect(body.url).toBe("/")
    expect(body.headers["x-forwarded-host"]).toBe(WEB_UI_HOST)
  })

  it("asks for the user name and the password before it forwards anything", async () => {
    const webServer = await startWebServer()
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const envPath = join(directory, "web.env")
    writeFileSync(envPath, "OPENCODE_PASSWORD=the-password\n")
    const { port } = await startProxyWithWebUi({ port: webServer.port, envPath })

    const withoutPassword = await ask(port, WEB_UI_HOST)
    expect(withoutPassword.status).toBe(401)
    expect(withoutPassword.headers["www-authenticate"]).toContain("Basic")

    const withWrongPassword = await ask(port, WEB_UI_HOST, {
      user: "flow",
      password: "another-password",
    })
    expect(withWrongPassword.status).toBe(401)

    const withWrongUser = await ask(port, WEB_UI_HOST, {
      user: "another-user",
      password: "secret-password",
    })
    expect(withWrongUser.status).toBe(401)

    const withThePassword = await ask(port, WEB_UI_HOST, {
      user: "flow",
      password: "secret-password",
    })
    expect(withThePassword.status).toBe(200)
  })

  it("replaces the header of the browser with the credentials of the web server", async () => {
    const webServer = await startWebServer()
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const envPath = join(directory, "web.env")
    writeFileSync(envPath, "OPENCODE_PASSWORD=the-password\n")
    const { port } = await startProxyWithWebUi({ port: webServer.port, envPath })

    const answer = await ask(port, WEB_UI_HOST, { user: "flow", password: "secret-password" })
    const body = JSON.parse(answer.body) as { headers: Record<string, string> }
    const expected = Buffer.from("opencode:the-password").toString("base64")
    expect(body.headers.authorization).toBe(`Basic ${expected}`)
  })

  it("lets the header of the browser through when the file of the web server is not there", async () => {
    const webServer = await startWebServer()
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const envPath = join(directory, "missing.env")
    const { port } = await startProxyWithWebUi({ port: webServer.port, envPath })

    const answer = await ask(port, WEB_UI_HOST, { user: "flow", password: "secret-password" })
    expect(answer.status).toBe(200)
    const body = JSON.parse(answer.body) as { headers: Record<string, string> }
    const given = Buffer.from("flow:secret-password").toString("base64")
    expect(body.headers.authorization).toBe(`Basic ${given}`)
  })

  it("names the route of the web UI in the status of the proxy", async () => {
    const webServer = await startWebServer()
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const envPath = join(directory, "web.env")
    writeFileSync(envPath, "OPENCODE_PASSWORD=the-password\n")
    const { handle } = await startProxyWithWebUi({ port: webServer.port, envPath })

    const notes = handle.status.notes.join("\n")
    expect(notes).toContain(WEB_UI_HOST)
    expect(notes).toContain(`127.0.0.1:${webServer.port}`)
    expect(notes).toContain("asked once")
  })

  it("says that the web server asks the browser again when its file is not there", async () => {
    const webServer = await startWebServer()
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-env-"))
    const envPath = join(directory, "missing.env")
    const { handle } = await startProxyWithWebUi({ port: webServer.port, envPath })

    const notes = handle.status.notes.join("\n")
    expect(notes).toContain(WEB_UI_HOST)
    expect(notes).toContain("could not be read")
  })

  it("does not serve the host of the web UI without a route", async () => {
    const directory = mkdtempSync(join(tmpdir(), "flow-webui-none-"))
    const handle = await startProxy({
      domain: DOMAIN,
      devDomain: "dev.local.test",
      httpPort: 0,
      httpsPort: 0,
      routesPath: join(directory, "routes.json"),
      caCertPath: join(directory, "ca.crt"),
      leafCertPath: join(directory, "leaf.crt"),
      leafKeyPath: join(directory, "leaf.key"),
    })
    cleanups.push(() => handle.close())

    const answer = await ask(handle.status.httpPort ?? 0, WEB_UI_HOST)
    expect(answer.status).toBe(404)
  })
})
