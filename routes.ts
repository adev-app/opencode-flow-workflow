import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { PreviewRoute, RouteKind, RouteRegistry } from "./types.ts"

/**
 * The registry of the previews.
 *
 * It lives in the state directory of the machine, outside of every
 * repository, so that the routes survive a restart of the server and are
 * never committed. The file is written atomically: a reader either sees the
 * old file or the new one, never half of it.
 */

export const ROUTES_FILE = "routes.json"

/** The file of the registry inside the state directory. */
export function routesPath(stateDir: string): string {
  return join(stateDir, ROUTES_FILE)
}

/** The registry of the machine. An empty one when the file is not there. */
export function loadRoutes(path: string): RouteRegistry {
  try {
    if (!existsSync(path)) return { routes: [] }
    const raw = readFileSync(path, "utf8")
    if (!raw.trim()) return { routes: [] }
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null) return { routes: [] }
    const routes = (parsed as { routes?: unknown }).routes
    if (!Array.isArray(routes)) return { routes: [] }
    const kept: PreviewRoute[] = []
    for (const entry of routes) {
      const route = readRoute(entry)
      if (route) kept.push(route)
    }
    return { routes: kept }
  } catch {
    // A broken registry must not take the proxy down: the proxy answers with
    // an empty list of routes instead.
    return { routes: [] }
  }
}

function readRoute(entry: unknown): PreviewRoute | undefined {
  if (typeof entry !== "object" || entry === null) return undefined
  const value = entry as { project?: unknown; kind?: unknown; port?: unknown; updatedAt?: unknown }
  if (typeof value.project !== "string" || !value.project.trim()) return undefined
  if (value.kind !== "production" && value.kind !== "development") return undefined
  const port = typeof value.port === "number" ? value.port : Number(value.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return {
    project: value.project.trim(),
    kind: value.kind,
    port,
    updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
  }
}

/** Write the registry, atomically. */
export function saveRoutes(path: string, registry: RouteRegistry): void {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}`
  try {
    writeFileSync(temporary, JSON.stringify(registry, null, 2) + "\n", { mode: 0o600 })
    renameSync(temporary, path)
  } catch (error) {
    try {
      if (existsSync(temporary)) unlinkSync(temporary)
    } catch {
      // The temporary file is gone or was never there. The error of the write
      // is the one that matters.
    }
    throw error
  }
}

/** The route of a project and a kind, or undefined. */
export function findRoute(
  registry: RouteRegistry,
  project: string,
  kind: RouteKind,
): PreviewRoute | undefined {
  return registry.routes.find((route) => route.project === project && route.kind === kind)
}

/** Add a route, or replace the route of the same project and kind. */
export function upsertRoute(registry: RouteRegistry, route: PreviewRoute): RouteRegistry {
  const routes = registry.routes.filter(
    (entry) => !(entry.project === route.project && entry.kind === route.kind),
  )
  routes.push(route)
  routes.sort((left, right) => left.project.localeCompare(right.project) || left.kind.localeCompare(right.kind))
  return { routes }
}

/** Remove the route of a project and a kind. */
export function removeRoute(registry: RouteRegistry, project: string, kind: RouteKind): RouteRegistry {
  return { routes: registry.routes.filter((route) => !(route.project === project && route.kind === kind)) }
}

/** The hostname of a route, for example `my-app.local.test`. */
export function hostForRoute(route: PreviewRoute, domain: string, devDomain: string): string {
  return route.kind === "development" ? `${route.project}.${devDomain}` : `${route.project}.${domain}`
}

/**
 * The project and the kind a hostname belongs to.
 *
 * `my-app.local.test` is the production preview of `my-app`, and
 * `my-app.dev.local.test` is its development preview.
 */
export function matchHost(
  host: string,
  domain: string,
  devDomain: string,
): { project: string; kind: RouteKind } | undefined {
  const name = host.trim().toLowerCase()
  if (!name) return undefined
  if (name.endsWith(`.${devDomain}`)) {
    const project = name.slice(0, name.length - devDomain.length - 1)
    return project ? { project, kind: "development" } : undefined
  }
  if (name.endsWith(`.${domain}`)) {
    const project = name.slice(0, name.length - domain.length - 1)
    return project ? { project, kind: "production" } : undefined
  }
  return undefined
}
