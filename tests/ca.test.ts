import { mkdtempSync, readFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { certificateExpiry, ensureCertificateAuthority, installTrustedCertificate } from "../ca.ts"
import { runShell } from "../runner.ts"

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "flow-ca-"))
}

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
    })
    expect(trust.ok).toBe(false)
    expect(trust.manualSteps.length).toBeGreaterThan(0)
    expect(trust.manualSteps.join(" ")).toContain("update-ca-certificates")
  })
})
