import { formatSetupReport } from "./setup.ts"
import { runWizard } from "./wizard.ts"

/**
 * The guided setup of the machine, from the command line.
 *
 * `bash install.sh --wizard` starts this file with a runtime that
 * understands TypeScript.
 *
 *   node wizard-cli.ts --config <file> --state <folder>
 *
 * The two options are for a machine that is not the one of the human: the
 * settings go into another file and the certificate into another folder.
 */

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  if (index === -1) return undefined
  return process.argv[index + 1]
}

const configPath = option("--config")
const stateDir = option("--state")

const report = await runWizard({
  ...(configPath ? { configPath } : {}),
  ...(stateDir ? { stateDir } : {}),
})
console.log("")
console.log(formatSetupReport(report))
process.exitCode = report.failed.length > 0 ? 1 : 0
