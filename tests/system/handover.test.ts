// The system tests of the plugin.
//
// They run against the preview of the worktree: the preview performs the
// handover of the ports of the proxy, the way the machine does it when the
// plugin is loaded again, and the tests read what happened.

import { describe, expect, it } from "vitest"
import { askPreview } from "../support/preview.ts"

/** What the preview reports about the handover of the ports. */
type Handover = {
  /** The port that the first instance of the plugin held. */
  firstPort: number
  /** The milliseconds the close of the proxy took. */
  closeMs: number
  /** True when the port was free right after the close. */
  portFreeAfterClose: boolean
  /** The port that the next instance of the plugin holds. */
  secondPort: number
  /** True when the next instance took the port of the machine. */
  tookTheSamePort: boolean
  /** True when the next instance had to take the fallback port. */
  fallback: boolean
  notes: string[]
  errors: string[]
}

/** The handover of the ports, performed by the preview of the worktree. */
async function handover(): Promise<Handover> {
  const answer = await askPreview("/handover", { method: "POST" })
  if (answer.status !== 200) {
    throw new Error(
      `The preview of the worktree answered with the status ${answer.status} on the handover of the ports.`,
    )
  }
  return JSON.parse(answer.body) as Handover
}

describe("the handover of the ports of the proxy", () => {
  it("ends the open connections, so that the port is free right after the close", async () => {
    const report = await handover()
    expect(report.firstPort).toBeGreaterThan(0)
    // The close does not wait for the connections of the browsers.
    expect(report.closeMs).toBeLessThan(1_000)
    // The port of the machine is free right after the close.
    expect(report.portFreeAfterClose).toBe(true)
  })

  it("gives the port of the machine to the next instance of the plugin", async () => {
    const report = await handover()
    // The next instance takes the port of the machine, and not the fallback
    // port: a reload of the plugin is not a failure of the machine.
    expect(report.tookTheSamePort).toBe(true)
    expect(report.secondPort).toBe(report.firstPort)
    expect(report.fallback).toBe(false)
  })
})

/** What the preview reports about the proxy of the machine. */
type MachineProxy = {
  /** The port of the machine. */
  machinePort: number
  /** The fallback port of the machine. */
  fallbackPort: number
  /** The port that the next instance of the plugin holds. */
  proxyPort: number
  /** True when the next instance holds the port of the machine. */
  samePort: boolean
  /** True when the next instance found the proxy that was already there. */
  alreadyRunning: boolean
  /** True when the next instance had to take the fallback port. */
  fallback: boolean
  /** True when no instance sits on the fallback port. */
  fallbackPortFree: boolean
  /** True when the proxy of the machine runs in another process. */
  external: boolean
}

/** The proxy of the machine, as the preview of the worktree sees it. */
async function machineProxy(): Promise<MachineProxy> {
  const answer = await askPreview("/proxy", { method: "POST" })
  if (answer.status !== 200) {
    throw new Error(
      `The preview of the worktree answered with the status ${answer.status} on the proxy of the machine.`,
    )
  }
  return JSON.parse(answer.body) as MachineProxy
}

describe("the proxy of the machine", () => {
  it("starts only once, and it finds the proxy that is already there", async () => {
    const report = await machineProxy()
    // The next instance of the plugin finds the proxy that answers on the
    // port of the machine: it starts nothing.
    expect(report.alreadyRunning).toBe(true)
    expect(report.samePort).toBe(true)
    expect(report.proxyPort).toBe(report.machinePort)
    // And no instance sits on the fallback port.
    expect(report.fallback).toBe(false)
    expect(report.fallbackPortFree).toBe(true)
  })
})
