import { closeMachineProxy, ensureMachineProxy } from "./proxy.ts"

/**
 * The proxy of the machine, in a process of its own.
 *
 * The wizard starts this program when the setup of the machine is complete.
 * The proxy then runs without the server of OpenCode and without a reload of
 * the plugin, and the plugin of the server adopts it instead of starting a
 * second proxy on the same ports.
 *
 *   node proxy-daemon.ts --state <folder> --config <file>
 */

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

const stateDir = option("--state")
const configPath = option("--config")

const proxy = await ensureMachineProxy({
  ...(stateDir ? { stateDir } : {}),
  ...(configPath ? { configPath } : {}),
})

if (!proxy.handle) {
  // The proxy runs already, in this process or in another one. There is
  // nothing to keep alive.
  process.exit(0)
}

const stop = async (): Promise<void> => {
  await closeMachineProxy(proxy)
  process.exit(0)
}

process.on("SIGTERM", () => {
  void stop()
})
process.on("SIGINT", () => {
  void stop()
})
