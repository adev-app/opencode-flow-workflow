import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { certificateExpiry, ensureCertificateAuthority, installTrustedCertificate } from "../ca.ts"
import type { Distribution } from "../distribution.ts"
import { runShell, type CommandRunner } from "../runner.ts"

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "flow-ca-"))
}

/** Debian, the distribution of the first trust store. */
const debian: Distribution = { name: "Debian GNU/Linux", id: "debian", family: "debian" }

/** Fedora, the distribution of the second trust store. */
const fedora: Distribution = { name: "Fedora Linux", id: "fedora", family: "rhel" }

describe("the certificate authority of the machine", () => {
  it("creates a root certificate and a leaf certificate with the names of the machine", async () => {
    const dir = temporaryDirectory()
    const authority = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })

    expect(authority.created.length).toBeGreaterThan(0)
    expect(authority.names).toEqual([
      "*.local.test",
      "*.dev.local.test",
      "ca.local.test",
      "opencode.local.test",
    ])

    const names = await runShell(
      `openssl x509 -in ${authority.paths.leafCert} -noout -ext subjectAltName`,
    )
    expect(names.ok).toBe(true)
    const flat = names.output.replace(/\s+/g, "")
    expect(flat).toContain("DNS:*.local.test")
    expect(flat).toContain("DNS:*.dev.local.test")
    expect(flat).toContain("DNS:ca.local.test")
    // The host of the web UI of OpenCode is covered by the certificate of
    // the machine.
    expect(flat).toContain("DNS:opencode.local.test")
  })

  it("writes the private keys with the mode 0600", async () => {
    const dir = temporaryDirectory()
    const authority = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    expect(statSync(authority.paths.caKey).mode & 0o777).toBe(0o600)
    expect(statSync(authority.paths.leafKey).mode & 0o777).toBe(0o600)
  })

  it("keeps the root certificate outside of the repository", async () => {
    const dir = temporaryDirectory()
    const authority = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    expect(authority.paths.caKey.startsWith(dir)).toBe(true)
    expect(readFileSync(authority.paths.caCert, "utf8")).toContain("BEGIN CERTIFICATE")
  })

  it("changes nothing when it runs a second time", async () => {
    const dir = temporaryDirectory()
    const first = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    const rootBefore = statSync(first.paths.caCert).mtimeMs
    const second = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    expect(second.created).toEqual([])
    expect(second.renewed).toBe(false)
    expect(statSync(second.paths.caCert).mtimeMs).toBe(rootBefore)
  })

  it("knows when the certificate of the machine expires", async () => {
    const dir = temporaryDirectory()
    const authority = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    const expiry = await certificateExpiry(runShell, authority.paths.leafCert)
    expect(expiry).toBeInstanceOf(Date)
    expect((expiry?.getTime() ?? 0) > Date.now()).toBe(true)
    expect(authority.expiresAt).toBeTruthy()
  })

  it("prints the steps of the trust store when the plugin may not change it", async () => {
    const dir = temporaryDirectory()
    const authority = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    const trust = await installTrustedCertificate({
      certPath: authority.paths.caCert,
      uid: 1000,
      platform: "linux",
      distribution: debian,
    })
    expect(trust.ok).toBe(false)
    expect(trust.manualSteps.length).toBeGreaterThan(0)
    expect(trust.manualSteps.join(" ")).toContain("update-ca-certificates")
  })

  it("writes the certificate into the trust store of a distribution with update-ca-trust", async () => {
    const dir = temporaryDirectory()
    const authority = await ensureCertificateAuthority({
      dir,
      domain: "local.test",
      devDomain: "dev.local.test",
    })
    const commands: string[] = []
    const runner: CommandRunner = async (command) => {
      commands.push(command)
      if (command === "command -v update-ca-trust") {
        return { ok: true, exitCode: 0, output: "/usr/bin/update-ca-trust", timedOut: false }
      }
      if (command === "command -v update-ca-certificates") {
        return { ok: false, exitCode: 1, output: "", timedOut: false }
      }
      return { ok: true, exitCode: 0, output: "", timedOut: false }
    }

    const trust = await installTrustedCertificate({
      certPath: authority.paths.caCert,
      runner,
      uid: 0,
      platform: "linux",
      targetDir: dir,
      distribution: fedora,
    })

    expect(trust.ok).toBe(true)
    expect(trust.method).toBe("update-ca-trust extract")
    expect(commands).toContain("update-ca-trust extract")
    // The certificate of the machine is in the trust store.
    expect(existsSync(join(dir, "flow-local-ca.crt"))).toBe(true)
    expect(readFileSync(join(dir, "flow-local-ca.crt"), "utf8")).toContain("BEGIN CERTIFICATE")
  })

  it("prints the exact steps when the machine has no command for the trust store", async () => {
    const runner: CommandRunner = async (command) => {
      if (command.startsWith("command -v")) {
        return { ok: false, exitCode: 1, output: "", timedOut: false }
      }
      return { ok: true, exitCode: 0, output: "", timedOut: false }
    }

    const trust = await installTrustedCertificate({
      certPath: "/tmp/flow-ca.crt",
      runner,
      uid: 0,
      platform: "linux",
      distribution: { name: "Arch Linux", id: "arch", family: "arch" },
    })

    expect(trust.ok).toBe(false)
    expect(trust.method).toBe("none")
    expect(trust.detail).toContain("update-ca-trust")
    expect(trust.manualSteps.length).toBeGreaterThan(0)
    expect(trust.manualSteps.join(" ")).toContain("trust extract-compat")
  })

  it("prints the steps of a distribution that the wizard does not know", async () => {
    const runner: CommandRunner = async (command) => {
      if (command.startsWith("command -v")) {
        return { ok: false, exitCode: 1, output: "", timedOut: false }
      }
      return { ok: true, exitCode: 0, output: "", timedOut: false }
    }

    const trust = await installTrustedCertificate({
      certPath: "/tmp/flow-ca.crt",
      runner,
      uid: 0,
      platform: "linux",
      distribution: { name: "Some Linux", id: "some-linux", family: "other" },
    })

    expect(trust.ok).toBe(false)
    expect(trust.method).toBe("none")
    // The steps do not name a command that the machine does not have.
    expect(trust.manualSteps.join(" ")).not.toContain("update-ca-certificates")
    expect(trust.manualSteps.join(" ")).toContain("sudo cp /tmp/flow-ca.crt")
  })
})
