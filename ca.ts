import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  UPDATE_CA_TRUST_STORE,
  detectDistribution,
  trustStoreOf,
  updateCaCertificatesTrustStore,
  type Distribution,
  type TrustStore,
} from "./distribution.ts"
import type { CommandRunner } from "./runner.ts"
import { runShell, shellQuote } from "./runner.ts"

/**
 * The certificate authority of the machine.
 *
 * The plugin signs the certificates of the previews itself, so that a browser
 * of the machine trusts `https://<project>.<domain>` without a certificate of
 * the internet. The root certificate is the one the human installs into the
 * trust store of the machine; the leaf certificate is the one the proxy uses.
 *
 * The private keys never leave the state directory of the machine.
 */

export type CertificatePaths = {
  /** The folder of the certificate authority. */
  dir: string
  /** The private key of the root certificate. Mode 0600. */
  caKey: string
  /** The root certificate, the one the human trusts. */
  caCert: string
  /** The private key of the leaf certificate. Mode 0600. */
  leafKey: string
  /** The leaf certificate of the proxy. */
  leafCert: string
  /** The request that the root certificate signed. */
  request: string
  /** The openssl configuration with the names of the certificate. */
  config: string
}

export type CertificateAuthority = {
  paths: CertificatePaths
  /** What was created, in words for the human. */
  created: string[]
  /** True when the leaf certificate was replaced because it was about to expire. */
  renewed: boolean
  /** The names the leaf certificate covers. */
  names: string[]
  /** The day the leaf certificate expires. */
  expiresAt?: string
}

export type TrustResult = {
  ok: boolean
  /** The way the trust store was changed, or the way it could not be changed. */
  method: string
  detail: string
  /** The steps the human has to do by hand, when the plugin could not do them. */
  manualSteps: string[]
}

/** The days a certificate of the machine is valid. */
const ROOT_DAYS = 3650
const LEAF_DAYS = 825

/**
 * The names the leaf certificate of the machine covers.
 *
 * The wildcard of the domain covers the host of the web UI of OpenCode,
 * `opencode.<domain>`, and the name is there as well, so that the
 * certificate says it.
 */
export function certificateNames(domain: string, devDomain: string): string[] {
  return [`*.${domain}`, `*.${devDomain}`, `ca.${domain}`, `opencode.${domain}`]
}

/** The openssl configuration of the leaf certificate. */
function opensslConfig(domain: string, devDomain: string): string {
  const names = certificateNames(domain, devDomain).join(",")
  return [
    "[req]",
    "default_bits = 2048",
    "prompt = no",
    "default_md = sha256",
    "distinguished_name = dn",
    "[dn]",
    `CN = ${domain}`,
    "[ext]",
    "basicConstraints = critical,CA:FALSE",
    "keyUsage = critical,digitalSignature,keyEncipherment",
    "extendedKeyUsage = serverAuth",
    `subjectAltName = ${names.split(",").map((name) => `DNS:${name}`).join(",")}`,
    "",
  ].join("\n")
}

/** The day a certificate expires, or undefined when openssl cannot say. */
export async function certificateExpiry(
  runner: CommandRunner,
  path: string,
): Promise<Date | undefined> {
  const result = await runner(`openssl x509 -enddate -noout -in ${shellQuote(path)}`, { timeoutMs: 30_000 })
  if (!result.ok) return undefined
  const line = result.output.split("\n").find((entry) => entry.includes("notAfter="))
  if (!line) return undefined
  const value = line.slice(line.indexOf("notAfter=") + "notAfter=".length).trim().replace(/\s+/g, " ")
  const parsed = Date.parse(value)
  if (Number.isNaN(parsed)) return undefined
  return new Date(parsed)
}

/**
 * The certificate authority of the machine, created when it is missing.
 *
 * A second run changes nothing: the root certificate stays, and the leaf
 * certificate is only replaced when it is about to expire.
 */
export async function ensureCertificateAuthority(options: {
  /** The folder of the certificate authority, in the state directory. */
  dir: string
  domain: string
  devDomain: string
  runner?: CommandRunner
  /** The days before the expiry in which the leaf certificate is replaced. */
  renewBeforeDays?: number
  now?: Date
}): Promise<CertificateAuthority> {
  const runner = options.runner ?? runShell
  const renewBeforeDays = options.renewBeforeDays ?? 30
  const dir = options.dir
  const paths: CertificatePaths = {
    dir,
    caKey: join(dir, "ca.key"),
    caCert: join(dir, "ca.crt"),
    leafKey: join(dir, "leaf.key"),
    leafCert: join(dir, "leaf.crt"),
    request: join(dir, "leaf.csr"),
    config: join(dir, "leaf.cnf"),
  }
  const created: string[] = []

  mkdirSync(dir, { recursive: true, mode: 0o700 })

  const caExists = existsSync(paths.caKey) && existsSync(paths.caCert)
  if (!caExists) {
    const result = await runner(
      [
        "openssl req -x509 -newkey rsa:2048 -nodes -sha256",
        `-days ${ROOT_DAYS}`,
        `-keyout ${shellQuote(paths.caKey)}`,
        `-out ${shellQuote(paths.caCert)}`,
        `-subj "/CN=Flow local CA"`,
        `-addext "basicConstraints=critical,CA:TRUE"`,
        `-addext "keyUsage=critical,keyCertSign,cRLSign"`,
      ].join(" "),
      { cwd: dir, timeoutMs: 120_000 },
    )
    if (!result.ok) {
      throw new Error(`The certificate authority of the machine could not be created: ${result.output}`)
    }
    chmodSync(paths.caKey, 0o600)
    created.push("the certificate authority of the machine")
  }

  const names = certificateNames(options.domain, options.devDomain)
  let renewed = false
  const leafExists = existsSync(paths.leafKey) && existsSync(paths.leafCert)
  if (leafExists) {
    const check = await runner(
      `openssl x509 -checkend ${renewBeforeDays * 24 * 60 * 60} -noout -in ${shellQuote(paths.leafCert)}`,
      { cwd: dir, timeoutMs: 30_000 },
    )
    if (check.ok) {
      const expiry = await certificateExpiry(runner, paths.leafCert)
      return {
        paths,
        created,
        renewed: false,
        names,
        ...(expiry ? { expiresAt: expiry.toISOString() } : {}),
      }
    }
    renewed = true
  }

  const config = opensslConfig(options.domain, options.devDomain)
  writeFileSync(paths.config, config, { mode: 0o600 })

  const request = await runner(
    [
      "openssl req -new -nodes -sha256",
      `-keyout ${shellQuote(paths.leafKey)}`,
      `-out ${shellQuote(paths.request)}`,
      `-config ${shellQuote(paths.config)}`,
    ].join(" "),
    { cwd: dir, timeoutMs: 120_000 },
  )
  if (!request.ok) {
    throw new Error(`The certificate of the machine could not be requested: ${request.output}`)
  }
  chmodSync(paths.leafKey, 0o600)

  const sign = await runner(
    [
      "openssl x509 -req",
      `-in ${shellQuote(paths.request)}`,
      `-CA ${shellQuote(paths.caCert)}`,
      `-CAkey ${shellQuote(paths.caKey)}`,
      "-CAcreateserial",
      `-out ${shellQuote(paths.leafCert)}`,
      `-days ${LEAF_DAYS}`,
      "-sha256",
      `-extfile ${shellQuote(paths.config)}`,
      "-extensions ext",
    ].join(" "),
    { cwd: dir, timeoutMs: 120_000 },
  )
  if (!sign.ok) {
    throw new Error(`The certificate of the machine could not be signed: ${sign.output}`)
  }
  chmodSync(paths.leafCert, 0o644)

  if (created.length === 0) created.push("the certificate of the machine")
  const expiry = await certificateExpiry(runner, paths.leafCert)
  return {
    paths,
    created,
    renewed,
    names,
    ...(expiry ? { expiresAt: expiry.toISOString() } : {}),
  }
}

/**
 * Copy a file into a folder of the system, with a backup of the file that is
 * already there. The backup is what makes the change reversible.
 */
function copyWithBackup(source: string, target: string): string | undefined {
  let backup: string | undefined
  if (existsSync(target)) {
    backup = `${target}.backup`
    copyFileSync(target, backup)
  }
  copyFileSync(source, target)
  return backup
}

/** The steps the human has to do by hand to trust the certificate. */
export function manualTrustSteps(
  certPath: string,
  platform: NodeJS.Platform,
  distribution?: Distribution,
): string[] {
  if (platform === "darwin") {
    return [
      `sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${certPath}`,
    ]
  }
  return trustStoreOf(distribution).manualSteps(certPath)
}

/**
 * The trust store that the machine really has.
 *
 * The commands of the machine say which one it is: `update-ca-trust` reads
 * its anchors from another folder than `update-ca-certificates`, and a
 * machine with neither of them has only the steps of the human.
 */
async function trustStoreOfMachine(
  runner: CommandRunner,
  distribution: Distribution | undefined,
): Promise<TrustStore> {
  const trust = await runner("command -v update-ca-trust", { timeoutMs: 30_000 })
  if (trust.ok) return UPDATE_CA_TRUST_STORE
  const certificates = await runner("command -v update-ca-certificates", { timeoutMs: 30_000 })
  if (certificates.ok) return updateCaCertificatesTrustStore(distribution)
  // The machine has neither command: the steps of the human do not name a
  // command that is not there.
  const store = trustStoreOf(distribution)
  if (!store.refresh) return { anchors: store.anchors, manualSteps: store.manualSteps }
  return {
    anchors: store.anchors,
    manualSteps: (certPath) => [
      `sudo cp ${certPath} ${join(store.anchors, "flow-local-ca.crt")}`,
      "Then refresh the trust store of your distribution with the command of your distribution.",
    ],
  }
}

/**
 * Put the certificate of the machine into the trust store of the machine.
 *
 * The plugin asks for the consent of the human before it changes a file of
 * the system, and it writes a backup of the file it replaces.
 */
export async function installTrustedCertificate(options: {
  /** The root certificate of the machine. */
  certPath: string
  runner?: CommandRunner
  platform?: NodeJS.Platform
  /** The user id of the process. Only the root may change the trust store. */
  uid?: number
  /** The folder of the trust store of the machine. */
  targetDir?: string
  /** The distribution of the machine. The tests give one of their own. */
  distribution?: Distribution
}): Promise<TrustResult> {
  const runner = options.runner ?? runShell
  const platform = options.platform ?? process.platform
  const uid = options.uid ?? process.getuid?.() ?? 0
  const distribution = options.distribution ?? detectDistribution()
  const manualSteps = manualTrustSteps(options.certPath, platform, distribution)

  if (uid !== 0) {
    return {
      ok: false,
      method: "none",
      detail: "The trust store of the machine can only be changed by the root user.",
      manualSteps,
    }
  }

  if (platform === "darwin") {
    const result = await runner(
      `security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ${shellQuote(options.certPath)}`,
      { timeoutMs: 60_000 },
    )
    if (!result.ok) {
      return {
        ok: false,
        method: "security",
        detail: `The trust store of macOS refused the certificate: ${result.output}`,
        manualSteps,
      }
    }
    return {
      ok: true,
      method: "security",
      detail: "The certificate of the machine is trusted by the keychain of the system.",
      manualSteps: [],
    }
  }

  // The trust store of the machine is the one of its distribution. The
  // commands of the machine say which one it is.
  const store = await trustStoreOfMachine(runner, distribution)
  if (!store.refresh) {
    return {
      ok: false,
      method: "none",
      detail:
        "This machine has no command that refreshes the trust store (neither update-ca-certificates nor update-ca-trust).",
      manualSteps: store.manualSteps(options.certPath),
    }
  }

  const targetDir = options.targetDir ?? store.anchors
  if (!existsSync(targetDir)) {
    return {
      ok: false,
      method: "none",
      detail: `The folder ${targetDir} does not exist on this machine.`,
      manualSteps,
    }
  }
  const target = join(targetDir, "flow-local-ca.crt")
  try {
    copyWithBackup(options.certPath, target)
  } catch (error) {
    return {
      ok: false,
      method: store.refresh,
      detail: `The certificate could not be copied into ${targetDir}: ${error instanceof Error ? error.message : String(error)}`,
      manualSteps,
    }
  }
  const update = await runner(store.refresh, { timeoutMs: 120_000 })
  if (!update.ok) {
    return {
      ok: false,
      method: store.refresh,
      detail: `The trust store of the machine could not be updated: ${update.output}`,
      manualSteps,
    }
  }
  return {
    ok: true,
    method: store.refresh,
    detail: `The certificate of the machine is trusted by the machine. It was written to ${target}.`,
    manualSteps: [],
  }
}
