import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  mergeSetupAnswers,
  missingSetupQuestions,
  proposeProjectsRoot,
  validateAnswers,
  validateDomain,
  validateDnsIp,
  validatePassword,
  validatePort,
  validateProjectsRoot,
  writeMachineConfig,
} from "../setup.ts"

function temporaryDirectory(): string {
  return mkdtempSync(join(tmpdir(), "flow-setup-"))
}

describe("the validation of the wizard", () => {
  it("takes a domain of the machine", () => {
    const result = validateDomain("local.test")
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBe("local.test")
  })

  it("writes a domain in small letters", () => {
    const result = validateDomain("  Local.Test ")
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBe("local.test")
  })

  it("does not take a domain without a second part", () => {
    const result = validateDomain("localhost")
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("two parts")
  })

  it("does not take a domain with a strange part", () => {
    for (const domain of ["local_test", "-local.test", "local-.test", "local..test", "local test"]) {
      const result = validateDomain(domain)
      expect(result.ok, domain).toBe(false)
      if (!result.ok) expect(result.reason.length).toBeGreaterThan(0)
    }
  })

  it("takes an IPv4 and an IPv6 address", () => {
    for (const address of ["127.0.0.1", "192.168.1.10", "::1", "fd00::1", "2001:db8::8a2e:370:7334"]) {
      const result = validateDnsIp(address)
      expect(result.ok, address).toBe(true)
    }
  })

  it("does not take something that is not an address", () => {
    for (const address of ["999.1.1.1", "1.2.3", "local.test", "1::2::3", "gggg::1"]) {
      const result = validateDnsIp(address)
      expect(result.ok, address).toBe(false)
      if (!result.ok) expect(result.reason).toContain("IP address")
    }
  })

  it("says that the address of the DNS server is empty", () => {
    const result = validateDnsIp("")
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("empty")
  })

  it("takes an absolute folder that can be written to", () => {
    const directory = temporaryDirectory()
    const result = validateProjectsRoot(directory)
    expect(result.ok).toBe(true)
  })

  it("does not take a relative folder", () => {
    const result = validateProjectsRoot("projects")
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("absolute")
  })

  it("does not take a folder that cannot be written to", () => {
    const result = validateProjectsRoot("/proc/flow-does-not-exist")
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain("cannot be written to")
  })

  it("takes a port between 1 and 65535", () => {
    expect(validatePort("443").ok).toBe(true)
    expect(validatePort(8080).ok).toBe(true)
    expect(validatePort("0").ok).toBe(false)
    expect(validatePort("70000").ok).toBe(false)
    expect(validatePort("https").ok).toBe(false)
  })

  it("takes a password of at least eight characters and an empty one", () => {
    expect(validatePassword("").ok).toBe(true)
    const short = validatePassword("1234567")
    expect(short.ok).toBe(false)
    if (!short.ok) expect(short.reason).toContain("8 characters")
    expect(validatePassword("12345678").ok).toBe(true)
  })

  it("answers with the questions that still need an answer", () => {
    const questions = validateAnswers({ domain: "not a domain", dnsIp: "127.0.0.1" })
    expect(questions.values.dnsIp).toBe("127.0.0.1")
    expect(questions.questions.length).toBe(1)
    expect(questions.questions[0]?.key).toBe("domain")
    expect(questions.questions[0]?.reason?.length).toBeGreaterThan(0)
  })

  it("names the settings that are missing", () => {
    const questions = missingSetupQuestions({ domain: "local.test" })
    expect(questions.map((question) => question.key)).toEqual(["dnsIp", "projectsRoot"])
    expect(missingSetupQuestions({ domain: "local.test", dnsIp: "127.0.0.1", projectsRoot: "/tmp" }).length).toBe(0)
  })

  it("proposes the folder of the projects of the machine", () => {
    // The folder that is already there wins over every proposal.
    expect(proposeProjectsRoot({ current: "/data/projects" })).toBe("/data/projects")
    // The shared folder of the machine, when it can be created.
    expect(proposeProjectsRoot({ home: "/home/you", canCreate: () => true })).toBe("/srv/projects")
    // The folder of the human, when the shared one cannot be created.
    expect(proposeProjectsRoot({ home: "/home/you", canCreate: () => false })).toBe("/home/you/projects")
  })
})

describe("the merge of the settings of the machine", () => {
  it("never overwrites a key that the human has set", () => {
    const merge = mergeSetupAnswers({ setup: { domain: "mine.test" } }, { domain: "other.test", dnsIp: "127.0.0.1" })
    expect(merge.setup.domain).toBe("mine.test")
    expect(merge.setup.dnsIp).toBe("127.0.0.1")
    expect(merge.changed).toEqual(["dnsIp"])
    expect(merge.kept).toEqual(["domain"])
  })

  it("changes a key that the human asked to change", () => {
    const merge = mergeSetupAnswers(
      { setup: { domain: "mine.test" } },
      { domain: "other.test" },
      { overwrite: ["domain"] },
    )
    expect(merge.setup.domain).toBe("other.test")
    expect(merge.changed).toEqual(["domain"])
    expect(merge.kept).toEqual([])
  })

  it("changes nothing when the answer that is asked to change is the same", () => {
    const merge = mergeSetupAnswers(
      { setup: { domain: "mine.test" } },
      { domain: "mine.test" },
      { overwrite: ["domain"] },
    )
    expect(merge.changed).toEqual([])
    expect(merge.kept).toEqual(["domain"])
  })

  it("keeps the keys that the plugin does not know", () => {
    const merge = mergeSetupAnswers(
      { setup: { domain: "local.test", somethingNew: 42 }, test: { command: "npm test" } },
      { dnsIp: "127.0.0.1" },
    )
    expect((merge.file.setup as Record<string, unknown>).somethingNew).toBe(42)
    expect((merge.file.test as { command?: string }).command).toBe("npm test")
  })

  it("changes nothing when the answers are the same", () => {
    const answers = { domain: "local.test", dnsIp: "127.0.0.1", projectsRoot: "/tmp/projects" }
    const first = mergeSetupAnswers({ setup: {} }, answers)
    expect(first.changed.length).toBe(3)
    const second = mergeSetupAnswers({ setup: first.setup }, answers)
    expect(second.changed).toEqual([])
    expect(second.kept.length).toBe(3)
  })

  it("writes a file that is valid JSON and keeps the old one as a backup", () => {
    const directory = temporaryDirectory()
    const path = join(directory, "flow.json")
    writeFileSync(path, JSON.stringify({ setup: { domain: "local.test" }, custom: true }, null, 2))
    const merge = mergeSetupAnswers(JSON.parse(readFileSync(path, "utf8")), { dnsIp: "127.0.0.1" })
    const written = writeMachineConfig(path, merge.file)
    expect(written.backup).toBe(`${path}.backup`)
    expect(existsSync(written.backup!)).toBe(true)
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { setup: Record<string, unknown>; custom: boolean }
    expect(parsed.setup.dnsIp).toBe("127.0.0.1")
    expect(parsed.setup.domain).toBe("local.test")
    expect(parsed.custom).toBe(true)
  })

  it("keeps the file of the machine untouched when nothing changes", () => {
    const directory = temporaryDirectory()
    const path = join(directory, "flow.json")
    const content = JSON.stringify({ setup: { domain: "local.test" } }, null, 2) + "\n"
    writeFileSync(path, content)
    const merge = mergeSetupAnswers(JSON.parse(content), { domain: "local.test" })
    expect(merge.changed).toEqual([])
    expect(readFileSync(path, "utf8")).toBe(content)
  })
})
