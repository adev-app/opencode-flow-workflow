#!/usr/bin/env bash
# Install the flow workflow into an OpenCode configuration.
#
#   bash install.sh                 # into ~/.config/opencode
#   bash install.sh /path/to/config # into another configuration directory
#   bash install.sh --force         # overwrite the existing files
#   bash install.sh --with-shadcn   # also install the official shadcn skill
#   bash install.sh --wizard        # also set the machine up, with questions
#
# The package is self contained: the global agents, the skills and the
# templates of the projects all live inside it. Copying this folder to
# another machine and running this script is enough.

set -euo pipefail

PACKAGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOME_DIR="${HOME:-$(getent passwd "$(id -u)" | cut -d: -f6)}"
CONFIG_DIR="${OPENCODE_CONFIG_DIR:-$HOME_DIR/.config/opencode}"
FORCE=""
SHADCN="auto"
WIZARD="no"

for argument in "$@"; do
  case "$argument" in
    --force) FORCE="--force" ;;
    --with-shadcn) SHADCN="yes" ;;
    --without-shadcn) SHADCN="no" ;;
    --wizard) WIZARD="yes" ;;
    /*) CONFIG_DIR="$argument" ;;
    *) echo "Unknown argument: $argument" >&2; exit 1 ;;
  esac
done

say() { printf '%s\n' "$*"; }

# Can the node of this machine run a file of TypeScript? Node understands
# typescript itself since 22.6.
node_can_run_typescript() {
  command -v node >/dev/null 2>&1 || return 1
  if node --experimental-strip-types -e '' >/dev/null 2>&1; then
    return 0
  fi
  local major minor
  major="$(node -p 'process.versions.node.split(".")[0]')"
  minor="$(node -p 'process.versions.node.split(".")[1]')"
  [ "$major" -gt 23 ] && return 0
  [ "$major" -eq 23 ] && [ "$minor" -ge 6 ] && return 0
  return 1
}

say "The flow workflow is installed into $CONFIG_DIR"

mkdir -p "$CONFIG_DIR/agents" "$CONFIG_DIR/commands" "$CONFIG_DIR/skills" "$CONFIG_DIR/plugins"

# 1. The global assets of the package.
copy_tree() {
  local source="$1" target="$2"
  [ -d "$source" ] || return 0
  mkdir -p "$target"
  while IFS= read -r -d '' file; do
    local relative="${file#"$source"/}"
    local destination="$target/$relative"
    if [ -e "$destination" ] && [ -z "$FORCE" ]; then
      say "  kept    $relative"
      continue
    fi
    mkdir -p "$(dirname "$destination")"
    cp "$file" "$destination"
    say "  written $relative"
  done < <(find "$source" -type f -print0)
}

say "agents, commands and skills:"
copy_tree "$PACKAGE_DIR/global/agents" "$CONFIG_DIR/agents"
copy_tree "$PACKAGE_DIR/global/commands" "$CONFIG_DIR/commands"
copy_tree "$PACKAGE_DIR/global/skills" "$CONFIG_DIR/skills"
if [ -f "$PACKAGE_DIR/global/AGENTS.md" ]; then
  if [ -e "$CONFIG_DIR/AGENTS.md" ] && [ -z "$FORCE" ]; then
    say "  kept    AGENTS.md"
  else
    cp "$PACKAGE_DIR/global/AGENTS.md" "$CONFIG_DIR/AGENTS.md"
    say "  written AGENTS.md"
  fi
fi

# 2. The plugin itself. The installed copy stays a complete package, so that
#    it can be carried to another machine as it is.
if [ "$PACKAGE_DIR" != "$CONFIG_DIR/plugins/flow" ]; then
  say "the plugin:"
  mkdir -p "$CONFIG_DIR/plugins/flow"
  while IFS= read -r -d '' file; do
    relative="${file#"$PACKAGE_DIR"/}"
    destination="$CONFIG_DIR/plugins/flow/$relative"
    if [ -e "$destination" ] && [ -z "$FORCE" ]; then
      continue
    fi
    mkdir -p "$(dirname "$destination")"
    cp "$file" "$destination"
    say "  written plugins/flow/$relative"
  done < <(find "$PACKAGE_DIR" -maxdepth 1 -type f -print0)
  copy_tree "$PACKAGE_DIR/templates" "$CONFIG_DIR/plugins/flow/templates"
  copy_tree "$PACKAGE_DIR/global" "$CONFIG_DIR/plugins/flow/global"
  copy_tree "$PACKAGE_DIR/docs" "$CONFIG_DIR/plugins/flow/docs"
  # The tests of the package come with it: the installed copy is a package of
  # its own and it runs its own tests.
  copy_tree "$PACKAGE_DIR/tests" "$CONFIG_DIR/plugins/flow/tests"
fi

# 3. The configuration: merge, never replace.
node - "$CONFIG_DIR/opencode.jsonc" <<'NODE'
const fs = require("node:fs")
const path = process.argv[2]
const ours = {
  default_agent: "orchestrator",
  worktree: { directory: "../.opencode-worktrees" },
  permissions: [
    { action: "shell", resource: "git push *", effect: "deny" },
    { action: "shell", resource: "git push", effect: "deny" },
    { action: "shell", resource: "git reset --hard *", effect: "deny" },
    { action: "shell", resource: "git clean -*", effect: "deny" },
    { action: "shell", resource: "npm publish *", effect: "deny" },
    { action: "shell", resource: "pnpm publish *", effect: "deny" },
    { action: "shell", resource: "yarn publish *", effect: "deny" },
    { action: "shell", resource: "cargo publish *", effect: "deny" },
    { action: "shell", resource: "docker push *", effect: "deny" },
  ],
}
let existing = {}
if (fs.existsSync(path)) {
  const raw = fs.readFileSync(path, "utf8")
  const stripped = raw.replace(/("(?:\\.|[^"\\])*")|\/\/.*$/gm, (match, string) => string ?? "")
  try {
    existing = JSON.parse(stripped)
  } catch {
    console.log("  the existing opencode.jsonc could not be parsed, it was left alone")
    process.exit(0)
  }
}
const merged = {
  $schema: existing.$schema ?? "https://opencode.ai/config.json",
  ...ours,
  ...existing,
  worktree: { ...ours.worktree, ...(existing.worktree ?? {}) },
}
// The rules are compared by their content, so that a second run does not
// write the same rule twice.
const seen = new Set()
const permissions = []
for (const rule of [...ours.permissions, ...(existing.permissions ?? [])]) {
  const key = JSON.stringify([rule.action, rule.resource, rule.effect])
  if (seen.has(key)) continue
  seen.add(key)
  permissions.push(rule)
}
merged.permissions = permissions
fs.writeFileSync(path, JSON.stringify(merged, null, 2) + "\n")
console.log("  merged  opencode.jsonc")
NODE

# 4. The defaults of the workflow.
# The flow.json of the machine belongs to the user of the machine once it
# exists. It is never overwritten, not even with --force, so that a local
# setting survives every update of the package.
if [ -f "$PACKAGE_DIR/global/flow.json" ]; then
  if [ -e "$CONFIG_DIR/flow.json" ]; then
    say "  kept    flow.json (the file of the machine, yours to change)"
  else
    cp "$PACKAGE_DIR/global/flow.json" "$CONFIG_DIR/flow.json"
    say "  written flow.json (the defaults, yours to change)"
  fi
fi

# 5. Git has to accept the repositories of the machine. The worktree of
#    OpenCode is created by its own git strategy, which runs git without an
#    exception. Without it git refuses a repository that belongs to another
#    user with "detected dubious ownership" and no flow can start.
if git config --system --replace-all safe.directory '*' 2>/dev/null; then
  say "git: safe.directory = * (system wide)"
elif git config --global --replace-all safe.directory '*' 2>/dev/null; then
  say "git: safe.directory = * (for this user)"
else
  say "git: safe.directory could not be set, a flow may refuse a repository"
fi

# 6. The official shadcn skill. It comes from the network, so it is installed
#    when it is missing. The skills of this package need no network.
if [ "$SHADCN" != "no" ]; then
  installed=""
  for candidate in "$HOME_DIR/.agents/skills/shadcn" "$HOME_DIR/.claude/skills/shadcn" "$CONFIG_DIR/skills/shadcn"; do
    if [ -d "$candidate" ]; then installed="$candidate"; break; fi
  done
  if [ -n "$installed" ] && [ "$SHADCN" != "yes" ]; then
    say "the official shadcn skill: already there ($installed)"
  else
    say "the official shadcn skill:"
    npx -y skills@latest add shadcn/ui --global --yes \
      || say "  the installation failed, it is optional and can be repeated later"
  fi
fi

say ""
say "Done. Open a chat in a project and run /task <what should be done>."
say "The projects are set up on the fly: the first flow_start writes .opencode/flow.json,"
say "the project conventions, the design gate and the AGENTS.md of the project."

# 7. The guided setup of the machine. It asks for the local domain, the DNS
#    server and the folder of the projects, and it creates the certificate
#    authority of the machine. It is never part of the plain installation.
if [ "$WIZARD" = "yes" ]; then
  say ""
  say "The guided setup of the machine:"
  WIZARD_ENTRY="$CONFIG_DIR/plugins/flow/wizard-cli.ts"
  if [ ! -f "$WIZARD_ENTRY" ]; then
    WIZARD_ENTRY="$PACKAGE_DIR/wizard-cli.ts"
  fi
  if [ ! -f "$WIZARD_ENTRY" ]; then
    say "  the guided setup is not there, the plugin was not installed"
    exit 1
  fi
  if command -v bun >/dev/null 2>&1; then
    bun run "$WIZARD_ENTRY"
  elif command -v node >/dev/null 2>&1 && node_can_run_typescript; then
    if node --experimental-strip-types -e '' >/dev/null 2>&1; then
      node --experimental-strip-types "$WIZARD_ENTRY"
    else
      node "$WIZARD_ENTRY"
    fi
  elif command -v deno >/dev/null 2>&1; then
    deno run --allow-read --allow-write --allow-env --allow-run "$WIZARD_ENTRY"
  elif command -v npx >/dev/null 2>&1; then
    say "  the wizard needs a runtime for the TypeScript of the plugin, it uses tsx for that."
    say "  tsx comes from the network and is only used for the wizard."
    npx -y tsx "$WIZARD_ENTRY"
  else
    say "  no runtime for the TypeScript of the plugin was found (bun, node 22.6 or newer, deno, npx)."
    say "  The setup can also be done from OpenCode: ask the orchestrator to set the machine up."
    say "  The answers are the local domain, the IP of the local DNS server, the folder of the"
    say "  projects, and optionally the HTTPS and HTTP ports and the password of the proxy."
    exit 1
  fi
fi
