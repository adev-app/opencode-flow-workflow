import { createServer, type Server } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  containerNameOf,
  describePreviewEnv,
  detectStack,
  findFreePort,
  generateDockerfile,
  imageNameOf,
  preferredPortOf,
  previewContextFor,
  previewEnv,
  previewEnvVariables,
  projectNameOf,
  readPreviewRecord,
  removeUnusedPreviewImages,
  resolvePreviewEnv,
  stackWithOverride,
  startPreview,
  stopPreview,
  sweepPreviews,
  waitForReady,
  writePreviewRecord,
} from "../preview.ts"
import { loadRoutes } from "../routes.ts"
import type { CommandRunner } from "../runner.ts"
import type { CommandResult } from "../types.ts"

const DOMAIN = "local.test"
const DEV_DOMAIN = "dev.local.test"

const cleanups: (() => Promise<void> | void)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    if (cleanup) await cleanup()
  }
})

/** A project with the files that are given. */
function project(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "flow-project-"))
  const directory = join(root, "my-app")
  mkdirSync(directory, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(directory, name)), { recursive: true })
    writeFileSync(join(directory, name), content)
  }
  return directory
}

/** A server that answers every request with a status. */
async function startServer(status = 200): Promise<{ port: number; stop: () => Promise<void> }> {
  const server: Server = createServer((_request, response) => {
    response.writeHead(status, { "Content-Type": "text/plain" })
    response.end("the preview answers")
  })
  await new Promise<void>((resolve) => server.listen(0, resolve))
  const address = server.address()
  const port = typeof address === "object" && address ? address.port : 0
  const stop = async (): Promise<void> => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  cleanups.push(stop)
  return { port, stop }
}

/**
 * A runner that answers like a machine with a working Docker.
 *
 * It keeps the Dockerfile and the content of the build context of every
 * build, so that a test can look at what the image is really made of. It
 * also keeps the containers that are there, so that the sweep of the
 * previews sees what a real machine would see, and the file of the variables
 * of every container that was created.
 */
function stubbedDocker(answers: Record<string, CommandResult> = {}): {
  runner: CommandRunner
  calls: string[]
  dockerfiles: string[]
  contexts: string[]
  envFiles: string[]
} {
  const calls: string[] = []
  const dockerfiles: string[] = []
  const contexts: string[] = []
  const envFiles: string[] = []
  const containers = new Set<string>()
  const runner: CommandRunner = async (command) => {
    calls.push(command)
    if (command.startsWith("docker build")) {
      const file = /--file '([^']*)'/.exec(command)?.[1]
      const directory = /'([^']*)'$/.exec(command)?.[1]
      if (file) dockerfiles.push(readFileSync(file, "utf8"))
      if (directory) contexts.push(readdirSync(directory).sort().join(", "))
    }
    if (command.startsWith("docker create")) {
      const name = /--name '([^']*)'/.exec(command)?.[1]
      if (name) containers.add(name)
      // The file of the variables is read while the container is created: it
      // goes away with it.
      const variables = /--env-file '([^']*)'/.exec(command)?.[1]
      if (variables && existsSync(variables)) envFiles.push(readFileSync(variables, "utf8"))
    }
    if (command.startsWith("docker rm --force")) {
      const name = /'([^']*)'$/.exec(command)?.[1]
      if (name) containers.delete(name)
    }
    for (const [prefix, answer] of Object.entries(answers)) {
      if (command.startsWith(prefix)) return answer
    }
    if (command.startsWith("docker ps")) {
      return {
        ok: true,
        exitCode: 0,
        output: [...containers].join("\n"),
        timedOut: false,
      }
    }
    return { ok: true, exitCode: 0, output: "", timedOut: false }
  }
  return { runner, calls, dockerfiles, contexts, envFiles }
}

describe("the stack of a project", () => {
  it("recognizes Next.js", () => {
    const directory = project({
      "package.json": JSON.stringify({ dependencies: { next: "15.0.0" }, scripts: { build: "next build" } }),
    })
    const stack = detectStack(directory)
    expect(stack.id).toBe("next")
    expect(stack.label).toBe("Next.js")
    expect(stack.buildCommand).toBe("npm run build")
    expect(stack.startCommand).toContain("next start")
    expect(stack.port).toBe(3000)
  })

  it("recognizes Vite", () => {
    const directory = project({
      "package.json": JSON.stringify({ devDependencies: { vite: "6.0.0" } }),
      "vite.config.ts": "export default {}",
    })
    const stack = detectStack(directory)
    expect(stack.id).toBe("vite")
    expect(stack.buildCommand).toBe("npx vite build")
    expect(stack.startCommand).toContain("vite preview")
    expect(stack.port).toBe(4173)
  })

  it("recognizes Nuxt", () => {
    const directory = project({
      "package.json": JSON.stringify({ devDependencies: { nuxt: "3.0.0" } }),
    })
    const stack = detectStack(directory)
    expect(stack.id).toBe("nuxt")
    expect(stack.startCommand).toContain(".output/server/index.mjs")
  })

  it("recognizes Astro", () => {
    const directory = project({
      "package.json": JSON.stringify({ devDependencies: { astro: "5.0.0" } }),
      "astro.config.mjs": "export default {}",
    })
    const stack = detectStack(directory)
    expect(stack.id).toBe("astro")
    expect(stack.outputDir).toBe("dist")
  })

  it("recognizes a static build", () => {
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
      dist: "",
    })
    const stack = detectStack(directory)
    expect(stack.id).toBe("static")
    expect(stack.outputDir).toBe("dist")
  })

  it("recognizes a Node server", () => {
    const directory = project({
      "package.json": JSON.stringify({ scripts: { start: "node server.js" } }),
    })
    const stack = detectStack(directory)
    expect(stack.id).toBe("node")
    expect(stack.startCommand).toBe("npm run start")
  })

  it("takes the package manager of the project", () => {
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
      "pnpm-lock.yaml": "",
    })
    expect(detectStack(directory).packageManager).toBe("pnpm")
    expect(detectStack(directory).buildCommand).toBe("pnpm run build")
  })

  it("lets the project say how it is built", () => {
    const directory = project({
      "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }),
    })
    const detected = detectStack(directory)
    const stack = stackWithOverride(detected, {
      buildCommand: "pnpm build:custom",
      startCommand: "pnpm start:custom",
      port: 4000,
      readyPath: "/healthz",
      timeoutMs: 1234,
    })
    expect(stack.buildCommand).toBe("pnpm build:custom")
    expect(stack.startCommand).toBe("pnpm start:custom")
    expect(stack.port).toBe(4000)
    expect(stack.readyPath).toBe("/healthz")
    expect(stack.timeoutMs).toBe(1234)
  })

  it("keeps the port of the stack in the command that starts it", () => {
    const directory = project({
      "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }),
    })
    const stack = stackWithOverride(detectStack(directory), { port: 4321 })
    expect(stack.startCommand).toContain("-p 4321")
  })

  it("ignores a stack that the plugin does not know", () => {
    const directory = project({
      "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }),
    })
    const stack = stackWithOverride(detectStack(directory), { stack: "svelte-kit" })
    expect(stack.id).toBe("next")
    expect(stack.startCommand).toContain("next start")
  })
})

describe("the image of a preview", () => {
  it("installs the dependencies with the lockfile of the project", () => {
    const directory = project({
      "package.json": JSON.stringify({
        dependencies: { next: "15.0.0" },
        scripts: { build: "next build" },
      }),
      "package-lock.json": "{}",
    })
    const stack = detectStack(directory)
    const dockerfile = generateDockerfile({
      stack,
      hasLockfile: true,
      hasPackageJson: true,
      project: "my-app",
      projectDir: directory,
    })
    expect(dockerfile).toContain("COPY package.json package-lock.json ./")
    expect(dockerfile).toContain("RUN npm ci --no-audit --no-fund")
    expect(dockerfile).toContain("RUN npm run build")
    expect(dockerfile).toContain("EXPOSE 3000")
  })

  it("copies the lockfile only when the project has one", () => {
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    const stack = detectStack(directory)
    const dockerfile = generateDockerfile({
      stack,
      hasLockfile: false,
      hasPackageJson: true,
      project: "my-app",
      projectDir: directory,
    })
    expect(dockerfile).toContain("COPY package.json ./")
    expect(dockerfile).not.toContain("package-lock.json")
  })

  it("builds inside the image and starts the server of the stack", () => {
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
      "vite.config.ts": "export default {}",
    })
    const stack = detectStack(directory)
    const dockerfile = generateDockerfile({
      stack,
      hasLockfile: false,
      hasPackageJson: true,
      project: "my-app",
      projectDir: directory,
    })
    expect(dockerfile).toContain("RUN npm install --no-audit --no-fund")
    expect(dockerfile).toContain("RUN npm run build")
    expect(dockerfile).toContain("CMD npx vite preview --host 0.0.0.0 --port 4173 --strictPort")
  })
})

describe("the ports of the previews", () => {
  it("keeps the ports of the proxy free", () => {
    for (const project of ["my-app", "other", "a"]) {
      for (const kind of ["production", "development"] as const) {
        const port = preferredPortOf(project, kind)
        expect([80, 443, 8080, 8443]).not.toContain(port)
      }
    }
  })

  it("gives two previews of the same project two ports", () => {
    const production = preferredPortOf("my-app", "production")
    const development = preferredPortOf("my-app", "development")
    expect(production).not.toBe(development)
  })

  it("takes a port that nothing listens on", async () => {
    const taken = new Set<number>()
    const first = await findFreePort(preferredPortOf("my-app", "development"), taken)
    taken.add(first)
    const second = await findFreePort(preferredPortOf("my-app", "development"), taken)
    expect(second).not.toBe(first)
  })
})

describe("the readiness of a preview", () => {
  it("waits until the path answers", async () => {
    const server = await startServer()
    const ready = await waitForReady(server.port, "/", 5_000)
    expect(ready.ok).toBe(true)
  })

  it("is ready with a status from 200 to 399", async () => {
    const server = await startServer(302)
    const ready = await waitForReady(server.port, "/", 5_000)
    expect(ready.ok).toBe(true)
    expect(ready.status).toBe(302)
  })

  it("is not ready when the path answers with a 404", async () => {
    const server = await startServer(404)
    const ready = await waitForReady(server.port, "/", 1_000)
    expect(ready.ok).toBe(false)
    expect(ready.status).toBe(404)
    expect(ready.detail).toContain("404")
  })

  it("gives up when the preview does not answer", async () => {
    const ready = await waitForReady(1, "/", 1_000)
    expect(ready.ok).toBe(false)
    expect(ready.detail?.length).toBeGreaterThan(0)
  })
})

describe("the environment of the test command", () => {
  it("names the preview and the certificate of the machine", () => {
    const directory = project({
      "package.json": JSON.stringify({ dependencies: { next: "15.0.0" } }),
    })
    const preview = previewContextFor({
      projectDir: directory,
      setup: { domain: DOMAIN },
      stateDir: "/state/of/the/machine",
    })
    expect(preview).toBeTruthy()
    expect(preview?.host).toBe(`my-app.${DEV_DOMAIN}`)
    expect(preview?.url).toBe(`https://my-app.${DEV_DOMAIN}/`)

    const env = previewEnv(preview)
    expect(env.FLOW_DEV_URL).toBe(`https://my-app.${DEV_DOMAIN}/`)
    expect(env.FLOW_DEV_HOST).toBe(`my-app.${DEV_DOMAIN}`)
    expect(env.FLOW_PROXY_CA).toContain("ca.crt")
    expect(env.NODE_EXTRA_CA_CERTS).toBe(env.FLOW_PROXY_CA)
    expect(env.SSL_CERT_FILE).toBe(env.FLOW_PROXY_CA)
    expect(env.CURL_CA_BUNDLE).toBe(env.FLOW_PROXY_CA)
  })

  it("has no preview without a local domain", () => {
    expect(previewContextFor({ projectDir: "/tmp", setup: {} })).toBeUndefined()
    expect(previewEnv(undefined)).toEqual({})
  })
})

describe("the preview of a project", () => {
  it("registers the route only when the preview answers", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    const { runner, calls } = stubbedDocker()

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(result.ok).toBe(true)
    expect(result.host).toBe(`my-app.${DEV_DOMAIN}`)
    expect(result.url).toBe(`https://my-app.${DEV_DOMAIN}/`)
    expect(result.port).toBe(server.port)
    expect(calls.some((call) => call.startsWith("docker build"))).toBe(true)
    expect(calls.some((call) => call.startsWith("docker create"))).toBe(true)
    expect(calls.some((call) => call.startsWith("docker start"))).toBe(true)

    const routes = loadRoutes(join(stateDir, "routes.json")).routes
    expect(routes.length).toBe(1)
    expect(routes[0]?.project).toBe("my-app")
    expect(routes[0]?.kind).toBe("development")
    expect(routes[0]?.port).toBe(server.port)
  })

  it("reports the output of the container when the preview does not become ready", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    const { runner } = stubbedDocker({
      "docker logs": { ok: true, exitCode: 0, output: "the container says it is broken", timedOut: false },
    })

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      override: { timeoutMs: 1_000 },
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: 1,
    })

    expect(result.ok).toBe(false)
    expect(result.reason).toContain("did not answer")
    expect(result.output).toContain("the container says it is broken")
    const routes = loadRoutes(join(stateDir, "routes.json")).routes
    expect(routes.length).toBe(0)
  })

  it("names the status and the output of the container when the preview answers with a 404", async () => {
    const server = await startServer(404)
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { start: "node server.js" } }),
    })
    const { runner } = stubbedDocker({
      "docker logs": { ok: true, exitCode: 0, output: "the container says it is broken", timedOut: false },
    })

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      override: { timeoutMs: 1_000 },
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(result.ok).toBe(false)
    expect(result.reason).toContain("404")
    expect(result.output).toContain("the container says it is broken")
    const routes = loadRoutes(join(stateDir, "routes.json")).routes
    expect(routes.length).toBe(0)
  })

  it("removes the container and the route when the preview ends", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    const { runner, calls } = stubbedDocker()

    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    await stopPreview({ project: "my-app", kind: "development", stateDir, runner })
    expect(calls.some((call) => call.startsWith("docker rm --force"))).toBe(true)
    const routes = loadRoutes(join(stateDir, "routes.json")).routes
    expect(routes.length).toBe(0)
  })

  it("names the container and the image of a preview", () => {
    expect(containerNameOf("my-app", "production")).toBe("flow-preview-my-app-production")
    expect(imageNameOf("my-app", "production", 42)).toBe("flow-preview/my-app-production:42")
    expect(projectNameOf("/srv/projects/My App")).toBe("my-app")
  })

  it("builds a project with its own Dockerfile in its own folder", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      Dockerfile: "FROM node:22-alpine\n",
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    const { runner, calls } = stubbedDocker()

    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "production",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    const build = calls.find((call) => call.startsWith("docker build"))
    expect(build).toBeTruthy()
    expect(build).toContain(`--file '${join(directory, "Dockerfile")}'`)
    expect(existsSync(join(directory, "Dockerfile"))).toBe(true)
  })
})

describe("the images of the previews", () => {
  /** A preview of a project, with the state directory of the machine. */
  async function startADevelopmentPreview(options: {
    stateDir: string
    runner: CommandRunner
    port: number
  }): Promise<void> {
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir: options.stateDir,
      runner: options.runner,
      port: options.port,
    })
  }

  it("removes the image of the previous preview when it builds a new one", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const { runner, calls } = stubbedDocker()

    await startADevelopmentPreview({ stateDir, runner, port: server.port })
    const previous = readPreviewRecord(stateDir, "my-app", "development")
    const image = previous?.image ?? ""
    expect(image).not.toBe("")

    // The preview of the project is built again: it replaces the previous
    // one, and the image of the previous one goes with it.
    await startADevelopmentPreview({ stateDir, runner, port: server.port })

    expect(calls).toContain(`docker image rm '${image}'`)
    const current = readPreviewRecord(stateDir, "my-app", "development")
    expect(current?.image).not.toBe(image)
  })

  it("removes the image of the preview when the preview ends", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const { runner, calls } = stubbedDocker()

    await startADevelopmentPreview({ stateDir, runner, port: server.port })
    const record = readPreviewRecord(stateDir, "my-app", "development")
    const image = record?.image ?? ""
    expect(image).not.toBe("")

    await stopPreview({ project: "my-app", kind: "development", stateDir, runner })

    expect(calls).toContain(`docker image rm '${image}'`)
  })

  it("keeps the image of a preview that another preview uses", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const { runner, calls } = stubbedDocker()

    await startADevelopmentPreview({ stateDir, runner, port: server.port })
    const record = readPreviewRecord(stateDir, "my-app", "development")
    const image = record?.image ?? ""
    expect(image).not.toBe("")

    // The production preview of the project runs the same image.
    writePreviewRecord(stateDir, {
      project: "my-app",
      kind: "production",
      container: containerNameOf("my-app", "production"),
      image,
      port: server.port,
      host: `my-app.${DOMAIN}`,
      updatedAt: Date.now(),
    })

    await stopPreview({ project: "my-app", kind: "development", stateDir, runner })

    expect(calls).not.toContain(`docker image rm '${image}'`)
  })

  it("removes the images of the previews that no preview uses any more", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    writePreviewRecord(stateDir, {
      project: "my-app",
      kind: "development",
      container: containerNameOf("my-app", "development"),
      image: "flow-preview/my-app-development:1",
      port: 3000,
      host: `my-app.${DEV_DOMAIN}`,
      updatedAt: Date.now(),
    })
    const { runner, calls } = stubbedDocker({
      "docker images": {
        ok: true,
        exitCode: 0,
        output: [
          "flow-preview/my-app-development:1",
          "flow-preview/old-app-production:2",
          "node:22-alpine",
          "<none>:<none>",
        ].join("\n"),
        timedOut: false,
      },
    })

    const removed = await removeUnusedPreviewImages({ stateDir, runner })

    expect(removed).toEqual(["flow-preview/old-app-production:2"])
    expect(calls).toContain("docker image rm 'flow-preview/old-app-production:2'")
    // The image that a preview uses stays, and the images of the other
    // things of the machine are never touched.
    expect(calls).not.toContain("docker image rm 'flow-preview/my-app-development:1'")
    expect(calls.some((call) => call.includes("node:22-alpine"))).toBe(false)
  })

  it("removes the images that no preview uses any more when it builds a preview", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const { runner, calls } = stubbedDocker({
      "docker images": {
        ok: true,
        exitCode: 0,
        output: "flow-preview/old-app-production:2\n",
        timedOut: false,
      },
    })

    await startADevelopmentPreview({ stateDir, runner, port: server.port })

    expect(calls).toContain("docker image rm 'flow-preview/old-app-production:2'")
  })

  it("keeps the image of the previous preview when the build of the new one fails", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const { runner, calls } = stubbedDocker({
      "docker build": { ok: false, exitCode: 1, output: "the build failed", timedOut: false },
    })

    await startADevelopmentPreview({ stateDir, runner, port: server.port })

    // Nothing was built, so nothing was removed.
    expect(calls.some((call) => call.startsWith("docker image rm"))).toBe(false)
  })
})

describe("the sweep of the records of the previews", () => {
  /** A record of a preview, with its container and its image. */
  function recordOf(project: string, kind: "production" | "development"): {
    project: string
    kind: "production" | "development"
    container: string
    image: string
    port: number
    host: string
    updatedAt: number
  } {
    return {
      project,
      kind,
      container: containerNameOf(project, kind),
      image: `flow-preview/${project}-${kind}:1`,
      port: 3000,
      host: `${project}.${DOMAIN}`,
      updatedAt: Date.now(),
    }
  }

  it("removes the record of a preview whose container is gone, and the image it names", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const record = recordOf("my-app", "production")
    writePreviewRecord(stateDir, record)
    const { runner, calls } = stubbedDocker({
      // The container of the preview is not on the machine any more.
      "docker ps": { ok: true, exitCode: 0, output: "flow-preview-other-development\n", timedOut: false },
      "docker images": {
        ok: true,
        exitCode: 0,
        output: "flow-preview/my-app-production:1\n",
        timedOut: false,
      },
    })

    const sweep = await sweepPreviews({ stateDir, runner })

    expect(sweep.removedRecords.length).toBe(1)
    expect(sweep.removedRecords[0]?.image).toBe(record.image)
    expect(readPreviewRecord(stateDir, "my-app", "production")).toBeUndefined()
    expect(calls).toContain(`docker image rm '${record.image}'`)
  })

  it("keeps the record of a preview whose container is still there, and its image", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const record = recordOf("my-app", "production")
    writePreviewRecord(stateDir, record)
    const { runner, calls } = stubbedDocker({
      "docker ps": {
        ok: true,
        exitCode: 0,
        output: "flow-preview-my-app-production\n",
        timedOut: false,
      },
      "docker images": {
        ok: true,
        exitCode: 0,
        output: "flow-preview/my-app-production:1\n",
        timedOut: false,
      },
    })

    const sweep = await sweepPreviews({ stateDir, runner })

    expect(sweep.removedRecords).toEqual([])
    expect(readPreviewRecord(stateDir, "my-app", "production")).toBeTruthy()
    expect(calls).not.toContain(`docker image rm '${record.image}'`)
  })

  it("keeps every record when Docker does not answer", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    writePreviewRecord(stateDir, recordOf("my-app", "production"))
    const { runner } = stubbedDocker({
      "docker ps": { ok: false, exitCode: 1, output: "the daemon is not running", timedOut: false },
    })

    const sweep = await sweepPreviews({ stateDir, runner })

    expect(sweep.removedRecords).toEqual([])
    expect(readPreviewRecord(stateDir, "my-app", "production")).toBeTruthy()
  })

  it("keeps a record whose container the machine cannot be asked about", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    // The container of the record does not belong to the previews: the list
    // of the machine cannot hold it.
    writePreviewRecord(stateDir, {
      ...recordOf("my-app", "production"),
      container: "a-container-of-another-thing",
    })
    const { runner } = stubbedDocker({
      "docker ps": { ok: true, exitCode: 0, output: "", timedOut: false },
    })

    const sweep = await sweepPreviews({ stateDir, runner })

    expect(sweep.removedRecords).toEqual([])
    expect(readPreviewRecord(stateDir, "my-app", "production")).toBeTruthy()
  })

  it("asks the machine for the containers of the previews", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const { runner, calls } = stubbedDocker()

    await sweepPreviews({ stateDir, runner })

    expect(calls.some((call) => call.startsWith("docker ps --all --filter"))).toBe(true)
    expect(calls.some((call) => call.includes("name=flow-preview-"))).toBe(true)
  })

  it("removes the record of a preview whose container is gone when it builds the next preview", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    // The record of a preview whose container an older flow removed.
    writePreviewRecord(stateDir, recordOf("ghost-app", "production"))
    const { runner, calls } = stubbedDocker({
      "docker ps": { ok: true, exitCode: 0, output: "flow-preview-my-app-development\n", timedOut: false },
      "docker images": {
        ok: true,
        exitCode: 0,
        output: "flow-preview/ghost-app-production:1\n",
        timedOut: false,
      },
    })

    await startPreview({
      projectDir: project({ "package.json": JSON.stringify({ scripts: { build: "next build" } }) }),
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(readPreviewRecord(stateDir, "ghost-app", "production")).toBeUndefined()
    expect(calls).toContain("docker image rm 'flow-preview/ghost-app-production:1'")
    // The record of the preview that was just built stays.
    expect(readPreviewRecord(stateDir, "my-app", "development")).toBeTruthy()
  })
})

describe("the detection of the stack per build", () => {
  it("gives no preview to a project without a web app", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    // A project with a test script but without a build script, without a
    // start script and without an output folder.
    const directory = project({
      "package.json": JSON.stringify({ scripts: { test: "vitest run" } }),
    })
    const { runner, calls } = stubbedDocker()

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
    })

    expect(result.ok).toBe(false)
    expect(result.reason).toContain("no web app")
    // The plugin builds neither an image nor a container for it.
    expect(calls.filter((call) => call.startsWith("docker"))).toEqual([])
  })

  it("gives a preview to a project with a build script", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "vite build" } }),
    })
    const { runner, dockerfiles } = stubbedDocker()

    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(dockerfiles[0]).toContain("RUN npm run build")
  })

  it("detects the stack when the image is built, from the folder that is built", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    // The project starts as a static site: the implementer has not written
    // any code yet.
    const worktree = project({ "public/index.html": "<h1>hello</h1>" })
    const { runner, dockerfiles } = stubbedDocker()

    await startPreview({
      projectDir: worktree,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    // The implementer wrote a server.
    writeFileSync(
      join(worktree, "package.json"),
      JSON.stringify({ scripts: { start: "node server.js" } }),
    )

    await startPreview({
      projectDir: worktree,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(dockerfiles[0]).not.toContain("CMD npm run start")
    expect(dockerfiles[1]).toContain("CMD npm run start")
  })

  it("builds the development preview from the worktree and the production preview from the checkout", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const checkout = project({ "public/index.html": "<h1>hello</h1>" })
    const worktree = project({
      "package.json": JSON.stringify({ scripts: { start: "node server.js" } }),
    })
    const { runner, dockerfiles } = stubbedDocker()

    await startPreview({
      projectDir: worktree,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })
    await startPreview({
      projectDir: checkout,
      project: "my-app",
      kind: "production",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(dockerfiles[0]).toContain("CMD npm run start")
    expect(dockerfiles[1]).not.toContain("CMD npm run start")
  })

  it("never carries a build output of the host into the image", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "vite build", start: "node server.js" } }),
    })
    // The implementer built on the host before the flow.
    mkdirSync(join(directory, "dist"), { recursive: true })
    writeFileSync(join(directory, "dist", "index.html"), "the build of the host")
    const { runner, dockerfiles, contexts } = stubbedDocker()

    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(contexts[0]).not.toContain("dist")
    expect(dockerfiles[0]).toContain("RUN mkdir -p dist build out")
    expect(dockerfiles[0]).toContain("RUN npm run build")
  })

  it("keeps the folders of a project that has no build", async () => {
    const server = await startServer()
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({})
    mkdirSync(join(directory, "dist"), { recursive: true })
    writeFileSync(join(directory, "dist", "index.html"), "the site of the project")
    const { runner, dockerfiles, contexts } = stubbedDocker()

    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(contexts[0]).toContain("dist")
    expect(dockerfiles[0]).not.toContain("RUN npm run build")
  })
})

describe("the environment of the preview", () => {
  /** A project with a web app, and the state directory of the machine. */
  function withProject(): { directory: string; stateDir: string } {
    const stateDir = mkdtempSync(join(tmpdir(), "flow-state-"))
    const directory = project({
      "package.json": JSON.stringify({ scripts: { build: "next build" } }),
    })
    return { directory, stateDir }
  }

  it("gives the variables of the project to the container", async () => {
    const server = await startServer()
    const { directory, stateDir } = withProject()
    const { runner, calls, envFiles } = stubbedDocker()

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      override: { env: { DATABASE_URL: "file:/app/prisma/dev.db" } },
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(result.ok).toBe(true)
    // The values of the variables never come into a command line.
    const create = calls.find((call) => call.startsWith("docker create"))
    expect(create).toContain("--env-file")
    expect(create).not.toContain("DATABASE_URL")
    // The container gets the variable.
    expect(envFiles[0]).toContain("DATABASE_URL=file:/app/prisma/dev.db")
  })

  it("takes the value of a variable from the environment of the machine", async () => {
    const server = await startServer()
    const { directory, stateDir } = withProject()
    const { runner, envFiles } = stubbedDocker()

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      override: { env: { SESSION_SECRET: "${SESSION_SECRET}" } },
      machineEnv: { SESSION_SECRET: "the-secret-of-the-machine" },
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(result.ok).toBe(true)
    expect(envFiles[0]).toContain("SESSION_SECRET=the-secret-of-the-machine")
    // The variable is named, and its value is not.
    expect(result.env).toEqual([{ name: "SESSION_SECRET", source: "machine" }])
    expect(JSON.stringify(result)).not.toContain("the-secret-of-the-machine")
  })

  it("keeps the value of a variable out of the report", () => {
    const variables = previewEnvVariables({
      DATABASE_URL: "file:/app/prisma/dev.db",
      SESSION_SECRET: "${SESSION_SECRET}",
    })
    const text = describePreviewEnv(variables)
    expect(text).toContain("`DATABASE_URL`")
    expect(text).toContain("the configuration of the project")
    expect(text).toContain("`SESSION_SECRET`")
    expect(text).toContain("the environment of the machine")
    // A value never comes into the report: only the name and the place of it.
    expect(text).not.toContain("file:/app/prisma/dev.db")
  })

  it("names a variable that the environment of the machine does not have", async () => {
    const server = await startServer()
    const { directory, stateDir } = withProject()
    const { runner, envFiles } = stubbedDocker()

    const result = await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      override: { env: { SESSION_SECRET: "${SESSION_SECRET}" } },
      machineEnv: {},
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    expect(result.ok).toBe(true)
    // The preview runs without the variable, and the flow is told about it.
    expect(result.missingEnv).toEqual(["SESSION_SECRET"])
    expect(result.envProblems?.join(" ")).toContain("SESSION_SECRET")
    expect(envFiles.length).toBe(0)
  })

  it("refuses a name that is not the name of a variable", () => {
    const env = resolvePreviewEnv({ "not a name": "a value" })
    expect(env.values).toEqual({})
    expect(env.problems.join(" ")).toContain("not a name")
  })

  it("forgets the file of the variables when the container is made", async () => {
    const server = await startServer()
    const { directory, stateDir } = withProject()
    const { runner, calls } = stubbedDocker()

    await startPreview({
      projectDir: directory,
      project: "my-app",
      kind: "development",
      override: { env: { DATABASE_URL: "file:/app/prisma/dev.db" } },
      domain: DOMAIN,
      devDomain: DEV_DOMAIN,
      stateDir,
      runner,
      port: server.port,
    })

    const create = calls.find((call) => call.startsWith("docker create"))
    const file = /--env-file '([^']*)'/.exec(create ?? "")?.[1]
    expect(file).toBeTruthy()
    // The values of the machine do not stay on the machine.
    expect(existsSync(file!)).toBe(false)
  })
})
