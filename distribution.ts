import { readFileSync } from "node:fs"

/**
 * The distribution of the machine.
 *
 * The wizard needs it for two things: the command that installs a tool of the
 * distribution and the place where the certificate of the machine goes. The
 * file of the system is the only source, and every distribution of a family
 * writes the same names in it.
 */

/** The family of a distribution: the parts that behave the same. */
export type DistributionFamily = "debian" | "rhel" | "alpine" | "suse" | "arch" | "other"

/** The distribution of the machine. */
export type Distribution = {
  /** The name of the distribution, for example "Debian GNU/Linux". */
  name: string
  /** The identifier of the distribution, for example "debian". */
  id: string
  /** The family of the distribution. */
  family: DistributionFamily
}

/**
 * The distribution of the machine, from the file of the system.
 *
 * The file is not there on every machine, and a machine without it is a
 * machine whose distribution the wizard does not know.
 */
export function detectDistribution(path = "/etc/os-release"): Distribution | undefined {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch {
    // The file of the system is not there: the distribution is unknown.
    return undefined
  }
  const values = new Map<string, string>()
  for (const line of text.split("\n")) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const separator = trimmed.indexOf("=")
    if (separator === -1) continue
    const key = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim().replace(/^"(.*)"$/, "$1")
    values.set(key, value)
  }
  const id = values.get("ID")?.trim().toLowerCase()
  if (!id) return undefined
  return {
    name: values.get("PRETTY_NAME")?.trim() || id,
    id,
    family: familyOf(id, (values.get("ID_LIKE") ?? "").toLowerCase().split(/\s+/)),
  }
}

/** The family of a distribution, from its name and from the names it follows. */
function familyOf(id: string, like: string[]): DistributionFamily {
  if (id === "debian" || id === "ubuntu" || id === "raspbian" || like.includes("debian")) {
    return "debian"
  }
  if (
    id === "fedora" ||
    id === "rhel" ||
    id === "centos" ||
    id === "rocky" ||
    id === "almalinux" ||
    id === "ol" ||
    like.includes("rhel") ||
    like.includes("fedora")
  ) {
    return "rhel"
  }
  if (id === "alpine" || like.includes("alpine")) return "alpine"
  if (id === "sles" || id === "opensuse" || id.startsWith("opensuse") || like.includes("suse")) {
    return "suse"
  }
  if (id === "arch" || id === "archarm" || like.includes("arch")) return "arch"
  return "other"
}

/**
 * The trust store of the machine, for a distribution.
 *
 * The anchors are the folder where the certificate of the machine goes, and
 * the refresh is the command that reads them again. A distribution without
 * such a command has only the steps of the human.
 */
export type TrustStore = {
  /** The folder where the certificate of the machine goes. */
  anchors: string
  /** The command that refreshes the trust store, when the machine has one. */
  refresh?: string
  /** The steps the human does by hand, when the wizard may not do them. */
  manualSteps: (certPath: string) => string[]
}

/**
 * The trust store of the distributions that have `update-ca-trust`.
 *
 * The anchors of that command are the same on every distribution that has
 * it: the folder of the source of the trust of the system.
 */
export const UPDATE_CA_TRUST_STORE: TrustStore = {
  anchors: "/etc/pki/ca-trust/source/anchors",
  refresh: "update-ca-trust extract",
  manualSteps: (certPath) => [
    `sudo cp ${certPath} /etc/pki/ca-trust/source/anchors/flow-local-ca.crt`,
    "sudo update-ca-trust extract",
  ],
}

/**
 * The trust store of the distributions that have `update-ca-certificates`.
 *
 * Debian and Ubuntu read their anchors from `/usr/local`, and the other
 * families from `/usr/share`.
 */
export function updateCaCertificatesTrustStore(distribution: Distribution | undefined): TrustStore {
  if (distribution?.family === "alpine" || distribution?.family === "suse") {
    return {
      anchors: "/usr/share/ca-certificates",
      refresh: "update-ca-certificates",
      manualSteps: (certPath) => [
        `sudo cp ${certPath} /usr/share/ca-certificates/flow-local-ca.crt`,
        "sudo update-ca-certificates",
      ],
    }
  }
  return {
    anchors: "/usr/local/share/ca-certificates",
    refresh: "update-ca-certificates",
    manualSteps: (certPath) => [
      `sudo cp ${certPath} /usr/local/share/ca-certificates/flow-local-ca.crt`,
      "sudo update-ca-certificates",
    ],
  }
}

/**
 * The trust store of a distribution that the wizard does not know.
 *
 * The wizard does not know the command that refreshes it, so the steps of the
 * human say what to do and let the distribution answer.
 */
export const UNKNOWN_TRUST_STORE: TrustStore = {
  anchors: "/usr/local/share/ca-certificates",
  manualSteps: (certPath) => [
    `sudo cp ${certPath} /usr/local/share/ca-certificates/flow-local-ca.crt`,
    "Then refresh the trust store of your distribution with the command of your distribution.",
  ],
}

/**
 * The trust store of a distribution.
 *
 * It is the store of the family, and not the one of the machine: the wizard
 * asks the machine which command it has before it writes anything.
 */
export function trustStoreOf(distribution: Distribution | undefined): TrustStore {
  switch (distribution?.family) {
    case "rhel":
      return UPDATE_CA_TRUST_STORE
    case "alpine":
    case "suse":
      return updateCaCertificatesTrustStore(distribution)
    case "arch":
      // Arch has neither update-ca-certificates nor update-ca-trust: the
      // human reads the anchors with the command of the p11-kit.
      return {
        anchors: "/etc/ca-certificates/trust-source/anchors",
        manualSteps: (certPath) => [
          `sudo cp ${certPath} /etc/ca-certificates/trust-source/anchors/flow-local-ca.crt`,
          "sudo trust extract-compat",
        ],
      }
    case "debian":
      return updateCaCertificatesTrustStore(distribution)
    case "other":
    case undefined:
      return UNKNOWN_TRUST_STORE
  }
}

/**
 * The command that installs a tool with the package manager of the
 * distribution.
 *
 * The command is there for the human: it needs the root user, and the
 * wizard never runs it.
 */
export function packageInstallCommand(distribution: Distribution | undefined, tool: string): string {
  switch (distribution?.family) {
    case "rhel":
      return `sudo dnf install ${tool}`
    case "alpine":
      return `sudo apk add ${tool}`
    case "suse":
      return `sudo zypper install ${tool}`
    case "arch":
      return `sudo pacman -S ${tool}`
    case "debian":
      return `sudo apt install ${tool}`
    case "other":
    case undefined:
      return `sudo apt install ${tool}`
  }
}

/**
 * The command that installs a tool with the package manager of the
 * distribution, without sudo and without a question.
 *
 * The wizard runs it with the rights it has, after the human has said yes.
 * The flags of the family make the installation wait for no answer: the
 * wizard must not stop in the middle of it.
 *
 * A distribution whose package manager the wizard does not know has no
 * command: the wizard says so and gives the command of the human.
 */
export function packageManagerInstallCommand(
  distribution: Distribution | undefined,
  tool: string,
): string | undefined {
  // The name of the tool goes into a command line: only a name of a package
  // is allowed there.
  if (!/^[a-z0-9][a-z0-9+.-]*$/.test(tool)) return undefined
  switch (distribution?.family) {
    case "debian":
      // A fresh Debian has no list of the packages yet: the update comes
      // first, or the installation finds nothing.
      return `apt-get update && apt-get install -y ${tool}`
    case "rhel":
      return `dnf install -y ${tool}`
    case "alpine":
      return `apk add --no-cache ${tool}`
    case "suse":
      return `zypper --non-interactive install ${tool}`
    case "arch":
      return `pacman -S --noconfirm ${tool}`
    case "other":
    case undefined:
      return undefined
  }
}
