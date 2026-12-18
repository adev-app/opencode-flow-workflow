import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { FLOW_STATE_DIR, asRecord, loadMachineSetup, packageManagerOf, readJsonFile } from "./config.ts"
import { findRoute, loadRoutes, removeRoute, routesPath, saveRoutes, upsertRoute } from "./routes.ts"
import { runShell, shellQuote, type CommandRunner } from "./runner.ts"
import { CA_DIR, devDomainOf } from "./setup.ts"
import type {
  PreviewConfig,
  PreviewEnvSource,
  PreviewEnvVar,
  RouteKind,
  SetupConfig,
  CommandResult,
} from "./types.ts"

/**
 * The runtime of the previews.
 *
 * The plugin builds a project in a container and serves the build: the
 * production preview of the base checkout under `<project>.<domain>`, the
 * development preview of the worktree under `<project>.dev.<domain>`.
 *
 * Both are builds. The difference between them is the code: the production
 * preview serves the code that was merged, the development preview serves
 * the code of the worktree of the task.
 */

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

/**
 * The folders that never belong in the image of a preview.
 *
 * They hold the dependencies of the machine and the caches of the tools,
 * never the code of the project.
 */
const IGNORED_IN_IMAGE = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".output",
  ".turbo",
  ".cache",
  "coverage",
])

/**
 * The folders that a build writes into.
 *
 * They never come from the host: a stale build of the host would be served
 * instead of the build of the image. A build that writes into a folder that
 * it does not create itself finds the folder empty, because the image
 * creates it before the build runs.
 */
export const BUILD_OUTPUT_FOLDERS = ["dist", "build", "out"]

/** The stacks the plugin knows. */
export type PreviewStackId = "next" | "vite" | "nuxt" | "astro" | "static" | "node"

/** Is the name of a stack one the plugin knows? */
export function isStackId(value: string): value is PreviewStackId {
  return (["next", "vite", "nuxt", "astro", "static", "node"] as string[]).includes(value)
}

/**
 * Is the stack a framework that the project names, and not a guess?
 *
 * The scaffolding writes only these into the configuration of a project: a
 * guess would keep the preview of a project that starts empty on the wrong
 * stack, and the stack of a preview is detected when its image is built.
 */
export function isFrameworkStack(stack: PreviewStackId): boolean {
  return stack === "next" || stack === "vite" || stack === "nuxt" || stack === "astro"
}

/** How a project is built and served. */
export type PreviewStack = {
  id: PreviewStackId
  /** The name of the stack, in words for the human. */
  label: string
  /** The package manager of the project. */
  packageManager: "npm" | "pnpm" | "yarn" | "bun"
  /** The command that builds the project inside the container. */
  buildCommand: string
  /** The command that starts the server inside the container. */
  startCommand: string
  /** The port the server of the container listens on. */
  port: number
  /** The path that has to answer before the preview is registered. */
  readyPath: string
  /** The milliseconds the preview may take to become ready. */
  timeoutMs: number
  /** The folder the static server serves, for a static build. */
  outputDir?: string
}

/** The milliseconds a build may take inside the container. */
export const BUILD_TIMEOUT_MS = 900_000

/** The milliseconds the preview may take to answer. */
export const READY_TIMEOUT_MS = 300_000

/** The first port of the range of the production previews. */
const PRODUCTION_PORT_RANGE = 20_000

/** The first port of the range of the development previews. */
const DEVELOPMENT_PORT_RANGE = 30_000

/** The size of the range of the ports of the previews. */
const PORT_RANGE_SIZE = 10_000

function packageJsonOf(projectDir: string): Record<string, unknown> {
  return asRecord(readJsonFile(join(projectDir, "package.json")))
}

function scriptsOf(projectDir: string): Record<string, string> {
  const scripts = asRecord(packageJsonOf(projectDir).scripts)
  const out: Record<string, string> = {}
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command === "string") out[name] = command
  }
  return out
}

function dependenciesOf(projectDir: string): Record<string, string> {
  const pkg = packageJsonOf(projectDir)
  const all = { ...asRecord(pkg.dependencies), ...asRecord(pkg.devDependencies) }
  const out: Record<string, string> = {}
  for (const [name, version] of Object.entries(all)) {
    if (typeof version === "string") out[name] = version
  }
  return out
}

function hasFile(projectDir: string, names: string[]): boolean {
  return names.some((name) => existsSync(join(projectDir, name)))
}

/** The lockfile of the package manager of the project. */
export function lockfileOf(projectDir: string): string | undefined {
  const manager = packageManagerOf(projectDir)
  if (manager === "pnpm") return "pnpm-lock.yaml"
  if (manager === "yarn") return "yarn.lock"
  if (manager === "bun") return "bun.lock"
  return "package-lock.json"
}

/**
 * The folders that hold the result of a build.
 *
 * A project with one of them has something to serve, even when it has no
 * build script.
 */
export const WEB_APP_OUTPUT_FOLDERS = ["dist", "build", "out", "public"]

/**
 * Does the project have a web app?
 *
 * A project without a build script, without a start script and without an
 * output folder has nothing to serve. It gets no preview: the plugin builds
 * neither an image nor a container for it, and it says so in words.
 */
export function hasWebApp(projectDir: string, override?: PreviewConfig): boolean {
  const scripts = scriptsOf(projectDir)
  if (scripts.build || scripts.start) return true
  if (override?.buildCommand || override?.startCommand) return true
  return WEB_APP_OUTPUT_FOLDERS.some((folder) => existsSync(join(projectDir, folder)))
}

/**
 * The stack of the project.
 *
 * The frameworks are recognized by their configuration file and by their
 * dependency. A project without a framework is a static build when it has a
 * build script, and a Node server when it has a start script.
 */
export function detectStack(projectDir: string): PreviewStack {
  const manager = packageManagerOf(projectDir)
  const scripts = scriptsOf(projectDir)
  const dependencies = dependenciesOf(projectDir)
  const has = (name: string): boolean => typeof dependencies[name] === "string"
  const run = (script: string): string => `${manager} run ${script}`
  const build = scripts.build ? run("build") : ""

  if (hasFile(projectDir, ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"]) || has("next")) {
    return {
      id: "next",
      label: "Next.js",
      packageManager: manager,
      buildCommand: build || "npx next build",
      startCommand: "npx next start -H 0.0.0.0 -p 3000",
      port: 3000,
      readyPath: "/",
      timeoutMs: READY_TIMEOUT_MS,
    }
  }

  if (hasFile(projectDir, ["vite.config.js", "vite.config.ts", "vite.config.mjs", "vite.config.cjs"]) || has("vite")) {
    return {
      id: "vite",
      label: "Vite",
      packageManager: manager,
      buildCommand: build || "npx vite build",
      startCommand: "npx vite preview --host 0.0.0.0 --port 4173 --strictPort",
      port: 4173,
      readyPath: "/",
      timeoutMs: READY_TIMEOUT_MS,
    }
  }

  if (hasFile(projectDir, ["nuxt.config.js", "nuxt.config.ts", "nuxt.config.mjs"]) || has("nuxt")) {
    return {
      id: "nuxt",
      label: "Nuxt",
      packageManager: manager,
      buildCommand: build || "npx nuxt build",
      startCommand: "node .output/server/index.mjs",
      port: 3000,
      readyPath: "/",
      timeoutMs: READY_TIMEOUT_MS,
    }
  }

  if (hasFile(projectDir, ["astro.config.mjs", "astro.config.ts", "astro.config.js"]) || has("astro")) {
    return {
      id: "astro",
      label: "Astro",
      packageManager: manager,
      buildCommand: build || "npx astro build",
      startCommand: "node serve.mjs dist 4321",
      port: 4321,
      readyPath: "/",
      timeoutMs: READY_TIMEOUT_MS,
      outputDir: "dist",
    }
  }

  if (scripts.start) {
    return {
      id: "node",
      label: "a Node server",
      packageManager: manager,
      buildCommand: build,
      startCommand: run("start"),
      port: 3000,
      readyPath: "/",
      timeoutMs: READY_TIMEOUT_MS,
    }
  }

  const outputDir = ["dist", "build", "out", "public"].find((folder) =>
    existsSync(join(projectDir, folder)),
  )
  return {
    id: "static",
    label: "a static build",
    packageManager: manager,
    buildCommand: build,
    startCommand: `node serve.mjs ${outputDir ?? "dist"} 8080`,
    port: 8080,
    readyPath: "/",
    timeoutMs: READY_TIMEOUT_MS,
    outputDir: outputDir ?? "dist",
  }
}

/**
 * The stack of the project, with what the project says about itself.
 *
 * The project wins: it names the build, the start, the port, the readiness
 * path and the timeout of its preview.
 */
export function stackWithOverride(stack: PreviewStack, override: PreviewConfig | undefined): PreviewStack {
  if (!override) return stack
  const port = override.port ?? stack.port
  const startCommand = override.startCommand ?? startCommandFor(stack, port)
  return {
    ...stack,
    // A stack that the plugin does not know is ignored: the detection of the
    // project is better than a name that nothing can build.
    ...(override.stack && isStackId(override.stack) ? { id: override.stack, label: override.stack } : {}),
    ...(override.buildCommand ? { buildCommand: override.buildCommand } : {}),
    startCommand,
    port,
    readyPath: override.readyPath ?? stack.readyPath,
    timeoutMs: override.timeoutMs ?? stack.timeoutMs,
  }
}

/** The command that starts the server of a stack on a port. */
function startCommandFor(stack: PreviewStack, port: number): string {
  switch (stack.id) {
    case "next":
      return `npx next start -H 0.0.0.0 -p ${port}`
    case "vite":
      return `npx vite preview --host 0.0.0.0 --port ${port} --strictPort`
    case "nuxt":
      return "node .output/server/index.mjs"
    case "astro":
      return `node serve.mjs ${stack.outputDir ?? "dist"} ${port}`
    case "static":
      return `node serve.mjs ${stack.outputDir ?? "dist"} ${port}`
    case "node":
      return stack.startCommand
  }
}

/** The name of the project, as it appears in a hostname. */
export function projectNameOf(projectDir: string): string {
  const name = basename(projectDir)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return name || "project"
}

/**
 * The folder of the images of the previews.
 *
 * Every image of a preview lives in it, so that the images of the machine
 * that belong to something else are never touched.
 */
export const PREVIEW_IMAGE_PREFIX = "flow-preview/"

/** The image of the preview of a project. */
export function imageNameOf(project: string, kind: RouteKind, stamp: number): string {
  return `${PREVIEW_IMAGE_PREFIX}${project}-${kind}:${stamp}`
}

/**
 * The stamp of the image of a preview.
 *
 * Every build gets a tag of its own, so that the image of the previous
 * preview is never overwritten by the image of the next one. The stamp grows
 * with the clock and never goes back: two builds in the same millisecond get
 * two tags, and not one.
 */
let lastStamp = 0

function nextStamp(): number {
  const now = Date.now()
  lastStamp = now > lastStamp ? now : lastStamp + 1
  return lastStamp
}

/** The prefix of the names of the containers of the previews. */
export const PREVIEW_CONTAINER_PREFIX = "flow-preview-"

/** The container of the preview of a project. */
export function containerNameOf(project: string, kind: RouteKind): string {
  return `${PREVIEW_CONTAINER_PREFIX}${project}-${kind}`
}

/** The port the preview of a project wants on the machine. */
export function preferredPortOf(project: string, kind: RouteKind): number {
  let hash = 0
  for (const character of project) {
    hash = (hash * 31 + character.charCodeAt(0)) % PORT_RANGE_SIZE
  }
  const base = kind === "production" ? PRODUCTION_PORT_RANGE : DEVELOPMENT_PORT_RANGE
  return base + hash
}

/** Is the port free on the machine? */
export async function isPortFree(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = createServer()
    server.once("error", () => resolve(false))
    server.once("listening", () => {
      server.close(() => resolve(true))
    })
    server.listen(port, "127.0.0.1")
  })
}

/**
 * A port of the machine for a preview.
 *
 * The port never belongs to the proxy of the machine, and two previews of
 * the same project never share one: the production previews and the
 * development previews live in two ranges of their own.
 */
export async function findFreePort(preferred: number, taken: Set<number> = new Set()): Promise<number> {
  for (let offset = 0; offset < 200; offset += 1) {
    const port = preferred + offset
    if (port > 65535) break
    if (taken.has(port)) continue
    if (await isPortFree(port)) return port
  }
  for (let port = 40_000; port < 41_000; port += 1) {
    if (taken.has(port)) continue
    if (await isPortFree(port)) return port
  }
  throw new Error("There is no free port on the machine for the preview.")
}

/** The base image of the package manager of the project. */
function baseImageOf(stack: PreviewStack): string {
  if (stack.packageManager === "bun") return "oven/bun:1-alpine"
  return "node:22-alpine"
}

/** The command that installs the dependencies with the lockfile of the project. */
function installCommandOf(stack: PreviewStack, hasLockfile: boolean): string {
  const manager = stack.packageManager
  if (manager === "pnpm") {
    return hasLockfile ? "pnpm install --frozen-lockfile" : "pnpm install"
  }
  if (manager === "yarn") {
    return hasLockfile ? "yarn install --frozen-lockfile" : "yarn install"
  }
  if (manager === "bun") {
    return hasLockfile ? "bun install --frozen-lockfile" : "bun install"
  }
  return hasLockfile ? "npm ci --no-audit --no-fund" : "npm install --no-audit --no-fund"
}

/**
 * The Dockerfile of a preview.
 *
 * The dependencies are installed with the lockfile of the project, and the
 * build runs inside the image, so that the preview serves the same build
 * that the machine would serve.
 */
export function generateDockerfile(options: {
  stack: PreviewStack
  hasLockfile: boolean
  hasPackageJson: boolean
  project: string
  /** The folder of the project. It names the lockfile that is copied. */
  projectDir: string
}): string {
  const { stack, hasLockfile, hasPackageJson, project, projectDir } = options
  const lines: string[] = [
    `# The image of the preview of ${project}. It is generated by the flow plugin.`,
    `FROM ${baseImageOf(stack)}`,
    "WORKDIR /app",
  ]
  if (stack.packageManager === "pnpm") {
    lines.push("RUN npm install -g pnpm@9")
  }
  if (stack.packageManager === "yarn") {
    lines.push("RUN corepack enable")
  }
  if (hasPackageJson) {
    // The lockfile is only copied when the project has one: a COPY of a file
    // that is not there fails the build.
    const lockfile = hasLockfile ? lockfileOf(projectDir) : undefined
    lines.push(lockfile ? `COPY package.json ${lockfile} ./` : "COPY package.json ./")
  }
  lines.push(`RUN ${installCommandOf(stack, hasLockfile)}`)
  lines.push("COPY . .")
  if (stack.buildCommand) {
    // The build writes into folders that it does not always create itself.
    // They are there, empty, before it runs: the build never inherits a
    // build output of the host.
    lines.push(`RUN mkdir -p ${BUILD_OUTPUT_FOLDERS.join(" ")}`)
    lines.push(`RUN ${stack.buildCommand}`)
  }
  lines.push(`EXPOSE ${stack.port}`)
  lines.push(`CMD ${stack.startCommand}`)
  return `${lines.join("\n")}\n`
}

/** The record of a preview, in the state directory of the machine. */
export type PreviewRecord = {
  project: string
  kind: RouteKind
  container: string
  image: string
  /** The port of the preview server on the machine. */
  port: number
  /** The hostname of the preview. */
  host: string
  updatedAt: number
}

/** The folder of the records of the previews. */
export function previewRecordsDir(stateDir: string): string {
  return join(stateDir, "previews")
}

/** The file of the record of a preview. */
export function previewRecordPath(stateDir: string, project: string, kind: RouteKind): string {
  return join(previewRecordsDir(stateDir), `${project}-${kind}.json`)
}

/** The record of a preview, when there is one. */
export function readPreviewRecord(
  stateDir: string,
  project: string,
  kind: RouteKind,
): PreviewRecord | undefined {
  return readPreviewRecordFile(previewRecordPath(stateDir, project, kind))
}

/**
 * The project and the kind of a record, from the name of its file.
 *
 * The name of the file is the name of the preview, so that a record without
 * a project or without a kind is still the record of a preview.
 */
function previewRecordName(path: string): { project: string; kind: RouteKind } | undefined {
  const name = basename(path)
  const stem = name.endsWith(".json") ? name.slice(0, -".json".length) : ""
  if (stem.endsWith("-production")) {
    return { project: stem.slice(0, -"-production".length), kind: "production" }
  }
  if (stem.endsWith("-development")) {
    return { project: stem.slice(0, -"-development".length), kind: "development" }
  }
  return undefined
}

/**
 * The record of a preview, from the file it lives in.
 *
 * A file that is broken is read as if there was no record at all: a preview
 * that cannot be read is a preview that the machine does not know.
 */
function readPreviewRecordFile(path: string): PreviewRecord | undefined {
  try {
    if (!existsSync(path)) return undefined
    const fallback = previewRecordName(path)
    if (!fallback) return undefined
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null) return undefined
    const value = parsed as Record<string, unknown>
    if (typeof value.container !== "string" || typeof value.image !== "string") return undefined
    const port = typeof value.port === "number" ? value.port : Number(value.port)
    if (!Number.isInteger(port)) return undefined
    const kind =
      value.kind === "development" || value.kind === "production" ? value.kind : fallback.kind
    return {
      project: typeof value.project === "string" ? value.project : fallback.project,
      kind,
      container: value.container,
      image: value.image,
      port,
      host: typeof value.host === "string" ? value.host : "",
      updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
    }
  } catch {
    return undefined
  }
}

/** A record of a preview and the file it lives in. */
type PreviewRecordEntry = {
  /** The file of the record, in the folder of the records. */
  path: string
  /** The record itself. */
  record: PreviewRecord
}

/**
 * The records of every preview of the machine, with the files they live in.
 *
 * The file matters: a record is forgotten by the file it lives in, and not
 * by a name that the record holds.
 */
function listPreviewRecordEntries(stateDir: string): PreviewRecordEntry[] {
  const directory = previewRecordsDir(stateDir)
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    // The machine has no preview yet.
    return []
  }
  const records: PreviewRecordEntry[] = []
  for (const entry of entries.sort()) {
    if (!entry.endsWith(".json")) continue
    const path = join(directory, entry)
    const record = readPreviewRecordFile(path)
    if (record) records.push({ path, record })
  }
  return records
}

/**
 * The records of every preview of the machine.
 *
 * The records are the truth about the images of the previews: an image that
 * no record names is an image that no preview uses any more.
 */
export function listPreviewRecords(stateDir: string): PreviewRecord[] {
  return listPreviewRecordEntries(stateDir).map((entry) => entry.record)
}

/** The images that the previews of the machine use. */
export function previewImagesInUse(stateDir: string): Set<string> {
  const images = new Set<string>()
  for (const record of listPreviewRecords(stateDir)) images.add(record.image)
  return images
}

/**
 * The images of the previews that are on the machine.
 *
 * Only the images of the previews are of interest here: the other images of
 * the machine belong to the human and are never touched.
 */
export async function listPreviewImages(runner: CommandRunner): Promise<string[]> {
  const answer = await runDocker(
    runner,
    `docker images --format ${shellQuote("{{.Repository}}:{{.Tag}}")}`,
    60_000,
  )
  if (!answer.ok) return []
  const images: string[] = []
  for (const line of answer.output.split("\n")) {
    const image = line.trim()
    if (!image.startsWith(PREVIEW_IMAGE_PREFIX)) continue
    // An image without a tag is the rest of an image whose tag is gone. It
    // has no name to remove it by.
    if (image.endsWith(":<none>")) continue
    images.push(image)
  }
  return images
}

/**
 * The containers of the previews of the machine, by name.
 *
 * The list comes from Docker itself: a container that is not in it does not
 * exist any more, and the record of a preview whose container is gone is the
 * record of a preview that is not there.
 *
 * The list holds the containers of the previews only: the other containers
 * of the machine are none of our business, and a machine with many
 * containers never overflows the answer.
 *
 * The list is undefined when Docker does not answer: the machine may be busy,
 * and a record is never removed because the machine could not be asked.
 */
export async function listPreviewContainers(runner: CommandRunner): Promise<Set<string> | undefined> {
  const answer = await runDocker(
    runner,
    `docker ps --all --filter ${shellQuote(`name=${PREVIEW_CONTAINER_PREFIX}`)} --format ${shellQuote("{{.Names}}")}`,
    60_000,
  )
  if (!answer.ok) return undefined
  const names = new Set<string>()
  for (const line of answer.output.split("\n")) {
    const name = line.trim()
    if (name) names.add(name)
  }
  return names
}

/**
 * The image of a preview goes with the preview.
 *
 * The image is not removed when another preview uses it: two previews may
 * share an image, and the image of one of them may not go away with it.
 */
export async function removePreviewImage(options: {
  runner: CommandRunner
  stateDir: string
  /** The image of the preview. */
  image: string
  /** The preview that holds the image. */
  preview: { project: string; kind: RouteKind }
}): Promise<boolean> {
  const { runner, stateDir, image, preview } = options
  const usedByAnother = listPreviewRecords(stateDir).some(
    (record) =>
      record.image === image && !(record.project === preview.project && record.kind === preview.kind),
  )
  if (usedByAnother) return false
  const answer = await runDocker(runner, `docker image rm ${shellQuote(image)}`)
  return answer.ok
}

/**
 * Remove the images of the previews that no preview uses any more.
 *
 * A build that fails, a preview that never becomes ready and a preview that
 * was replaced leave images behind. The images that no record names any more
 * go away with the build that found them, so that the disk of the machine
 * does not fill up over the weeks.
 *
 * The images of the other things of the machine are never touched.
 */
export async function removeUnusedPreviewImages(options: {
  stateDir?: string
  runner?: CommandRunner
}): Promise<string[]> {
  const runner = options.runner ?? runShell
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const inUse = previewImagesInUse(stateDir)
  const removed: string[] = []
  for (const image of await listPreviewImages(runner)) {
    if (inUse.has(image)) continue
    const answer = await runDocker(runner, `docker image rm ${shellQuote(image)}`)
    if (answer.ok) removed.push(image)
  }
  return removed
}

/**
 * What a sweep of the previews did.
 */
export type PreviewSweep = {
  /** The records that were removed, because their container is gone. */
  removedRecords: PreviewRecord[]
  /** The images that were removed. */
  removedImages: string[]
}

/**
 * The sweep of the previews of the machine.
 *
 * A record whose container does not exist any more is the record of a
 * preview that is gone: the record goes with the image that it names, so
 * that nothing keeps the image of a preview that died long ago. A record
 * whose container is still there stays, and so does its image.
 *
 * The sweep runs when the next preview is built and when the machine cleans
 * up: a preview that died without leaving a record does not keep its image
 * for ever.
 *
 * The sweep never removes a record when Docker does not answer: a machine
 * that cannot be asked keeps every record it has.
 */
export async function sweepPreviews(options: {
  stateDir?: string
  runner?: CommandRunner
} = {}): Promise<PreviewSweep> {
  const runner = options.runner ?? runShell
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const removedRecords: PreviewRecord[] = []
  const containers = await listPreviewContainers(runner)
  if (containers) {
    for (const entry of listPreviewRecordEntries(stateDir)) {
      const container = entry.record.container
      // A record whose container the list cannot hold is never removed: the
      // machine could not be asked about it.
      if (!container.startsWith(PREVIEW_CONTAINER_PREFIX)) continue
      if (containers.has(container)) continue
      removePreviewRecordFile(entry.path)
      removedRecords.push(entry.record)
    }
  }
  // The image of a record that was removed is not in use any more: it goes
  // with the other images that no preview uses.
  const removedImages = await removeUnusedPreviewImages({ stateDir, runner })
  return { removedRecords, removedImages }
}

/**
 * Run a command of Docker, and report the failure when it throws.
 *
 * The cleanup of the images never breaks the preview that asked for it: an
 * image that stays on the machine is removed by the next build.
 */
async function runDocker(
  runner: CommandRunner,
  command: string,
  timeoutMs = 120_000,
): Promise<CommandResult> {
  try {
    return await runner(command, { timeoutMs })
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      output: error instanceof Error ? error.message : String(error),
      timedOut: false,
    }
  }
}

/** Write the record of a preview. */
export function writePreviewRecord(stateDir: string, record: PreviewRecord): void {
  mkdirSync(previewRecordsDir(stateDir), { recursive: true })
  writeFileSync(previewRecordPath(stateDir, record.project, record.kind), JSON.stringify(record, null, 2) + "\n")
}

/** Forget the record of a preview. */
export function removePreviewRecord(stateDir: string, project: string, kind: RouteKind): void {
  removePreviewRecordFile(previewRecordPath(stateDir, project, kind))
}

/** Forget the record of a preview, by the file it lives in. */
function removePreviewRecordFile(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // The record is gone or was never there.
  }
}

/** The result of a preview that was built. */
export type PreviewResult = {
  ok: boolean
  /** The hostname of the preview. */
  host?: string
  /** The URL of the preview. */
  url?: string
  /** The port of the preview server on the machine. */
  port?: number
  /** The container that serves the preview. */
  container?: string
  /** The reason the preview is not there, when it is not. */
  reason?: string
  /** The output of the container, when the preview did not become ready. */
  output?: string
  /** The variables of the preview, without their values. */
  env?: PreviewEnvVar[]
  /** The variables whose value the environment of the machine does not have. */
  missingEnv?: string[]
  /** What could not be used, in words for the human. */
  envProblems?: string[]
}

/**
 * The preview of a project.
 *
 * The development preview serves the worktree of the task, the production
 * preview serves the checkout of the machine. Both are builds; the code
 * behind them is the only difference.
 */
export type PreviewContext = {
  /** The name of the project, as it appears in the hostname. */
  project: string
  /** The local domain of the machine. */
  domain: string
  /** The domain of the development previews. */
  devDomain: string
  /** The hostname of the development preview. */
  host: string
  /** The URL of the development preview. */
  url: string
  /** What the project says about its own preview. */
  override: PreviewConfig
  /** The state directory of the machine. */
  stateDir: string
  /** The certificate of the machine. */
  caPath: string
  /** The variables of the preview, without their values. */
  env: PreviewEnvVar[]
}

/**
 * The preview of a project.
 *
 * Without a local domain there is no preview: the machine has to be set up
 * before a project can be served under its own hostname.
 *
 * The context carries no stack: the stack of a preview is detected when its
 * image is built, from the folder that is built. The URL of the preview does
 * not depend on the stack.
 */
export function previewContextFor(options: {
  /** The checkout of the project. */
  projectDir: string
  /** What the project says about its own preview. */
  override?: PreviewConfig
  /** The settings of the machine. */
  setup?: SetupConfig
  /** The state directory of the machine. */
  stateDir?: string
}): PreviewContext | undefined {
  const setup = options.setup ?? loadMachineSetup()
  if (!setup.domain) return undefined
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const project = projectNameOf(options.projectDir)
  const devDomain = devDomainOf(setup.domain, setup.devDomain)
  const host = `${project}.${devDomain}`
  const override = options.override ?? {}
  return {
    project,
    domain: setup.domain,
    devDomain,
    host,
    url: `https://${host}/`,
    override,
    stateDir,
    caPath: join(stateDir, CA_DIR, "ca.crt"),
    env: previewEnvVariables(override.env),
  }
}

/**
 * The variables of the preview, for the test command and for the checks.
 *
 * The certificate of the machine is in three of them, so that Node, OpenSSL
 * and curl trust the preview without a warning.
 */
export function previewEnv(preview: PreviewContext | undefined): Record<string, string> {
  if (!preview) return {}
  const certificate = preview.caPath
  return {
    FLOW_DEV_URL: preview.url,
    FLOW_DEV_HOST: preview.host,
    FLOW_PROXY_CA: certificate,
    NODE_EXTRA_CA_CERTS: certificate,
    SSL_CERT_FILE: certificate,
    CURL_CA_BUNDLE: certificate,
  }
}

// ------------------------------------------------- the environment of a preview

/** The name of a variable of the environment. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** A reference to a variable of the environment of the machine. */
const MACHINE_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/

/** One variable of the preview, as the configuration of the project names it. */
type ParsedEnvVar = {
  /** The name of the variable. */
  name: string
  /** Where the value of the variable comes from. */
  source: PreviewEnvSource
  /** The value of the variable, when it comes from the configuration. */
  value?: string
  /** The name of the variable of the machine, when the value comes from it. */
  reference?: string
}

/**
 * The variables of a preview, as the configuration of the project names them.
 *
 * A value is a literal of the configuration of the project, or the name of a
 * variable of the environment of the machine in the form `${NAME}`. A name
 * that is not the name of a variable cannot be one, and a value with a line
 * break in it cannot be written into the file of the variables.
 */
function parsePreviewEnv(env: Record<string, string> | undefined): {
  variables: ParsedEnvVar[]
  problems: string[]
} {
  const variables: ParsedEnvVar[] = []
  const problems: string[] = []
  for (const [name, raw] of Object.entries(env ?? {})) {
    if (!ENV_NAME.test(name)) {
      problems.push(`The name ${name} is not the name of a variable of the environment.`)
      continue
    }
    if (/[\r\n]/.test(raw)) {
      problems.push(
        `The value of ${name} has a line break in it, so it cannot reach the container of the preview.`,
      )
      continue
    }
    const reference = MACHINE_REFERENCE.exec(raw)?.[1]
    if (reference) {
      variables.push({ name, source: "machine", reference })
      continue
    }
    variables.push({ name, source: "project", value: raw })
  }
  return { variables, problems }
}

/**
 * The variables of a preview, without their values.
 *
 * The prompt of the workers and the report of the flow name the variables of
 * a preview, and never their values: a value of the machine is a secret.
 */
export function previewEnvVariables(env: Record<string, string> | undefined): PreviewEnvVar[] {
  return parsePreviewEnv(env).variables.map((variable) => ({
    name: variable.name,
    source: variable.source,
  }))
}

/** The environment of a preview: the values and where they come from. */
export type PreviewEnv = {
  /** The values that go into the container of the preview. */
  values: Record<string, string>
  /** The variables of the preview, without their values. */
  variables: PreviewEnvVar[]
  /** The variables whose value the environment of the machine does not have. */
  missing: string[]
  /** What could not be used, in words for the human. */
  problems: string[]
}

/**
 * The environment of a preview.
 *
 * The values come from the configuration of the project or from the
 * environment of the machine. A variable of the machine that is not there
 * does not reach the container, and it is named: the preview would run
 * without it.
 */
export function resolvePreviewEnv(
  env: Record<string, string> | undefined,
  machineEnv: NodeJS.ProcessEnv = process.env,
): PreviewEnv {
  const parsed = parsePreviewEnv(env)
  const values: Record<string, string> = {}
  const missing: string[] = []
  for (const variable of parsed.variables) {
    if (variable.source === "machine") {
      const value = variable.reference ? machineEnv[variable.reference] : undefined
      if (value === undefined) {
        missing.push(variable.name)
        parsed.problems.push(
          `The environment of the machine has no ${variable.reference}, so the preview gets no ${variable.name}.`,
        )
        continue
      }
      values[variable.name] = value
      continue
    }
    if (variable.value === undefined) continue
    values[variable.name] = variable.value
  }
  return {
    values,
    variables: parsed.variables.map((variable) => ({
      name: variable.name,
      source: variable.source,
    })),
    missing,
    problems: parsed.problems,
  }
}

/**
 * The variables of a preview, in words for the human.
 *
 * Only the names and the place of the values are named: a value of the
 * machine is a secret, and it never enters a report, a log or a prompt.
 */
export function describePreviewEnv(variables: PreviewEnvVar[]): string {
  if (variables.length === 0) return ""
  return variables
    .map((variable) =>
      variable.source === "machine"
        ? `- \`${variable.name}\` — the value comes from the environment of the machine`
        : `- \`${variable.name}\` — the value comes from the configuration of the project`,
    )
    .join("\n")
}

/** The file of the variables of a preview, in the state directory. */
export function previewEnvFilePath(stateDir: string, project: string, kind: RouteKind): string {
  return join(previewRecordsDir(stateDir), `${project}-${kind}.env`)
}

/**
 * Write the variables of a preview into a file of the state directory.
 *
 * The file holds the values of the variables, and they may be secrets: it
 * lives outside of every repository, only the machine can read it, and it
 * goes away with the container that was made of it. The values never come
 * into a command line, where every process of the machine could read them.
 */
export function writePreviewEnvFile(
  stateDir: string,
  project: string,
  kind: RouteKind,
  values: Record<string, string>,
): string | undefined {
  const names = Object.keys(values)
  if (names.length === 0) return undefined
  const folder = previewRecordsDir(stateDir)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const path = previewEnvFilePath(stateDir, project, kind)
  const content = names.map((name) => `${name}=${values[name]}`).join("\n") + "\n"
  writeFileSync(path, content, { mode: 0o600 })
  chmodSync(path, 0o600)
  return path
}

/** Forget the file of the variables of a preview. */
export function removePreviewEnvFile(path: string | undefined): void {
  if (!path) return
  try {
    rmSync(path, { force: true })
  } catch {
    // The file is gone or was never there.
  }
}

/**
 * Build a project in a container and serve it.
 *
 * The stack of the preview is detected here, from the folder that is built:
 * the development preview from the worktree of the task, the production
 * preview from the checkout of the machine. A project that starts empty is
 * therefore detected from the code that the implementer has written.
 *
 * The preview is registered only when it answers: the plugin waits for the
 * readiness path and only then writes the route. A preview that does not
 * become ready comes back with the output of its container, and it never
 * blocks the flow that asked for it.
 */
export async function startPreview(options: {
  /** The folder of the project that is built. The stack is detected in it. */
  projectDir: string
  /** The name of the project, as it appears in the hostname. */
  project: string
  kind: RouteKind
  /** What the project says about its own preview. */
  override?: PreviewConfig
  /** The local domain of the machine. */
  domain: string
  /** The domain of the development previews. */
  devDomain: string
  /** The state directory of the machine. */
  stateDir?: string
  runner?: CommandRunner
  /** The ports that are already taken on the machine. */
  taken?: Set<number>
  /** The port of the preview server on the machine. It is chosen when it is not given. */
  port?: number
  /** The milliseconds the build may take. */
  buildTimeoutMs?: number
  /** The environment of the machine. The values of the variables come from it. */
  machineEnv?: NodeJS.ProcessEnv
}): Promise<PreviewResult> {
  const runner = options.runner ?? runShell
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const { project, kind } = options
  // The environment of the preview. The values of the machine are secrets:
  // they reach the container of the preview, and nowhere else.
  const env = resolvePreviewEnv(options.override?.env, options.machineEnv)
  const envReport = {
    env: env.variables,
    ...(env.missing.length > 0 ? { missingEnv: env.missing } : {}),
    ...(env.problems.length > 0 ? { envProblems: env.problems } : {}),
  }
  // A project without a web app has nothing to serve. The plugin builds
  // neither an image nor a container for it, and it says so in words.
  if (!hasWebApp(options.projectDir, options.override)) {
    return {
      ok: false,
      reason:
        "This project has no web app: it has no build script, no start script and no output folder. It gets no preview.",
      ...envReport,
    }
  }
  const stack = stackWithOverride(detectStack(options.projectDir), options.override)
  const host = kind === "development" ? `${project}.${options.devDomain}` : `${project}.${options.domain}`
  const container = containerNameOf(project, kind)
  const stamp = nextStamp()
  const image = imageNameOf(project, kind, stamp)

  const port =
    options.port ?? (await findFreePort(preferredPortOf(project, kind), options.taken ?? new Set<number>()))
  const context = await prepareContext(options.projectDir, project, stack)
  if (!context.ok) {
    return { ok: false, reason: context.reason, ...envReport }
  }

  const build = await runner(
    `docker build --tag ${shellQuote(image)} --file ${shellQuote(context.dockerfile)} ${shellQuote(context.directory)}`,
    { cwd: options.projectDir, timeoutMs: options.buildTimeoutMs ?? BUILD_TIMEOUT_MS },
  )
  if (!build.ok) {
    removeContext(context)
    return {
      ok: false,
      reason: `The image of the preview could not be built.`,
      output: build.output,
      ...envReport,
    }
  }

  // The container of the previous preview of this project goes first: the
  // production preview is replaced by the next flow, and its old container
  // is removed with it.
  const previous = readPreviewRecord(stateDir, project, kind)
  await runner(`docker rm --force ${shellQuote(container)}`, { timeoutMs: 120_000 })

  // The image of the previous preview goes with its container. The image
  // comes from the record of the preview and not from a guess about its
  // name: every build of a preview gets a tag of its own.
  if (previous?.image && previous.image !== image) {
    await removePreviewImage({
      runner,
      stateDir,
      image: previous.image,
      preview: { project, kind },
    })
  }

  // The variables of the preview go into a file of the state directory: the
  // values never come into a command line, where every process of the machine
  // could read them.
  const envFile = writePreviewEnvFile(stateDir, project, kind, env.values)

  try {
    const created = await runner(
      [
        "docker create",
        `--name ${shellQuote(container)}`,
        `--publish 127.0.0.1:${port}:${stack.port}`,
        `--env PORT=${stack.port}`,
        "--env HOST=0.0.0.0",
        ...(envFile ? [`--env-file ${shellQuote(envFile)}`] : []),
        shellQuote(image),
      ].join(" "),
      { timeoutMs: 120_000 },
    )
    if (!created.ok) {
      removeContext(context)
      return {
        ok: false,
        reason: "The container of the preview could not be created.",
        output: created.output,
        ...envReport,
      }
    }

    const started = await runner(`docker start ${shellQuote(container)}`, { timeoutMs: 120_000 })
    if (!started.ok) {
      const output = await containerOutput(runner, container)
      removeContext(context)
      return {
        ok: false,
        reason: "The container of the preview did not start.",
        output: [started.output, output].filter((line) => line.length > 0).join("\n"),
        ...envReport,
      }
    }
    removeContext(context)

    const ready = await waitForReady(port, stack.readyPath, stack.timeoutMs)
    if (!ready.ok) {
      const output = await containerOutput(runner, container)
      await runner(`docker rm --force ${shellQuote(container)}`, { timeoutMs: 120_000 })
      return {
        ok: false,
        reason:
          ready.status !== undefined
            ? `The preview answered with the status ${ready.status} on ${stack.readyPath}. A preview counts as ready only when the readiness path answers with a status from 200 to 399.`
            : [
                `The preview did not answer on ${stack.readyPath} within ${Math.round(stack.timeoutMs / 1000)} seconds.`,
                ready.detail ?? "",
              ]
                .filter((line) => line.length > 0)
                .join(" "),
        output,
        ...envReport,
      }
    }

    registerRoute(stateDir, project, kind, port)
    writePreviewRecord(stateDir, {
      project,
      kind,
      container,
      image,
      port,
      host,
      updatedAt: Date.now(),
    })

    return {
      ok: true,
      host,
      url: `https://${host}/`,
      port,
      container,
      ...envReport,
    }
  } finally {
    // The file of the variables goes away with the container that was made of
    // it: the values of the machine do not stay on the machine.
    removePreviewEnvFile(envFile)
    // The previews that no preview uses any more go away with the build that
    // found them: a build that failed and a preview that never became ready
    // leave images behind, and the disk of the machine does not fill up over
    // the weeks. A record whose container is gone goes with them.
    await sweepPreviews({ stateDir, runner })
  }
}

/** The output of the container of a preview. */
export async function containerOutput(runner: CommandRunner, container: string): Promise<string> {
  const logs = await runner(`docker logs --tail 200 ${shellQuote(container)}`, { timeoutMs: 60_000 })
  return logs.output.trim()
}

/**
 * Wait until the readiness path of the preview answers.
 *
 * The preview is registered only when it answers, so that a route never
 * points at a server that is not there. A preview counts as ready only with
 * a status from 200 to 399: a preview that answers with 404 or with an error
 * serves nothing, and it is not ready.
 */
export async function waitForReady(
  port: number,
  readyPath: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status?: number; detail?: string }> {
  const deadline = Date.now() + timeoutMs
  const url = `http://127.0.0.1:${port}${readyPath.startsWith("/") ? readyPath : `/${readyPath}`}`
  let detail = "The preview did not answer."
  let status: number | undefined
  while (Date.now() < deadline) {
    try {
      const answer = await fetch(url, { signal: AbortSignal.timeout(5_000) })
      status = answer.status
      if (answer.status >= 200 && answer.status < 400) return { ok: true, status: answer.status }
      detail = `the readiness path answered with the status ${answer.status}.`
    } catch (error) {
      detail = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  return { ok: false, ...(status !== undefined ? { status } : {}), detail }
}

/** Register the route of a preview. */
export function registerRoute(stateDir: string, project: string, kind: RouteKind, port: number): void {
  const path = routesPath(stateDir)
  const registry = loadRoutes(path)
  saveRoutes(path, upsertRoute(registry, { project, kind, port, updatedAt: Date.now() }))
}

/**
 * Remove the preview of a project.
 *
 * The container and the image go, and the route of the preview is removed
 * with them, so that the proxy does not forward to a server that is gone.
 * The image goes with the preview, unless another preview of the machine
 * still uses it.
 */
export async function stopPreview(options: {
  project: string
  kind: RouteKind
  stateDir?: string
  runner?: CommandRunner
}): Promise<void> {
  const runner = options.runner ?? runShell
  const stateDir = options.stateDir ?? FLOW_STATE_DIR
  const record = readPreviewRecord(stateDir, options.project, options.kind)
  const container = record?.container ?? containerNameOf(options.project, options.kind)
  await runner(`docker rm --force ${shellQuote(container)}`, { timeoutMs: 120_000 })
  if (record?.image) {
    await removePreviewImage({
      runner,
      stateDir,
      image: record.image,
      preview: { project: options.project, kind: options.kind },
    })
  }
  removePreviewRecord(stateDir, options.project, options.kind)
  const path = routesPath(stateDir)
  const registry = loadRoutes(path)
  if (findRoute(registry, options.project, options.kind)) {
    saveRoutes(path, removeRoute(registry, options.project, options.kind))
  }
}

/**
 * The folder of the build of the image of a preview.
 *
 * The project is copied into it without the folders that never belong in an
 * image, so that the dependencies of the machine never replace the ones of
 * the image. The build output of the host never comes along either: a stale
 * build would be served instead of the build of the image. The project that
 * has its own Dockerfile is built in its own folder, with its own rules.
 */
async function prepareContext(
  projectDir: string,
  project: string,
  stack: PreviewStack,
): Promise<
  | { ok: true; directory: string; dockerfile: string; temporary: boolean }
  | { ok: false; reason: string }
> {
  const own = ["Dockerfile", "Dockerfile.dev", "dockerfile"].find((name) =>
    existsSync(join(projectDir, name)),
  )
  if (own) {
    return {
      ok: true,
      directory: projectDir,
      dockerfile: join(projectDir, own),
      temporary: false,
    }
  }
  const directory = mkdtempSync(join(tmpdir(), `flow-preview-${project}-`))
  // A project without a build has no build output: its folders are the
  // project itself, and they stay.
  const outputs = stack.buildCommand ? BUILD_OUTPUT_FOLDERS : []
  try {
    cpSync(projectDir, directory, {
      recursive: true,
      filter: (source) => {
        const name = basename(source)
        return !IGNORED_IN_IMAGE.has(name) && !outputs.includes(name)
      },
    })
  } catch (error) {
    rmSync(directory, { recursive: true, force: true })
    return {
      ok: false,
      reason: `The files of the project could not be copied for the image: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const dockerfile = join(directory, "Dockerfile")
  writeFileSync(
    dockerfile,
    generateDockerfile({
      stack,
      hasLockfile: existsSync(join(projectDir, lockfileOf(projectDir) ?? "")),
      hasPackageJson: existsSync(join(projectDir, "package.json")),
      project,
      projectDir,
    }),
  )
  if (stack.id === "astro" || stack.id === "static") {
    const server = join(PLUGIN_DIR, "templates", "preview", "serve.mjs")
    if (existsSync(server)) {
      cpSync(server, join(directory, "serve.mjs"))
    }
  }
  return { ok: true, directory, dockerfile, temporary: true }
}

/** Remove the folder of the build, when the plugin made it. */
function removeContext(context: { directory: string; temporary: boolean }): void {
  if (!context.temporary) return
  rmSync(context.directory, { recursive: true, force: true })
}
