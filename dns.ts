import { Resolver } from "node:dns/promises"
import { networkInterfaces } from "node:os"

/**
 * The name resolution of the machine.
 *
 * The previews are reached under their own hostname, so the local DNS server
 * has to point those hostnames at the machine. The wizard asks that server
 * directly, and it says what is missing when the answer is wrong.
 */

/** The addresses of the machine that a hostname may point at. */
export function machineIpAddresses(): string[] {
  const addresses: string[] = []
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue
      if (entry.family !== "IPv4") continue
      addresses.push(entry.address)
    }
  }
  return [...new Set(addresses)]
}

/** Ask a DNS server for the addresses of a name. */
export async function resolveWithServer(server: string, name: string): Promise<string[]> {
  const resolver = new Resolver()
  resolver.setServers([server])
  let timer: NodeJS.Timeout | undefined
  try {
    const answers = await Promise.race([
      resolver.resolve4(name),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          resolver.cancel()
          reject(
            new Error(
              `The DNS server ${server} did not answer for ${name} within ${Math.round(DNS_TIMEOUT_MS / 1000)} seconds.`,
            ),
          )
        }, DNS_TIMEOUT_MS)
      }),
    ])
    return [...new Set(answers)]
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** The milliseconds a DNS server may take before the answer is given up on. */
export const DNS_TIMEOUT_MS = 5_000

/** The answer of the DNS server for one name. */
export type DnsAnswer = {
  name: string
  addresses: string[]
  /** The reason the name did not resolve, when it did not. */
  error?: string
}

/** The result of the check of the local DNS. */
export type DnsCheck = {
  /** True when the domain and a host under it point at the machine. */
  ok: boolean
  /** The answer for the domain itself. */
  domain: DnsAnswer
  /** The answer for a host under the domain. */
  host: DnsAnswer
  /** The addresses of the machine. */
  machineIps: string[]
  /** What the human has to do, when the DNS does not point at the machine. */
  instruction?: string
}

/** The name of a host under the domain, used for the check. */
export const DNS_PROBE_HOST = "ca"

/**
 * Ask the local DNS server whether the domain and a host under it point at
 * the machine.
 *
 * The server of the machine is asked directly, so that the answer is the one
 * of the DNS of the machine and not the one of a resolver in between.
 */
export async function checkLocalDns(options: {
  domain: string
  dnsIp: string
  /** The addresses of the machine. They are found when they are not given. */
  machineIps?: string[]
  /** The name of the host under the domain that is asked for. */
  probeHost?: string
  /** The function that asks the server. The tests replace it. */
  resolve?: (server: string, name: string) => Promise<string[]>
}): Promise<DnsCheck> {
  const resolve = options.resolve ?? resolveWithServer
  const machineIps = options.machineIps ?? machineIpAddresses()
  const domain = options.domain.trim().toLowerCase()
  const probe = `${options.probeHost ?? DNS_PROBE_HOST}.${domain}`
  const ask = async (name: string): Promise<DnsAnswer> => {
    try {
      const addresses = await resolve(options.dnsIp, name)
      return { name, addresses }
    } catch (error) {
      return {
        name,
        addresses: [],
        error: error instanceof Error ? error.message : String(error),
      }
    }
  }
  const [domainAnswer, hostAnswer] = await Promise.all([ask(domain), ask(probe)])
  const pointsAtMachine = (answer: DnsAnswer): boolean =>
    answer.addresses.some((address) => machineIps.includes(address))
  const ok = pointsAtMachine(domainAnswer) && pointsAtMachine(hostAnswer)
  return {
    ok,
    domain: domainAnswer,
    host: hostAnswer,
    machineIps,
    ...(ok
      ? {}
      : {
          instruction: dnsInstruction({
            domain,
            dnsIp: options.dnsIp,
            machineIps,
            domainAnswer,
            hostAnswer,
          }),
        }),
  }
}

/**
 * What the human has to do, when the DNS does not point at the machine.
 *
 * The message names the entry that is missing, so that it can be added
 * without reading the documentation.
 */
export function dnsInstruction(options: {
  domain: string
  dnsIp: string
  machineIps: string[]
  domainAnswer: DnsAnswer
  hostAnswer: DnsAnswer
}): string {
  const { domain, dnsIp, machineIps, domainAnswer, hostAnswer } = options
  const target = machineIps.length > 0 ? machineIps.join(" or ") : "the IP of the machine"
  const missing = !domainAnswer.addresses.length
    ? `${domain} does not resolve at all`
    : !domainAnswer.addresses.some((address) => machineIps.includes(address))
      ? `${domain} resolves to ${domainAnswer.addresses.join(", ")} and not to ${target}`
      : `${hostAnswer.name} does not resolve to ${target}`
  return [
    `The DNS server ${dnsIp} does not point the previews at this machine: ${missing}.`,
    `Add a wildcard entry *.${domain} that points to ${target} in the local DNS,`,
    `so that <project>.${domain} and <project>.dev.${domain} reach the proxy of the machine.`,
  ].join(" ")
}
