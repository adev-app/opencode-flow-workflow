import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  mergeSetupAnswers,
  missingSetupQuestions,
  proposeProjectsRoot,
  validateAddress,
  validateAnswers,
  validateDomain,
  validateDnsIp,
  validateHost,
  validatePassword,
  validatePort,
  validateProjectsRoot,
  validateUserName,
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

  it("takes a host of the machine", () => {
    const result = validateHost("opencode.local.test")
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBe("opencode.local.test")
    expect(validateHost("opencode").ok).toBe(false)
    expect(validateHost("opencode_local.test").ok).toBe(false)
  })

  it("takes a user name that Basic Auth can carry", () => {
    const result = validateUserName("flow")
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value).toBe("flow")
    expect(validateUserName("").ok).toBe(false)
    // The user name and the password of Basic Auth are separated by a colon.
    const colon = validateUserName("flow:secret")
    expect(colon.ok).toBe(false)
    if (!colon.ok) expect(colon.reason).toContain("colon")
  })

  it("takes an address of the web server of the machine", () => {
    expect(validateAddress("10.10.10.27").ok).toBe(true)
    expect(validateAddress("::1").ok).toBe(true)
    expect(validateAddress("opencode.internal").ok).toBe(true)
    expect(validateAddress("").ok).toBe(false)
    expect(validateAddress("10.10.10.27:9999").ok).toBe(false)
  })

  it("takes the answers of the web UI of OpenCode", () => {
    const { values, questions } = validateAnswers({
      webUiHost: "opencode.local.test",
      webUiUser: "flow",
      webUiPassword: "secret-password",
      webUiAddress: "10.10.10.27",
      webUiPort: 9999,
    })
    expect(questions.length).toBe(0)
    expect(values.webUiHost).toBe("opencode.local.test")
    expect(values.webUiUser).toBe("flow")
    expect(values.webUiPassword).toBe("secret-password")
    expect(values.webUiAddress).toBe("10.10.10.27")
    expect(values.webUiPort).toBe(9999)
  })

  it("says that the password of the web UI is too short", () => {
    const { values, questions } = validateAnswers({ webUiPassword: "short" })
    expect(values.webUiPassword).toBeUndefined()
    expect(questions.length).toBe(1)
    expect(questions[0]?.key).toBe("webUiPassword")
    expect(questions[0]?.reason).toContain("8 characters")
  })

  it("takes the categories of the tests that the machine requires", () => {
    const { values, questions } = validateAnswers({
      requiredTestCategories: ["unit", "e2e", "e2e", "not a name"],
    })
    expect(questions.length).toBe(0)
    // A name that is not a name and a name that comes twice are dropped, like
    // the tool `flow_setup` drops them.
    expect(values.requiredTestCategories).toEqual(["unit", "e2e"])
  })

  it("says that a list of names that are not names is not accepted", () => {
    const { values, questions } = validateAnswers({ requiredTestCategories: ["not a name"] })
    expect(questions.length).toBe(1)
    expect(questions[0]?.key).toBe("requiredTestCategories")
    expect(values.requiredTestCategories).toBeUndefined()
  })

  it("takes an empty list of categories: the rule of the categories is off", () => {
    const { values, questions } = validateAnswers({ requiredTestCategories: [] })
    expect(questions.length).toBe(0)
    expect(values.requiredTestCategories).toEqual([])
  })

  it("says that a value that is not a list of categories is not accepted", () => {
    const { values, questions } = validateAnswers({ requiredTestCategories: "unit" })
    expect(questions.length).toBe(1)
    expect(questions[0]?.key).toBe("requiredTestCategories")
    expect(values.requiredTestCategories).toBeUndefined()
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

  it("takes a key away when the human asks for it", () => {
    const merge = mergeSetupAnswers(
      { setup: { domain: "local.test", webUiHost: "opencode.local.test", webUiPassword: "secret" } },
      { domain: "local.test" },
      { remove: ["webUiHost", "webUiPassword"] },
    )
    expect(merge.removed).toEqual(["webUiHost", "webUiPassword"])
    expect(merge.setup.webUiHost).toBeUndefined()
    expect(merge.setup.webUiPassword).toBeUndefined()
    expect(merge.setup.domain).toBe("local.test")
  })

  it("keeps a key that the human did not ask to take away", () => {
    const merge = mergeSetupAnswers(
      { setup: { domain: "local.test", webUiHost: "opencode.local.test" } },
      { domain: "local.test" },
      { remove: ["webUiPassword"] },
    )
    expect(merge.removed).toEqual([])
    expect(merge.setup.webUiHost).toBe("opencode.local.test")
  })

  it("keeps the file of the machine with the mode 0600 when it holds a password", () => {
    const directory = temporaryDirectory()
    const path = join(directory, "flow.json")
    writeFileSync(path, JSON.stringify({ setup: { domain: "local.test" } }, null, 2))
    chmodSync(path, 0o644)

    const written = writeMachineConfig(path, {
      setup: { domain: "local.test", webUiPassword: "secret-password" },
    })
    expect(written.mode).toBe(0o600)
    expect(statSync(path).mode & 0o777).toBe(0o600)

    const without = writeMachineConfig(path, { setup: { domain: "local.test" } })
    expect(without.mode).toBe(0o600)
  })
})
