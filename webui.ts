import { existsSync, readFileSync } from "node:fs"
import type { CommandRunner } from "./runner.ts"
import type { SetupConfig } from "./types.ts"

/**
 * The web UI of OpenCode on the machine.
 *
 * It is a service of the machine and not a preview: there is no container,
 * no image and no build, and nothing of it belongs to the registry of the
 * previews. The proxy of the machine serves it under `opencode.<domain>` and
 * asks for its own credentials before it forwards anything to the web server
 * of the machine.
 *
 * The web server of the machine has a password of its own: the key
 * `OPENCODE_PASSWORD` of `/etc/opencode/web.env`, the file the systemd unit
 * of the web server loads. The proxy replaces the `Authorization` header of
 * the browser with the credentials of the web server when it can read them,
 * so that the browser is asked once and not twice. When the file cannot be
 * read, the header of the browser goes through unchanged and the web server
 * asks the browser for its own login.
 */

/** The name of the host of the web UI, before the domain of the machine. */
export const WEB_UI_HOST_NAME = "opencode"

/** The user name that the server of OpenCode expects. */
export const WEB_SERVER_USER = "opencode"

/** The address of the web server of the machine. */
export const WEB_UI_DEFAULT_ADDRESS = "10.10.10.27"

/** The port of the web server of the machine. */
export const WEB_UI_DEFAULT_PORT = 9999

/** The question of the port of the web server of the machine. */
export const WEB_UI_PORT_QUESTION = "The port of the web server of the machine"

/**
 * Does the web server of the machine answer?
 *
 * The wizard asks about the web UI only when there is one. The server is
 * asked with curl, and a server that asks for a password answers all the
 * same: the answer is enough.
 *
 * The address and the port come from the settings of the machine, and they
 * are checked before they go into a command.
 */
export async function webServerAnswers(
  runner: CommandRunner,
  address: string,
  port: number,
): Promise<boolean> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(address)) return false
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  const result = await runner(
    `curl --silent --show-error --output /dev/null --max-time 3 http://${address}:${port}/`,
    { timeoutMs: 15_000 },
  )
  return result.ok
}

/** The file of the machine that holds the password of the web server. */
export const WEB_SERVER_ENV_PATH = "/etc/opencode/web.env"

/** The keys of the settings of the web UI of OpenCode. */
export const WEB_UI_KEYS = [
  "webUiHost",
  "webUiUser",
  "webUiPassword",
  "webUiAddress",
  "webUiPort",
]

/** The key of the password of the web server in that file. */
export const WEB_SERVER_PASSWORD_KEY = "OPENCODE_PASSWORD"

/** The host of the web UI of the machine, for example `opencode.local.test`. */
export function webUiHostOf(domain: string): string {
  const value = domain.trim().toLowerCase()
  if (!value) return WEB_UI_HOST_NAME
  return `${WEB_UI_HOST_NAME}.${value}`
}

/** The route of the web UI of the machine, when the machine serves it. */
export type WebUiRoute = {
  /** The host of the web UI, for example `opencode.local.test`. */
  host: string
  /** The user name that the proxy asks for. */
  user: string
  /** The password that the proxy asks for. */
  password: string
  /** The address of the web server of the machine. */
  address: string
  /** The port of the web server of the machine. */
  port: number
  /** The file with the password of the web server of the machine. */
  envPath: string
}

/**
 * The route of the web UI, from the settings of the machine.
 *
 * The route exists when the machine holds a password for the web UI: the
 * human confirmed the credentials of the route, and the proxy asks for them
 * before it forwards anything. Without a password there is no route, and the
 * web server of the machine stays out of the local domain.
 */
export function webUiRouteOf(setup: SetupConfig, domain: string): WebUiRoute | undefined {
  const password = setup.webUiPassword?.trim()
  if (!password) return undefined
  const port = setup.webUiPort
  return {
    host: setup.webUiHost?.trim() || webUiHostOf(domain),
    user: setup.webUiUser?.trim() || WEB_SERVER_USER,
    password,
    address: setup.webUiAddress?.trim() || WEB_UI_DEFAULT_ADDRESS,
    port:
      typeof port === "number" && Number.isInteger(port) && port > 0 && port <= 65535
        ? port
        : WEB_UI_DEFAULT_PORT,
    envPath: WEB_SERVER_ENV_PATH,
  }
}

/** The credentials of the web server of the machine. */
export type WebServerCredentials = {
  /** The user name that the server of OpenCode expects. */
  user: string
  /** The password of the web server. */
  password: string
}

/**
 * The credentials of the web server of the machine.
 *
 * The file of the web server is read when it is there and when it can be
 * read. The password is the value of the key `OPENCODE_PASSWORD`, the way
 * the systemd unit of the web server loads it into the environment.
 */
export function readWebServerCredentials(
  path: string = WEB_SERVER_ENV_PATH,
): WebServerCredentials | undefined {
  let text: string
  try {
    if (!existsSync(path)) return undefined
    text = readFileSync(path, "utf8")
  } catch {
    // The file of the web server cannot be read. The browser is asked again
    // by the web server itself.
    return undefined
  }
  return parseWebServerEnv(text)
}

/**
 * The credentials of the web server, from the content of its file.
 *
 * A line is a key and a value, separated by an equals sign. A line that
 * starts with a hash is a comment, and a value may be wrapped in quotes.
 */
export function parseWebServerEnv(text: string): WebServerCredentials | undefined {
  const values = new Map<string, string>()
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const separator = trimmed.indexOf("=")
    if (separator === -1) continue
    const key = trimmed.slice(0, separator).trim()
    if (!key) continue
    const value = trimmed.slice(separator + 1).trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")
    values.set(key, value)
  }
  const password = values.get(WEB_SERVER_PASSWORD_KEY)?.trim()
  if (!password) return undefined
  return { user: WEB_SERVER_USER, password }
}
