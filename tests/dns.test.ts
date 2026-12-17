import { describe, expect, it } from "vitest"
import { checkLocalDns, dnsInstruction, machineIpAddresses } from "../dns.ts"

describe("the name resolution of the machine", () => {
  it("asks the server of the machine about the domain and a host under it", async () => {
    const asked: string[] = []
    const check = await checkLocalDns({
      domain: "srv-01.intra",
      dnsIp: "10.10.10.11",
      machineIps: ["10.10.10.20"],
      resolve: async (server, name) => {
        asked.push(`${server} ${name}`)
        return ["10.10.10.20"]
      },
    })
    expect(asked).toEqual(["10.10.10.11 srv-01.intra", "10.10.10.11 ca.srv-01.intra"])
    expect(check.ok).toBe(true)
    expect(check.instruction).toBeUndefined()
  })

  it("says that the wildcard entry is missing when the server points elsewhere", async () => {
    const check = await checkLocalDns({
      domain: "srv-01.intra",
      dnsIp: "10.10.10.11",
      machineIps: ["10.10.10.20"],
      resolve: async (_server, name) => {
        if (name === "srv-01.intra") return ["10.10.10.99"]
        throw new Error("The name does not exist.")
      },
    })
    expect(check.ok).toBe(false)
    expect(check.instruction).toContain("*.srv-01.intra")
    expect(check.instruction).toContain("10.10.10.20")
    expect(check.instruction).toContain("10.10.10.11")
  })

  it("says that the domain does not resolve at all", async () => {
    const check = await checkLocalDns({
      domain: "srv-01.intra",
      dnsIp: "10.10.10.11",
      machineIps: ["10.10.10.20"],
      resolve: async () => {
        throw new Error("The name does not exist.")
      },
    })
    expect(check.ok).toBe(false)
    expect(check.instruction).toContain("does not resolve at all")
  })

  it("names the entry that is missing, without an address of the machine", () => {
    const instruction = dnsInstruction({
      domain: "srv-01.intra",
      dnsIp: "10.10.10.11",
      machineIps: [],
      domainAnswer: { name: "srv-01.intra", addresses: [] },
      hostAnswer: { name: "ca.srv-01.intra", addresses: [] },
    })
    expect(instruction).toContain("*.srv-01.intra")
    expect(instruction).toContain("the IP of the machine")
  })

  it("knows the addresses of the machine", () => {
    const addresses = machineIpAddresses()
    for (const address of addresses) {
      expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/)
    }
  })
})
