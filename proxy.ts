import { randomUUID, timingSafeEqual } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer, request as httpRequest } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import type { ClientRequest, IncomingMessage, Server, ServerResponse } from "node:http"
import { dirname, join } from "node:path"
import type { Duplex } from "node:stream"
import { fileURLToPath } from "node:url"
import { FLOW_STATE_DIR, loadMachineSetup } from "./config.ts"
import { ensureCertificateAuthority } from "./ca.ts"
import { findRoute, hostForRoute, loadRoutes, matchHost, routesPath } from "./routes.ts"
import { CA_DIR, devDomainOf, missingSetupQuestions } from "./setup.ts"
import type { CommandRunner } from "./runner.ts"
import type { PreviewRoute, ProxyStatus, SetupConfig } from "./types.ts"
import { readWebServerCredentials, webUiRouteOf, type WebUiRoute } from "./webui.ts"

/**
 * The reverse proxy of the previews.
 *
 * It runs inside the server of OpenCode, it terminates TLS with the
 * certificate of the machine and it sends every request to the preview
 * server that was registered for the hostname of the request.
 *
 * `<project>.<domain>` is the production preview of a project,
 * `<project>.dev.<domain>` is its development preview.
 */

export type ProxyOptions = {
  /** The local domain of the machine. */
  domain: string
  /** The domain of the development previews. */
  devDomain: string
  /** The port of the HTTP proxy. */
  httpPort: number
  /** The port of the HTTPS proxy. */
  httpsPort: number
  /** The port the proxy takes when the HTTP port cannot be bound. */
  fallbackHttpPort?: number
  /** The port the proxy takes when the HTTPS port cannot be bound. */
  fallbackHttpsPort?: number
  /** The password of the proxy. Without it the proxy is open. */
  password?: string
  /** The file of the registry of the previews. */
  routesPath: string
  /** The root certificate of the machine. */
  caCertPath: string
  /** The certificate of the proxy. */
  leafCertPath: string
  /** The private key of the certificate of the proxy. */
  leafKeyPath: string
  /** The seconds a preview may take before the proxy gives up. */
  upstreamTimeoutMs?: number
  /**
   * The milliseconds the proxy waits for the port of the machine before it
   * takes the fallback port.
   *
   * A reload of the plugin is not a failure of the machine: the instance
   * that runs before hands its ports over after a moment.
   */
  bindRetryMs?: number
  /**
   * The web UI of OpenCode, when the machine serves it.
   *
   * It is a route of the proxy and not a preview: there is no container, no
   * image and no build, and it is not in the registry of the previews.
   */
  webUi?: WebUiRoute
}

export type ProxyHandle = {
  status: ProxyStatus
  /** Stop the proxy. */
  close: () => Promise<void>
}

/** The headers that belong to one connection and never to the message. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
])

/**
 * The part of a server the proxy uses.
 *
 * The HTTP server and the HTTPS server are different types in Node, and the
 * proxy needs the same handful of methods from both of them.
 */
type ProxyServer = Pick<
  Server,
  "listen" | "address" | "close" | "once" | "removeListener" | "listening" | "on" | "closeAllConnections"
>

/** The hostname of a request, without the port. */
export function normalizeHost(host: string | undefined): string {
  if (!host) return ""
  const value = host.trim().toLowerCase()
  if (value.startsWith("[")) {
    // An IPv6 address in brackets: [::1]:8080
    const end = value.indexOf("]")
    return end === -1 ? value : value.slice(0, end + 1)
  }
  const colon = value.indexOf(":")
  return colon === -1 ? value : value.slice(0, colon)
}

/**
 * The host of an origin, without its port.
 *
 * The origin of a browser is a scheme, a host and a port. The origin `null`
 * of a page that runs in a sandbox has no host at all, and neither has a
 * value that is not an origin.
 */
export function hostOfOrigin(origin: string): string {
  try {
    return normalizeHost(new URL(origin).host)
  } catch {
    return ""
  }
}

/**
 * May the upgrade come from this origin?
 *
 * The origin of the request is compared with the host of the route: a page
 * of another site must not be able to open a socket to a preview of the
 * machine. A request without an origin comes from a client that is not a
 * browser, and it is allowed: a browser always sends the origin of the page
 * that opens the socket.
 */
export function isOriginAllowed(origin: string | undefined, host: string): boolean {
  const value = origin?.trim()
  if (!value) return true
  const originHost = hostOfOrigin(value)
  if (!originHost) return false
  return originHost === normalizeHost(host)
}

/** Compare two secrets without telling how much of them is equal. */
export function secretEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8")
  const b = Buffer.from(right, "utf8")
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * The credentials of a request that carries a Basic Auth header.
 *
 * The header comes from the outside, so it is only read when it is a Basic
 * header with a value that decodes.
 */
export function basicCredentials(
  request: IncomingMessage,
): { user: string; password: string } | undefined {
  const header = request.headers.authorization
  if (!header || !header.toLowerCase().startsWith("basic ")) return undefined
  const encoded = header.slice(6).trim()
  let decoded = ""
  try {
    decoded = Buffer.from(encoded, "base64").toString("utf8")
  } catch {
    return undefined
  }
  const separator = decoded.indexOf(":")
  if (separator === -1) return { user: "", password: decoded }
  return { user: decoded.slice(0, separator), password: decoded.slice(separator + 1) }
}

/**
 * Is the request allowed to pass?
 *
 * Without a password every request passes. With a password the request has
 * to carry it; the name of the user does not matter.
 */
export function isAuthorized(request: IncomingMessage, password: string | undefined): boolean {
  if (!password) return true
  const credentials = basicCredentials(request)
  if (!credentials) return false
  return secretEquals(credentials.password, password)
}

/**
 * Is the request allowed to pass, with the user name and the password?
 *
 * The web UI of OpenCode asks for both of them. The name of the user is
 * compared like the password, so that the answer of the browser is not read
 * by the time it takes.
 */
export function isAuthorizedAs(
  request: IncomingMessage,
  user: string | undefined,
  password: string | undefined,
): boolean {
  if (!password) return true
  const credentials = basicCredentials(request)
  if (!credentials) return false
  if (user && !secretEquals(credentials.user, user)) return false
  return secretEquals(credentials.password, password)
}

/** The `Authorization` header that carries the credentials. */
export function basicAuthorization(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`
}

/**
 * The text of a page, without the meaning of the markup.
 *
 * The host of the request and the names of the routes come from the outside,
 * so they never go into the page as they are.
 */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

/** The page that says that the hostname is not known. */
export function unknownHostPage(
  host: string,
  domain: string,
  devDomain: string,
  routes: PreviewRoute[],
): string {
  const known = routes
    .map(
      (route) =>
        `<li><code>${escapeHtml(hostForRoute(route, domain, devDomain))}</code> &mdash; ${escapeHtml(route.kind)} preview on port ${route.port}</li>`,
    )
    .join("\n")
  const list = known
    ? `<p>The routes that are known:</p>\n<ul>\n${known}\n</ul>`
    : `<p>No preview is registered yet.</p>`
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Unknown host</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; line-height: 1.5; color: #1a1a1a; background: #ffffff; }
  main { max-width: 40rem; margin: 0 auto; }
  h1 { font-size: 1.4rem; }
  code { background: #f0f0f0; padding: 0.1rem 0.3rem; border-radius: 3px; }
  li { margin: 0.2rem 0; }
</style>
</head>
<body>
<main>
<h1>This host is not known</h1>
<p>The proxy of the machine does not know the host <code>${escapeHtml(host)}</code>.</p>
${list}
<p>Register a preview with the tool <code>flow_preview</code>.</p>
</main>
</body>
</html>
`
}

/** The page that says that the preview server does not answer. */
export function upstreamDownPage(host: string, port: number, reason: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The preview does not answer</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; line-height: 1.5; color: #1a1a1a; background: #ffffff; }
  main { max-width: 40rem; margin: 0 auto; }
  h1 { font-size: 1.4rem; }
  code { background: #f0f0f0; padding: 0.1rem 0.3rem; border-radius: 3px; }
</style>
</head>
<body>
<main>
<h1>The preview does not answer</h1>
<p>The preview server for <code>${escapeHtml(host)}</code> on port ${port} does not answer.</p>
<p>Reason: ${escapeHtml(reason)}</p>
<p>Start the preview server, or check that it listens on the port that was registered.</p>
</main>
</body>
</html>
`
}

/**
 * The headers of a page of the proxy.
 *
 * The pages carry nothing but their own text, so nothing of the outside may
 * come into them.
 */
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
}

/** The headers of the request, for the upstream. */
export function forwardedHeaders(
  request: IncomingMessage,
  route: PreviewRoute,
  scheme: "http" | "https",
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(key)) continue
    headers[key] = value
  }
  headers.host = `127.0.0.1:${route.port}`
  const client = request.socket.remoteAddress ?? ""
  const previous = request.headers["x-forwarded-for"]
  headers["x-forwarded-for"] = previous ? `${previous}, ${client}` : client
  headers["x-forwarded-proto"] = scheme
  headers["x-forwarded-host"] = request.headers.host ?? ""
  return headers
}

/** Send the request to the preview server and pass the answer back. */
export function proxyRequest(
  request: IncomingMessage,
  response: ServerResponse,
  route: PreviewRoute,
  options: ProxyOptions,
  scheme: "http" | "https",
  host: string,
): void {
  const timeoutMs = options.upstreamTimeoutMs ?? 30_000
  const upstream = httpRequest(
    {
      host: "127.0.0.1",
      port: route.port,
      method: request.method,
      path: request.url,
      headers: forwardedHeaders(request, route, scheme),
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
      upstreamResponse.pipe(response)
    },
  )
  upstream.setTimeout(timeoutMs, () => {
    upstream.destroy(
      new Error(`The preview did not answer within ${Math.round(timeoutMs / 1000)} seconds.`),
    )
  })
  upstream.on("error", (error: Error) => {
    if (response.headersSent) {
      response.destroy()
      return
    }
    response.writeHead(502, PAGE_HEADERS)
    response.end(upstreamDownPage(host, route.port, error.message))
  })
  request.pipe(upstream)
}

/**
 * The headers of the request, for the web server of the machine.
 *
 * The `Authorization` header of the browser is replaced with the credentials
 * of the web server when its file can be read, so that the browser is asked
 * once and not twice. When the file cannot be read, the header of the
 * browser goes through unchanged and the web server asks the browser for its
 * own login.
 */
export function webUiHeaders(
  request: IncomingMessage,
  route: WebUiRoute,
  scheme: "http" | "https",
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(key)) continue
    headers[key] = value
  }
  const client = request.socket.remoteAddress ?? ""
  const previous = request.headers["x-forwarded-for"]
  headers["x-forwarded-for"] = previous ? `${previous}, ${client}` : client
  headers["x-forwarded-proto"] = scheme
  headers["x-forwarded-host"] = request.headers.host ?? ""
  const credentials = readWebServerCredentials(route.envPath)
  if (credentials) {
    headers.authorization = basicAuthorization(credentials.user, credentials.password)
  }
  return headers
}

/** The page that says that the web server of the machine does not answer. */
export function webUiDownPage(
  host: string,
  address: string,
  port: number,
  reason: string,
): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The web UI does not answer</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 2rem; line-height: 1.5; color: #1a1a1a; background: #ffffff; }
  main { max-width: 40rem; margin: 0 auto; }
  h1 { font-size: 1.4rem; }
  code { background: #f0f0f0; padding: 0.1rem 0.3rem; border-radius: 3px; }
</style>
</head>
<body>
<main>
<h1>The web UI of OpenCode does not answer</h1>
<p>The web server of the machine for <code>${escapeHtml(host)}</code> on <code>${escapeHtml(address)}:${escapeHtml(String(port))}</code> does not answer.</p>
<p>Reason: ${escapeHtml(reason)}</p>
<p>Start the web server of the machine, or check that it listens on the address and the port that are configured.</p>
</main>
</body>
</html>
`
}

/** Send the request to the web server of the machine and pass the answer back. */
export function proxyWebUiRequest(
  request: IncomingMessage,
  response: ServerResponse,
  route: WebUiRoute,
  scheme: "http" | "https",
  host: string,
  timeoutMs = 30_000,
): void {
  const upstream = httpRequest(
    {
      host: route.address,
      port: route.port,
      method: request.method,
      path: request.url,
      headers: webUiHeaders(request, route, scheme),
    },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
      upstreamResponse.pipe(response)
    },
  )
  upstream.setTimeout(timeoutMs, () => {
    upstream.destroy(
      new Error(`The web server of the machine did not answer within ${Math.round(timeoutMs / 1000)} seconds.`),
    )
  })
  upstream.on("error", (error: Error) => {
    if (response.headersSent) {
      response.destroy()
      return
    }
    response.writeHead(502, PAGE_HEADERS)
    response.end(webUiDownPage(host, route.address, route.port, error.message))
  })
  request.pipe(upstream)
}

/**
 * The path of the certificate of the machine, under `ca.<domain>`.
 *
 * The certificate stays at a direct path, so that a browser can download it
 * before it trusts it.
 */
export const CA_CERTIFICATE_PATH = "/ca.crt"

/** One step of the instructions of the page of the certificate authority. */
type CaStep = {
  /** The text of the step. */
  text: string
  /** The command of the step, when it has one. */
  command?: string
}

/** The instructions of the page, for every device and every browser. */
const CA_INSTRUCTIONS: { title: string; steps: CaStep[] }[] = [
  {
    title: "iPhone and iPad",
    steps: [
      {
        text: "Download the certificate of the machine with the link above.",
      },
      {
        text: "Open the file on the device and install the profile when the device asks for it.",
      },
      {
        text: "Open Settings, then General, then VPN and Device Management, and trust the profile of the certificate.",
      },
      {
        text: "Open Settings, then General, then About, then Certificate Trust Settings, and turn the trust of the certificate of the machine on.",
      },
      {
        text: "Open the preview again in Safari.",
      },
    ],
  },
  {
    title: "Android",
    steps: [
      {
        text: "Download the certificate of the machine with the link above and move the file to the folder Downloads of the device.",
      },
      {
        text: "Open Settings, then Security, then Encryption and credentials, then Install a certificate, then CA certificate.",
      },
      {
        text: "Choose the file flow-local-ca.crt and confirm it with the pin of the device.",
      },
      {
        text: "Some devices ask for a screen lock before they install the certificate.",
      },
    ],
  },
  {
    title: "Linux",
    steps: [
      {
        text: "Download the certificate of the machine with the link above, and give it to the trust store of the system:",
        command:
          "sudo cp flow-local-ca.crt /usr/local/share/ca-certificates/flow-local-ca.crt\nsudo update-ca-certificates",
      },
      {
        text: "Firefox and Chromium keep their own store on Linux. Give the certificate to it as well:",
        command:
          'certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n "Flow local CA" -i flow-local-ca.crt',
      },
    ],
  },
  {
    title: "Windows",
    steps: [
      {
        text: "Download the certificate of the machine with the link above and open the file.",
      },
      {
        text: "Choose Install Certificate, then Local Machine (the administrator asks for the password) or Current User.",
      },
      {
        text: "Choose Place all certificates in the following store, then Trusted Root Certification Authorities.",
      },
      {
        text: "Choose Finish, then start the browser again.",
      },
    ],
  },
  {
    title: "macOS",
    steps: [
      {
        text: "Download the certificate of the machine with the link above and open the Keychain Access.",
      },
      {
        text: "Choose the keychain System, then drag the file into the keychain.",
      },
      {
        text: "The command does the same thing:",
        command:
          "sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain flow-local-ca.crt",
      },
      {
        text: "Double click the certificate in the keychain, turn Always Trust on, and start the browsers again.",
      },
    ],
  },
  {
    title: "Chrome",
    steps: [
      {
        text: "Download the certificate of the machine with the link above.",
      },
      {
        text: "Open chrome://settings/security and choose Manage certificates.",
      },
      {
        text: "Choose the tab Authorities, then Import, and select the file flow-local-ca.crt.",
      },
      {
        text: "Turn Trust this certificate for identifying websites on, choose OK, and start Chrome again.",
      },
      {
        text: "On macOS and on Windows, Chrome uses the store of the system when it is there: the steps of macOS or of Windows are enough.",
      },
    ],
  },
  {
    title: "Firefox",
    steps: [
      {
        text: "Download the certificate of the machine with the link above.",
      },
      {
        text: "Open Settings, then Privacy and Security, and scroll to Certificates.",
      },
      {
        text: "Choose View Certificates, then the tab Authorities, then Import, and select the file flow-local-ca.crt.",
      },
      {
        text: "Turn Trust this CA to identify websites on, choose OK, and start Firefox again.",
      },
    ],
  },
  {
    title: "Safari",
    steps: [
      {
        text: "Safari on macOS uses the keychain of the system: the steps of macOS are enough.",
      },
      {
        text: "Safari on the iPhone and the iPad uses the profile of the device: the steps of the iPhone and the iPad are enough.",
      },
      {
        text: "Start Safari again after the certificate is trusted.",
      },
    ],
  },
  {
    title: "Edge",
    steps: [
      {
        text: "Download the certificate of the machine with the link above.",
      },
      {
        text: "Open edge://settings/privacy, choose Security, then Manage certificates.",
      },
      {
        text: "Choose the tab Authorities, then Import, and select the file flow-local-ca.crt.",
      },
      {
        text: "Turn Trust this certificate for identifying websites on, choose OK, and start Edge again.",
      },
      {
        text: "On Windows, Edge uses the store of the system when it is there: the steps of Windows are enough.",
      },
    ],
  },
]

/**
 * The page of the certificate authority of the machine.
 *
 * It says how to install the certificate on every device and every browser
 * that opens a preview of the machine. The text is static: nothing of the
 * outside comes into the page, and the certificate stays at a direct path.
 */
export function caPage(domain: string): string {
  const sections = CA_INSTRUCTIONS.map((section) => {
    const steps = section.steps
      .map((step) => {
        const command = step.command
          ? `\n<pre><code>${escapeHtml(step.command)}</code></pre>`
          : ""
        return `  <li>${escapeHtml(step.text)}${command}</li>`
      })
      .join("\n")
    const download = `<p><a href="${CA_CERTIFICATE_PATH}" download="flow-local-ca.crt">Download the certificate of the machine for ${escapeHtml(section.title)}</a></p>`
    return `<section>\n<h2>${escapeHtml(section.title)}</h2>\n${download}\n<ol>\n${steps}\n</ol>\n</section>`
  }).join("\n")

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>The certificate of the machine</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; padding: 2rem 1rem; line-height: 1.6; color: #1a1a1a; background: #ffffff; }
  main { max-width: 46rem; margin: 0 auto; }
  h1 { font-size: 1.6rem; line-height: 1.3; margin: 0 0 1rem; }
  h2 { font-size: 1.15rem; line-height: 1.3; margin: 2rem 0 0.5rem; }
  p { margin: 0.5rem 0; }
  li { margin: 0.5rem 0; }
  a { color: #005ea8; }
  a:focus { outline: 3px solid #005ea8; outline-offset: 2px; }
  pre { background: #f2f2f2; border: 1px solid #d0d0d0; border-radius: 4px; padding: 0.75rem; overflow-x: auto; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.95em; }
</style>
</head>
<body>
<main>
<h1>Trust the certificate of the machine</h1>
<p>The previews of this machine are served with the certificate of the machine, so that a browser of the machine trusts them without a warning. The previews live under <code>&lt;project&gt;.${escapeHtml(domain)}</code> and <code>&lt;project&gt;.dev.${escapeHtml(domain)}</code>.</p>
<p>Install the certificate of the machine on every device and in every browser that opens a preview. The file is the same everywhere: <code>flow-local-ca.crt</code>.</p>
<p><a href="${CA_CERTIFICATE_PATH}" download="flow-local-ca.crt">Download the certificate of the machine</a></p>
<p>The download needs no password. This host is the only one that is open, so that a browser that does not trust the certificate of the machine yet can get it before it trusts it. The previews and the web UI of OpenCode keep their password.</p>
${sections}
</main>
</body>
</html>
`
}

/**
 * The page of the certificate authority of the machine.
 *
 * The root of the host holds the instructions, and the certificate itself
 * stays at a direct path, so that a browser can read the page before it
 * trusts the certificate.
 */
export function serveCaPage(
  request: IncomingMessage,
  response: ServerResponse,
  options: ProxyOptions,
): void {
  const path = (request.url ?? "/").split("?")[0] ?? "/"
  if (path === CA_CERTIFICATE_PATH) {
    serveCaCertificate(request, response, options)
    return
  }
  if (path !== "/" && path !== "") {
    response.writeHead(404, PAGE_HEADERS)
    response.end(
      `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Not found</title>\n</head>\n<body>\n<main>\n<h1>This page does not exist</h1>\n<p>The certificate of the machine is at <code>${CA_CERTIFICATE_PATH}</code>.</p>\n</main>\n</body>\n</html>\n`,
    )
    return
  }
  response.writeHead(200, PAGE_HEADERS)
  if (request.method === "HEAD") {
    response.end()
    return
  }
  response.end(caPage(options.domain))
}

/** The certificate of the machine, for the browser that downloads it. */
export function serveCaCertificate(
  request: IncomingMessage,
  response: ServerResponse,
  options: ProxyOptions,
): void {
  let certificate: string
  try {
    certificate = readFileSync(options.caCertPath, "utf8")
  } catch (error) {
    response.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" })
    response.end(
      `The certificate of the machine could not be read: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    return
  }
  response.writeHead(200, {
    "Content-Type": "application/x-x509-ca-cert",
    "Content-Disposition": `attachment; filename="flow-local-ca.crt"`,
    "Content-Length": Buffer.byteLength(certificate),
    "Cache-Control": "no-store",
  })
  if (request.method === "HEAD") {
    response.end()
    return
  }
  response.end(certificate)
}

/** The handler of the requests of the proxy. */
export function createRequestHandler(
  options: ProxyOptions,
  scheme: "http" | "https",
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request, response) => {
    const host = normalizeHost(request.headers.host)
    // The host of the certificate is open. A browser that does not trust the
    // certificate of the machine yet cannot answer a password prompt, and it
    // has to be able to download the certificate before it trusts it. The
    // password of the proxy protects the previews and the web UI of
    // OpenCode, and not the certificate of the machine.
    if (host === `ca.${options.domain}`) {
      serveCaPage(request, response, options)
      return
    }
    if (!isAuthorized(request, options.password)) {
      response.writeHead(401, {
        "WWW-Authenticate": 'Basic realm="flow"',
        "Content-Type": "text/plain; charset=utf-8",
      })
      response.end("The proxy of the machine asks for a password.\n")
      return
    }
    // The web UI of OpenCode is a route of the proxy and not a preview. It
    // asks for its own user name and its own password before it forwards
    // anything to the web server of the machine.
    const webUi = options.webUi
    if (webUi && host === webUi.host) {
      if (!isAuthorizedAs(request, webUi.user, webUi.password)) {
        response.writeHead(401, {
          "WWW-Authenticate": 'Basic realm="opencode"',
          "Content-Type": "text/plain; charset=utf-8",
        })
        response.end("The web UI of OpenCode asks for a user name and a password.\n")
        return
      }
      proxyWebUiRequest(request, response, webUi, scheme, host, options.upstreamTimeoutMs ?? 30_000)
      return
    }
    const registry = loadRoutes(options.routesPath)
    const match = matchHost(host, options.domain, options.devDomain)
    const route = match ? findRoute(registry, match.project, match.kind) : undefined
    if (!route) {
      response.writeHead(404, PAGE_HEADERS)
      response.end(unknownHostPage(host, options.domain, options.devDomain, registry.routes))
      return
    }
    proxyRequest(request, response, route, options, scheme, host)
  }
}

/**
 * Pass the upgrade of the client through to the upstream.
 *
 * The socket of the client and the socket of the upstream are bound to each
 * other, and a closed browser never leaves the upstream with a socket.
 */
function pipeUpgrade(upstream: ClientRequest, socket: Duplex, head: Buffer): void {
  upstream.on("upgrade", (upstreamResponse, upstreamSocket, upstreamHead) => {
    const status = `HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? "Switching Protocols"}`
    const raw = upstreamResponse.rawHeaders
    const lines: string[] = []
    for (let index = 0; index < raw.length; index += 2) {
      lines.push(`${raw[index]}: ${raw[index + 1] ?? ""}`)
    }
    socket.write(`${status}\r\n${lines.join("\r\n")}\r\n\r\n`)
    if (upstreamHead && upstreamHead.length > 0) upstreamSocket.unshift(upstreamHead)
    upstreamSocket.pipe(socket).pipe(upstreamSocket)
    // A closed browser must not leave the preview server with a socket.
    socket.on("close", () => upstreamSocket.destroy())
  })
  upstream.on("response", (upstreamResponse) => {
    const status = `HTTP/1.1 ${upstreamResponse.statusCode ?? 502} ${upstreamResponse.statusMessage ?? "Bad Gateway"}`
    socket.write(`${status}\r\nConnection: close\r\n\r\n`)
    upstreamResponse.pipe(socket)
    socket.end()
  })
  upstream.on("error", () => {
    socket.destroy()
  })
  if (head && head.length > 0) upstream.write(head)
  upstream.end()
}

/**
 * The headers of an upgrade, for the web server of the machine.
 *
 * The headers of an upgrade are not the headers of a request: the ones of
 * the connection stay, so that the upgrade itself works.
 */
export function webUiUpgradeHeaders(
  request: IncomingMessage,
  route: WebUiRoute,
  scheme: "http" | "https",
): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined) continue
    headers[key] = value
  }
  headers["x-forwarded-proto"] = scheme
  headers["x-forwarded-host"] = request.headers.host ?? ""
  const client = request.socket.remoteAddress ?? ""
  const previous = request.headers["x-forwarded-for"]
  headers["x-forwarded-for"] = previous ? `${previous}, ${client}` : client
  const credentials = readWebServerCredentials(route.envPath)
  if (credentials) {
    headers.authorization = basicAuthorization(credentials.user, credentials.password)
  }
  return headers
}

/** The names of the statuses that the proxy answers with. */
const STATUS_TEXT: Record<number, string> = {
  400: "Bad Request",
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not Found",
}

/**
 * The answer of the proxy to an upgrade that it refuses.
 *
 * The answer goes into the socket of the client, and the socket ends after
 * it: the client reads the answer and the connection closes. The text says
 * what happened and what to do, without a code and without a jargon.
 */
function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  const body = `${reason}\n`
  const lines = [
    `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}`,
    "Content-Type: text/plain; charset=utf-8",
    `Content-Length: ${Buffer.byteLength(body)}`,
    "Connection: close",
  ]
  socket.end(`${lines.join("\r\n")}\r\n\r\n${body}`)
}

/** The handler of the WebSocket upgrades of the proxy. */
export function createUpgradeHandler(
  options: ProxyOptions,
  scheme: "http" | "https",
): (request: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (request, socket, head) => {
    const host = normalizeHost(request.headers.host)
    // The host of the certificate serves nothing but the certificate and its
    // instructions. It has no upgrade, and it is never a way into a
    // preview.
    if (host === `ca.${options.domain}`) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    const webUi = options.webUi
    if (webUi && host === webUi.host) {
      if (!isAuthorizedAs(request, webUi.user, webUi.password)) {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm="opencode"\r\nConnection: close\r\n\r\n',
        )
        socket.destroy()
        return
      }
      const upstream = httpRequest({
        host: webUi.address,
        port: webUi.port,
        method: request.method,
        path: request.url,
        headers: webUiUpgradeHeaders(request, webUi, scheme),
      })
      pipeUpgrade(upstream, socket, head)
      return
    }
    const registry = loadRoutes(options.routesPath)
    const match = matchHost(host, options.domain, options.devDomain)
    const route = match ? findRoute(registry, match.project, match.kind) : undefined
    if (!route) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }
    // The origin of the upgrade is compared with the host of the route. A
    // browser sends the origin of the page that opens the socket, and a page
    // of another site must not be able to open a socket to a preview of the
    // machine. The password of the proxy cannot help here: a browser sends
    // no Authorization header on a WebSocket handshake.
    if (!isOriginAllowed(request.headers.origin, host)) {
      refuseUpgrade(
        socket,
        403,
        "This preview does not open a WebSocket for a page of another site. Serve the page from the preview itself.",
      )
      return
    }
    const headers: Record<string, string | string[]> = {}
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined) continue
      headers[key] = value
    }
    headers.host = `127.0.0.1:${route.port}`
    headers["x-forwarded-proto"] = scheme
    headers["x-forwarded-host"] = request.headers.host ?? ""
    const client = request.socket.remoteAddress ?? ""
    const previous = request.headers["x-forwarded-for"]
    headers["x-forwarded-for"] = previous ? `${previous}, ${client}` : client

    const upstream = httpRequest({
      host: "127.0.0.1",
      port: route.port,
      method: request.method,
      path: request.url,
      headers,
    })
    pipeUpgrade(upstream, socket, head)
  }
}

/**
 * Keep the sockets of the upgrades, so that the proxy can close them when it
 * stops. A server waits for every open socket before it is closed.
 */
function trackUpgrades(
  server: ProxyServer,
  handler: (request: IncomingMessage, socket: Duplex, head: Buffer) => void,
  upgrades: Set<Duplex>,
): void {
  server.on("upgrade", (request, socket, head) => {
    upgrades.add(socket)
    socket.on("close", () => upgrades.delete(socket))
    handler(request, socket, head)
  })
}

/**
 * Keep the sockets of the connections, so that the proxy can end them when it
 * stops.
 *
 * A server waits for every open connection before it is closed, and the
 * connections of a proxy are the keep-alive connections of the browsers. The
 * close of the proxy ends them instead of waiting for them, so that the
 * ports of the machine are free the moment the proxy stops.
 */
function trackConnections(server: ProxyServer, connections: Set<Duplex>): void {
  server.on("connection", (socket) => {
    connections.add(socket)
    socket.on("close", () => connections.delete(socket))
  })
}

function listenOn(server: ProxyServer, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener("listening", onListening)
      reject(error)
    }
    const onListening = () => {
      server.removeListener("error", onError)
      resolve()
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port)
  })
}

function boundPort(server: ProxyServer, fallback: number): number {
  const address = server.address()
  if (address && typeof address === "object") return address.port
  return fallback
}

/** The milliseconds between two tries of the same port. */
const BIND_RETRY_STEP_MS = 100

/** The milliseconds a bind waits for the port of the machine by default. */
export const BIND_RETRY_MS = 2_000

type ListenResult = {
  /** The server that listens. */
  server?: ProxyServer
  /** The port it listens on. */
  port?: number
  /** True when the proxy took the fallback port. */
  fallback: boolean
  /** True when the port was busy and the proxy took it over after waiting. */
  takenOver: boolean
  /** The reason the port could not be bound. */
  error?: string
}

/**
 * Bind the port of the machine, and take the fallback port when it stays busy.
 *
 * A reload of the plugin is not a failure of the machine: the instance of the
 * plugin that runs before hands its ports over after a moment. The proxy
 * waits for the port of the machine and takes it over, and it only takes the
 * fallback port when the port stays busy.
 *
 * Every try uses a server of its own: a server that could not bind a port
 * does not always bind another one.
 */
async function listenWithFallback(
  create: () => ProxyServer,
  port: number,
  fallback: number | undefined,
  label: string,
  options: { retryMs?: number } = {},
): Promise<ListenResult> {
  const deadline = Date.now() + (options.retryMs ?? BIND_RETRY_MS)
  let reason = ""
  let tries = 0
  while (true) {
    tries += 1
    const server = create()
    try {
      await listenOn(server, port)
      return { server, port: boundPort(server, port), fallback: false, takenOver: tries > 1 }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
      if (Date.now() >= deadline) break
      await new Promise((resolve) => setTimeout(resolve, BIND_RETRY_STEP_MS))
    }
  }
  if (fallback !== undefined && fallback !== port) {
    const server = create()
    try {
      await listenOn(server, fallback)
      return { server, port: boundPort(server, fallback), fallback: true, takenOver: false }
    } catch (secondError) {
      const secondReason = secondError instanceof Error ? secondError.message : String(secondError)
      return {
        fallback: true,
        takenOver: false,
        error: `The ${label} port ${port} could not be bound (${reason}) and the fallback port ${fallback} could not be bound either (${secondReason}).`,
      }
    }
  }
  return { fallback: false, takenOver: false, error: `The ${label} port ${port} could not be bound: ${reason}` }
}

/**
 * Start the proxy.
 *
 * When a privileged port cannot be bound, the proxy waits for it and takes it
 * over. It only takes the fallback port when the port of the machine stays
 * busy, and it says so, instead of staying silent.
 */
export async function startProxy(options: ProxyOptions): Promise<ProxyHandle> {
  const status: ProxyStatus = { running: false, fallback: false, errors: [], notes: [] }
  const servers: ProxyServer[] = []
  const upgrades = new Set<Duplex>()
  const connections = new Set<Duplex>()

  // The web UI of OpenCode is a route of the proxy. The status names it with
  // its host and the address and the port of the web server of the machine.
  if (options.webUi) {
    const credentials = readWebServerCredentials(options.webUi.envPath)
    status.notes.push(
      `The web UI of OpenCode is served under ${options.webUi.host}. The web server of the machine listens on ${options.webUi.address}:${options.webUi.port}.`,
    )
    status.notes.push(
      credentials
        ? "The proxy replaces the credentials of the browser with the ones of the web server, so that the browser is asked once and not twice."
        : `The file ${options.webUi.envPath} could not be read: the web server of the machine asks the browser for its own login.`,
    )
  }

  const httpServer = () => {
    const server = createHttpServer(createRequestHandler(options, "http"))
    trackUpgrades(server, createUpgradeHandler(options, "http"), upgrades)
    trackConnections(server, connections)
    return server
  }
  const httpResult = await listenWithFallback(
    httpServer,
    options.httpPort,
    options.fallbackHttpPort,
    "HTTP",
    { retryMs: options.bindRetryMs },
  )
  if (httpResult.server) servers.push(httpResult.server)
  if (httpResult.error) {
    status.errors.push(httpResult.error)
  } else {
    status.httpPort = httpResult.port
    if (httpResult.fallback) {
      status.fallback = true
      status.notes.push(
        `The HTTP port ${options.httpPort} could not be bound, the proxy listens on ${httpResult.port} instead.`,
      )
    } else if (httpResult.takenOver) {
      status.notes.push(
        `The HTTP port ${options.httpPort} was busy, the proxy waited for it and took it over.`,
      )
    }
  }

  let certificate: Buffer
  let key: Buffer
  try {
    certificate = readFileSync(options.leafCertPath)
    key = readFileSync(options.leafKeyPath)
  } catch (error) {
    status.errors.push(
      `The HTTPS proxy could not be started, because the certificate of the machine is missing: ${error instanceof Error ? error.message : String(error)}`,
    )
    status.running = status.httpPort !== undefined
    return { status, close: () => closeServers(servers, upgrades, connections) }
  }

  const httpsServer = () => {
    const server = createHttpsServer(
      { cert: certificate, key },
      createRequestHandler(options, "https"),
    )
    trackUpgrades(server, createUpgradeHandler(options, "https"), upgrades)
    trackConnections(server, connections)
    return server
  }
  const httpsResult = await listenWithFallback(
    httpsServer,
    options.httpsPort,
    options.fallbackHttpsPort,
    "HTTPS",
    { retryMs: options.bindRetryMs },
  )
  if (httpsResult.server) servers.push(httpsResult.server)
  if (httpsResult.error) {
    status.errors.push(httpsResult.error)
  } else {
    status.httpsPort = httpsResult.port
    if (httpsResult.fallback) {
      status.fallback = true
      status.notes.push(
        `The HTTPS port ${options.httpsPort} could not be bound, the proxy listens on ${httpsResult.port} instead.`,
      )
    } else if (httpsResult.takenOver) {
      status.notes.push(
        `The HTTPS port ${options.httpsPort} was busy, the proxy waited for it and took it over.`,
      )
    }
  }

  status.running = status.httpPort !== undefined || status.httpsPort !== undefined
  return { status, close: () => closeServers(servers, upgrades, connections) }
}

/** The milliseconds a close waits for a server before it gives up. */
const CLOSE_TIMEOUT_MS = 2_000

/**
 * Close one server of the proxy.
 *
 * The server stops listening at once: the listening socket is free the moment
 * the close is called. The callback of the close only comes when every open
 * connection is ended, and the connections are ended before it.
 */
function closeServer(server: ProxyServer): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve()
      return
    }
    if (typeof server.closeAllConnections === "function") server.closeAllConnections()
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    const timer = setTimeout(finish, CLOSE_TIMEOUT_MS)
    timer.unref?.()
    server.close(() => {
      clearTimeout(timer)
      finish()
    })
  })
}

/**
 * Close the servers of the proxy.
 *
 * The open connections are ended, not waited for: a server waits for every
 * open connection before it is closed, and the connections of a proxy are the
 * keep-alive connections of the browsers. The ports of the machine have to be
 * free the moment the proxy stops, so that the next instance of the plugin
 * can take them.
 */
async function closeServers(
  servers: ProxyServer[],
  upgrades: Set<Duplex>,
  connections: Set<Duplex>,
): Promise<void> {
  // A WebSocket that is still open would keep the server waiting for it
  // forever, so the sockets of the upgrades go first.
  for (const socket of upgrades) socket.destroy()
  upgrades.clear()
  for (const socket of connections) socket.destroy()
  connections.clear()
  await Promise.all(servers.map((server) => closeServer(server)))
}

/** The password of the proxy: the setting of the machine, or the environment. */
export function proxyPassword(configPath?: string): string | undefined {
  const setup = loadMachineSetup(configPath)
  const fromConfig = setup.proxyPassword?.trim()
  if (fromConfig) return fromConfig
  const fromEnv = process.env.FLOW_PROXY_PASSWORD?.trim()
  return fromEnv ? fromEnv : undefined
}

/**
 * Start the proxy of the machine.
 *
 * The proxy only starts when the machine is set up: it needs the domain and
 * the certificate of the machine. The certificate is renewed when it
 * approaches its expiry.
 */
export async function startMachineProxy(options: {
  stateDir?: string
  configPath?: string
  runner?: CommandRunner
} = {}): Promise<{ handle?: ProxyHandle; reason?: string; status?: ProxyStatus }> {
  const setup = loadMachineSetup(options.configPath)
  const domain = setup.domain
  if (!domain) {
    return { reason: "The machine has no local domain yet." }
  }
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const devDomain = devDomainOf(domain, setup.devDomain)
  try {
    await ensureCertificateAuthority({
      dir: join(stateDir, CA_DIR),
      domain,
      devDomain,
      ...(options.runner ? { runner: options.runner } : {}),
    })
  } catch (error) {
    return {
      reason: `The certificate of the machine could not be prepared: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const webUi = webUiRouteOf(setup, domain)
  const handle = await startProxy({
    domain,
    devDomain,
    httpPort: setup.httpPort ?? 80,
    httpsPort: setup.httpsPort ?? 443,
    fallbackHttpPort: setup.fallbackHttpPort ?? 8080,
    fallbackHttpsPort: setup.fallbackHttpsPort ?? 8443,
    password: proxyPassword(options.configPath),
    routesPath: routesPath(stateDir),
    caCertPath: join(stateDir, CA_DIR, "ca.crt"),
    leafCertPath: join(stateDir, CA_DIR, "leaf.crt"),
    leafKeyPath: join(stateDir, CA_DIR, "leaf.key"),
    ...(webUi ? { webUi } : {}),
  })
  return { handle, status: handle.status }
}

// ------------------------------------------------------------- the lifecycle

/** The file that names the proxy that runs on the machine. */
export const PROXY_STATE_FILE = "proxy.json"

/** What the machine knows about the proxy that runs. */
export type ProxyState = {
  /** The process that holds the ports of the proxy. */
  pid: number
  /** The token of the run. It tells two runs of the proxy apart. */
  token: string
  httpPort?: number
  httpsPort?: number
  fallback: boolean
  errors: string[]
  notes: string[]
  startedAt: number
}

/** The proxy of this process, shared by every copy of the plugin. */
type ProxyRegistry = {
  handle?: ProxyHandle
  token?: string
  stateDir?: string
}

type ProxyGlobal = typeof globalThis & { __flowProxy?: ProxyRegistry }

/**
 * The registry of the proxy, on the global object.
 *
 * A reload of the plugin evaluates the module again, but the process stays
 * the same. The registry on the global object is what lets the new copy of
 * the plugin close the proxy of the old one instead of leaking its ports.
 */
function registry(): ProxyRegistry {
  const store = globalThis as ProxyGlobal
  if (!store.__flowProxy) store.__flowProxy = {}
  return store.__flowProxy
}

/** The file that names the proxy that runs. */
export function proxyStatePath(stateDir: string): string {
  return join(stateDir, PROXY_STATE_FILE)
}

/** The state of the proxy of the machine, when the file is there. */
export function readProxyState(stateDir: string): ProxyState | undefined {
  try {
    const path = proxyStatePath(stateDir)
    if (!existsSync(path)) return undefined
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null) return undefined
    const value = parsed as Record<string, unknown>
    if (typeof value.pid !== "number" || !Number.isInteger(value.pid)) return undefined
    const port = (entry: unknown): number | undefined =>
      typeof entry === "number" && Number.isInteger(entry) ? entry : undefined
    const texts = (entry: unknown): string[] =>
      Array.isArray(entry) ? entry.filter((item): item is string => typeof item === "string") : []
    return {
      pid: value.pid,
      token: typeof value.token === "string" ? value.token : "",
      ...(port(value.httpPort) !== undefined ? { httpPort: port(value.httpPort) } : {}),
      ...(port(value.httpsPort) !== undefined ? { httpsPort: port(value.httpsPort) } : {}),
      fallback: value.fallback === true,
      errors: texts(value.errors),
      notes: texts(value.notes),
      startedAt: typeof value.startedAt === "number" ? value.startedAt : 0,
    }
  } catch {
    // A broken file must not take the proxy down: it is read as if there was
    // no proxy at all.
    return undefined
  }
}

/** Write the state of the proxy, in one step, so that a reader never sees half of it. */
export function writeProxyState(stateDir: string, state: ProxyState): void {
  mkdirSync(stateDir, { recursive: true })
  const path = proxyStatePath(stateDir)
  const temporary = `${path}.tmp-${process.pid}`
  writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 })
  renameSync(temporary, path)
}

/**
 * Write the state of the instance that serves the machine.
 *
 * The state of the machine names the proxy that holds the ports of the
 * machine. An instance that had to take the fallback ports does not overwrite
 * the state of the instance that serves: it says what it does, and the state
 * of the machine stays the one of the proxy that answers.
 *
 * It says whether the state was written.
 */
export function recordProxyState(stateDir: string, state: ProxyState): boolean {
  const existing = readProxyState(stateDir)
  const servingIsLive = existing !== undefined && isProcessAlive(existing.pid)
  if (state.fallback && servingIsLive) return false
  writeProxyState(stateDir, state)
  return true
}

/**
 * Forget the proxy of the machine.
 *
 * The token tells two runs apart: the file of a run that has been replaced
 * stays untouched, so that a late cleanup never removes a proxy that runs.
 */
export function clearProxyState(stateDir: string, token?: string): void {
  const path = proxyStatePath(stateDir)
  if (!existsSync(path)) return
  if (token !== undefined) {
    const state = readProxyState(stateDir)
    if (state && state.token !== token) return
  }
  try {
    unlinkSync(path)
  } catch {
    // The file is gone or was never there. Nothing else is to do.
  }
}

/** Does the process still exist? */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means that the process is there, but that it belongs to another
    // user. That is still a running proxy.
    const code =
      typeof error === "object" && error !== null && "code" in error ? String(error.code) : ""
    return code === "EPERM"
  }
}

/** The status of the proxy, as the state of the machine describes it. */
export function statusFromState(state: ProxyState): ProxyStatus {
  return {
    running: true,
    ...(state.httpPort !== undefined ? { httpPort: state.httpPort } : {}),
    ...(state.httpsPort !== undefined ? { httpsPort: state.httpsPort } : {}),
    fallback: state.fallback,
    errors: [...state.errors],
    notes: [...state.notes],
    pid: state.pid,
  }
}

/** The proxy of the machine, as it really runs right now. */
export type MachineProxy = {
  status: ProxyStatus
  /** The handle of the proxy, when this process started it. */
  handle?: ProxyHandle
  /** The token of the run, when this process started it. */
  token?: string
  /** The state directory of the machine, where the file of the proxy is. */
  stateDir: string
  /** True when another process holds the ports of the proxy. */
  external: boolean
  /** The reason the proxy does not run, when it does not run. */
  reason?: string
}

/**
 * The words of the proxy of the machine.
 *
 * Every page that the proxy answers with says that it is the proxy of the
 * machine. A probe that reads one of them knows that the proxy answers, and
 * not another server that holds the port.
 */
const PROXY_SIGNATURE = "The proxy of the machine"

/** The host of a probe: no preview of the machine answers to it. */
const PROBE_HOST = "probe.invalid"

/**
 * Does the proxy of the machine answer on that port?
 *
 * The probe asks for a host that no preview answers to, and it looks for the
 * words of the proxy in the answer: the page of the unknown host or the page
 * of the password. A port that nothing holds answers with an error, and a
 * port that another server holds answers with the words of that server.
 */
export function proxyAnswers(port: number, options: { timeoutMs?: number } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path: "/",
        method: "GET",
        headers: { host: PROBE_HOST },
        timeout: options.timeoutMs ?? 2_000,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => {
          resolve(Buffer.concat(chunks).toString("utf8").includes(PROXY_SIGNATURE))
        })
      },
    )
    request.on("timeout", () => {
      request.destroy()
      resolve(false)
    })
    request.on("error", () => resolve(false))
    request.end()
  })
}

/**
 * The ports that the proxy of the machine may hold, in the order they matter.
 *
 * The port of the machine comes first: it is the one the machine is
 * configured with. The state and the proxy of this process come next, and the
 * fallback port comes last: it is the port of a machine that could not take
 * its own.
 */
function candidatePorts(
  setup: SetupConfig,
  state: ProxyState | undefined,
  handle: ProxyHandle | undefined,
): number[] {
  const ports: number[] = []
  const push = (port: number | undefined) => {
    if (port === undefined || !Number.isInteger(port) || port <= 0) return
    if (!ports.includes(port)) ports.push(port)
  }
  push(setup.httpPort ?? 80)
  push(state?.httpPort)
  push(handle?.status.httpPort)
  push(setup.fallbackHttpPort ?? 8080)
  return ports
}

/**
 * The status of the proxy that answers on that port.
 *
 * The state of the machine names the instance that serves, and the notes of
 * that instance are the notes of the machine. A port that is not the port of
 * the machine is a fallback port, and the status says so.
 */
function servingStatus(
  port: number,
  context: {
    setup: SetupConfig
    state: ProxyState | undefined
    stateIsLive: boolean
    handle: ProxyHandle | undefined
  },
): ProxyStatus {
  const { setup, state, stateIsLive, handle } = context
  const stateMatches = stateIsLive && state?.httpPort === port
  const handleMatches = handle?.status.httpPort === port
  const fallback = port === (setup.fallbackHttpPort ?? 8080)
  const httpsPort = stateMatches
    ? state.httpsPort
    : handleMatches
      ? handle.status.httpsPort
      : fallback
        ? (setup.fallbackHttpsPort ?? 8443)
        : (setup.httpsPort ?? 443)
  const notes = stateMatches ? state.notes : handleMatches ? handle.status.notes : []
  const errors = stateMatches ? state.errors : handleMatches ? handle.status.errors : []
  const pid = stateMatches ? state.pid : handleMatches ? process.pid : undefined
  return {
    running: true,
    httpPort: port,
    ...(httpsPort !== undefined ? { httpsPort } : {}),
    fallback,
    errors: [...errors],
    notes: [...notes],
    ...(pid !== undefined ? { pid } : {}),
  }
}

/**
 * The status of the proxy that really runs.
 *
 * The status never says that the proxy does not run while the proxy answers:
 * the ports of the machine are asked, and the port that answers is the port
 * that the status names.
 *
 * It is the proxy of this process when there is one, and the proxy of
 * another process when the machine started it on its own.
 */
export async function machineProxyStatus(options: {
  stateDir?: string
  configPath?: string
} = {}): Promise<ProxyStatus | undefined> {
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const setup = loadMachineSetup(options.configPath)
  const state = readProxyState(stateDir)
  const current = registry()
  const handle = current.handle
  const stateIsLive = state !== undefined && isProcessAlive(state.pid)
  for (const port of candidatePorts(setup, state, handle)) {
    if (!(await proxyAnswers(port))) continue
    return servingStatus(port, { setup, state, stateIsLive, handle })
  }
  return undefined
}

/**
 * The note that says that the proxy of the machine was already running.
 *
 * The proxy of the machine starts only once per process. A reload of the
 * plugin finds the proxy that runs and starts nothing.
 */
export const PROXY_ALREADY_RUNNING =
  "The proxy of the machine is already running: a second one was not started."

/**
 * The status of the proxy, with the note that says that it was already
 * running.
 *
 * The note is added once: a reload of the plugin adds the proxy of the
 * machine again and again, and the notes of the proxy do not grow with it.
 */
function alreadyRunning(status: ProxyStatus): ProxyStatus {
  if (status.notes.includes(PROXY_ALREADY_RUNNING)) return status
  return { ...status, notes: [...status.notes, PROXY_ALREADY_RUNNING] }
}

/**
 * The proxy of the machine, with one instance at a time.
 *
 * A reload of the plugin closes the proxy of the previous copy before it
 * starts its own, so that the ports of the machine are never held twice.
 * When another process holds the ports already, the proxy of that process is
 * adopted instead of a second one being started.
 */
export async function ensureMachineProxy(options: {
  stateDir?: string
  configPath?: string
  runner?: CommandRunner
} = {}): Promise<MachineProxy> {
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const setup = loadMachineSetup(options.configPath)
  const missing = missingSetupQuestions(setup)
  if (missing.length > 0) {
    return {
      status: { running: false, fallback: false, errors: [], notes: [] },
      stateDir,
      external: false,
      reason: `The setup of the machine is not complete yet: ${missing
        .map((question) => question.question)
        .join(", ")}. The proxy of the machine starts when the setup is complete.`,
    }
  }

  const current = registry()

  // 1. The proxy of this process. A reload of the plugin evaluates the
  //    module again, but the process stays the same: the proxy that runs is
  //    the proxy of the machine, and a second one is never started.
  if (current.handle && current.stateDir === stateDir) {
    const status = current.handle.status
    const holdsTheMachinePorts =
      status.httpPort === (setup.httpPort ?? 80) || status.httpsPort === (setup.httpsPort ?? 443)
    if (holdsTheMachinePorts) {
      // The copy of the plugin that runs now takes the proxy over. The token
      // tells the copies apart, so that the cleanup of the old one does not
      // close the proxy of the new one.
      const token = randomUUID()
      registry().token = token
      const state = readProxyState(stateDir)
      if (state && state.pid === process.pid) {
        writeProxyState(stateDir, { ...state, token })
      }
      return {
        status: alreadyRunning({ ...status, pid: process.pid }),
        handle: current.handle,
        token,
        stateDir,
        external: false,
      }
    }
    // The proxy of this process holds the fallback ports only: the ports of
    // the machine belong to another proxy. This one goes away.
    await current.handle.close()
    current.handle = undefined
    current.token = undefined
  }

  const state = readProxyState(stateDir)
  if (state) {
    if (state.pid === process.pid) {
      // The state of the copy of the plugin that is gone is left over: it is
      // not a proxy any more. The state of another copy of the plugin that
      // still runs stays: that copy serves the machine.
      clearProxyState(stateDir, state.token)
    } else if (isProcessAlive(state.pid)) {
      // Another process holds the ports of the proxy. It is adopted, so that
      // a second proxy never takes the same ports.
      return {
        status: alreadyRunning(statusFromState(state)),
        stateDir,
        external: true,
      }
    } else {
      clearProxyState(stateDir, state.token)
    }
  }

  // The proxy of the machine answers on the ports of the machine, even when
  // no state names it: the proxy of another process, or one that was started
  // before the state was written. It is adopted, and a second one is never
  // started.
  const running = await machineProxyStatus({
    stateDir,
    ...(options.configPath ? { configPath: options.configPath } : {}),
  })
  if (running?.running) {
    return {
      status: alreadyRunning(running),
      stateDir,
      external: true,
    }
  }

  const started = await startMachineProxy({
    stateDir,
    ...(options.configPath ? { configPath: options.configPath } : {}),
    ...(options.runner ? { runner: options.runner } : {}),
  })
  if (!started.handle) {
    return {
      status: started.status ?? { running: false, fallback: false, errors: [], notes: [] },
      stateDir,
      external: false,
      ...(started.reason ? { reason: started.reason } : {}),
    }
  }

  const token = randomUUID()
  const handle = started.handle
  // The state of the machine names the proxy that holds the ports of the
  // machine. An instance that had to take the fallback ports does not
  // overwrite the state of the instance that serves.
  recordProxyState(stateDir, {
    pid: process.pid,
    token,
    ...(handle.status.httpPort !== undefined ? { httpPort: handle.status.httpPort } : {}),
    ...(handle.status.httpsPort !== undefined ? { httpsPort: handle.status.httpsPort } : {}),
    fallback: handle.status.fallback,
    errors: [...handle.status.errors],
    notes: [...handle.status.notes],
    startedAt: Date.now(),
  })
  registry().handle = handle
  registry().token = token
  registry().stateDir = stateDir
  return {
    status: { ...handle.status, pid: process.pid },
    handle,
    token,
    stateDir,
    external: false,
  }
}

/**
 * Close the proxy of the machine.
 *
 * The proxy of another process is left alone: it belongs to the machine, and
 * the plugin did not start it.
 *
 * The proxy of this process is only closed by the copy of the plugin that
 * owns it: another copy may have taken it over, and that copy closes it.
 */
export async function closeMachineProxy(
  proxy: MachineProxy | undefined,
  options: { stateDir?: string } = {},
): Promise<void> {
  if (!proxy) return
  const stateDir = options.stateDir ?? proxy.stateDir ?? FLOW_STATE_DIR
  if (proxy.handle) {
    const current = registry()
    // Another copy of the plugin took the proxy over: it is not this copy
    // that closes it any more.
    if (proxy.token !== undefined && current.token !== undefined && current.token !== proxy.token) {
      return
    }
    await proxy.handle.close()
    clearProxyState(stateDir, proxy.token)
    if (current.token === proxy.token) {
      current.handle = undefined
      current.token = undefined
    }
    return
  }
  if (!proxy.external) clearProxyState(stateDir)
}

/**
 * Start the proxy of the machine in a process of its own.
 *
 * The wizard uses it. The wizard is a program of its own, and the proxy it
 * starts has to outlive it, so the proxy runs in a process that stays alive
 * until the machine stops. The plugin of the server adopts that proxy
 * instead of starting a second one.
 */
export async function startDetachedMachineProxy(options: {
  stateDir?: string
  configPath?: string
  /** The script that starts the proxy. */
  script?: string
  /** The milliseconds the proxy may take to come up. */
  timeoutMs?: number
} = {}): Promise<{ started: boolean; detail: string }> {
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const script = options.script ?? join(dirname(fileURLToPath(import.meta.url)), "proxy-daemon.ts")
  if (!existsSync(script)) {
    return { started: false, detail: `The script of the proxy is not there: ${script}` }
  }
  const args = [...process.execArgv, script, "--state", stateDir]
  if (options.configPath) args.push("--config", options.configPath)
  try {
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" })
    child.unref()
  } catch (error) {
    return {
      started: false,
      detail: `The proxy of the machine could not be started: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const deadline = Date.now() + (options.timeoutMs ?? 15_000)
  while (Date.now() < deadline) {
    const state = readProxyState(stateDir)
    if (state && isProcessAlive(state.pid)) {
      return {
        started: true,
        detail: `The proxy of the machine runs in the process ${state.pid} and listens on ${describePorts(state)}.`,
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return {
    started: false,
    detail: "The proxy of the machine did not start. It starts with the server of OpenCode.",
  }
}

/** The ports the proxy holds, in words. */
function describePorts(state: ProxyState): string {
  const parts: string[] = []
  if (state.httpsPort) parts.push(`https port ${state.httpsPort}`)
  if (state.httpPort) parts.push(`http port ${state.httpPort}`)
  return parts.length > 0 ? parts.join(" and ") : "no port"
}
