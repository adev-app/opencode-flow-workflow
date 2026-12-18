#!/usr/bin/env node
// Design gate.
//
// Enforces the parts of the design line that can be checked mechanically, so
// that the reviewer only has to judge the parts that need judgement.
//
//   node scripts/check-design.mjs                 # check the whole project
//   node scripts/check-design.mjs --base <sha>    # check only what changed
//
// The flow plugin sets FLOW_BASE_SHA, so the gate only reports new findings
// when it runs inside a flow.

import { execSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { basename, dirname, extname, join, relative } from "node:path"

const ROOT = process.cwd()
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".next",
  ".turbo",
  ".worktrees",
  "dist",
  "build",
  "out",
  "coverage",
  "generated",
  "__snapshots__",
])
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs"])
const MAX_FILE_BYTES = 400_000

/** Tailwind palette families that must not appear in a class name. */
const PALETTE =
  "(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)"
const PALETTE_UTILITY = new RegExp(
  `\\b(?:bg|text|border|ring|outline|decoration|shadow|accent|caret|fill|stroke|from|via|to)-${PALETTE}-\\d{2,3}\\b`,
  "g",
)
const RAW_COLOR = /\b(?:bg|text|border|ring|outline|decoration|shadow|from|via|to)-\[(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla|oklch|oklab|color)\()/g
const ARBITRARY_RADIUS = /\brounded-\[[^\]]+\]/g

const findings = []

function report(file, line, rule, message) {
  findings.push({ file: relative(ROOT, file), line, rule, message })
}

function readComponentsJson() {
  const path = join(ROOT, "components.json")
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch {
    return undefined
  }
}

function walk(dir, out = []) {
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".storybook") continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(full, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      out.push(full)
    }
  }
  return out
}

function changedFiles(base) {
  try {
    const output = execSync(`git diff --name-only ${base}..HEAD`, { cwd: ROOT, encoding: "utf8" })
    return output
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => join(ROOT, line))
      .filter((file) => existsSync(file))
  } catch {
    return undefined
  }
}

function checkClassNames(file, content) {
  const lines = content.split("\n")
  lines.forEach((line, index) => {
    if (!/className|class=|cn\(/.test(line)) return
    const palette = line.match(PALETTE_UTILITY)
    if (palette) {
      report(file, index + 1, "palette-utility", `uses the Tailwind palette (${palette[0]}). Use a semantic token instead.`)
    }
    const raw = line.match(RAW_COLOR)
    if (raw) {
      report(file, index + 1, "raw-color", `uses a raw colour (${raw[0]}). Use a semantic token instead.`)
    }
    const radius = line.match(ARBITRARY_RADIUS)
    if (radius) {
      report(file, index + 1, "arbitrary-radius", `uses an arbitrary radius (${radius[0]}). Use the radius scale.`)
    }
  })
}

function checkComponentSlots(file, content, uiFolders) {
  if (!uiFolders.some((folder) => file.startsWith(folder.dir))) return
  if (!/data-slot=/.test(content)) {
    report(file, 1, "data-slot", "a component in the ui folder has no data-slot on its root element")
  }
  if (/cva\(/.test(content) && !/export\s+(?:const|\{)[^}]*Variants/.test(content)) {
    report(file, 1, "exported-variants", "the component defines variants but does not export them")
  }
}

function checkImports(file, content, uiFolders) {
  const importPattern = /from\s+["']([^"']+)["']/g
  let match
  while ((match = importPattern.exec(content)) !== null) {
    const specifier = match[1]
    for (const folder of uiFolders) {
      if (!specifier.startsWith(folder.alias)) continue
      const relative = specifier.slice(folder.alias.length).replace(/^\//, "")
      const candidates = [
        join(folder.dir, `${relative}.tsx`),
        join(folder.dir, `${relative}.ts`),
        join(folder.dir, relative, "index.tsx"),
        join(folder.dir, relative, "index.ts"),
      ]
      if (!candidates.some((candidate) => existsSync(candidate))) {
        const line = content.slice(0, match.index).split("\n").length
        report(file, line, "missing-component", `imports "${specifier}", but there is no such component`)
      }
    }
  }
}

function checkDuplicates(files, uiFolders) {
  const seen = new Map()
  for (const file of files) {
    const name = basename(file).replace(/\.(tsx|ts|jsx|js)$/, "")
    if (!uiFolders.some((folder) => file.startsWith(folder.dir))) continue
    const list = seen.get(name) ?? []
    list.push(file)
    seen.set(name, list)
  }
  for (const [name, list] of seen) {
    if (list.length > 1) {
      report(list[1], 1, "duplicate-component", `"${name}" exists in more than one place: ${list.map((f) => relative(ROOT, f)).join(", ")}`)
    }
  }
}

const componentsJson = readComponentsJson()
const aliases = componentsJson?.aliases ?? {}
const uiAlias = aliases.ui ?? "@/components/ui"
const uiFolders = []
const uiCandidates = [
  { alias: uiAlias, dir: join(ROOT, "src", "components", "ui") },
  { alias: uiAlias, dir: join(ROOT, "components", "ui") },
]
for (const candidate of uiCandidates) {
  if (existsSync(candidate.dir)) uiFolders.push(candidate)
}
for (const folder of uiFolders) folder.alias = uiAlias

const base = process.env.FLOW_BASE_SHA || (process.argv.includes("--base") ? process.argv[process.argv.indexOf("--base") + 1] : undefined)
let files = walk(ROOT)
if (base) {
  const changed = changedFiles(base)
  if (changed) files = changed
}

for (const file of files) {
  let stat
  try {
    stat = statSync(file)
  } catch {
    continue
  }
  if (stat.size > MAX_FILE_BYTES) continue
  let content
  try {
    content = readFileSync(file, "utf8")
  } catch {
    continue
  }
  checkClassNames(file, content)
  checkComponentSlots(file, content, uiFolders)
  checkImports(file, content, uiFolders)
}
checkDuplicates(files, uiFolders)

if (findings.length === 0) {
  console.log("design gate: no findings")
  process.exit(0)
}

console.log(`design gate: ${findings.length} finding(s)`)
for (const finding of findings) {
  console.log(`  ${finding.file}:${finding.line} [${finding.rule}] ${finding.message}`)
}
process.exit(1)
