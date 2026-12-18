#!/usr/bin/env bash
# Install the flow workflow into an OpenCode configuration.
#
#   curl -fsSL https://raw.githubusercontent.com/adev-app/opencode-flow-workflow/main/install.sh | bash
#
#   bash install.sh                 # into ~/.config/opencode
#   bash install.sh /path/to/config # into another configuration directory
#   bash install.sh --force         # overwrite the existing files
#   bash install.sh --with-shadcn   # also install the official shadcn skill
#   bash install.sh --wizard        # also set the machine up, with questions
#   bash install.sh --no-wizard     # install the package without the questions
#
# The plugin is a program of TypeScript, so the machine needs a runtime for
# it: bun, node 22.6 or newer, deno, or npx with tsx. The script finds that
# runtime before it needs one, and it runs the merge of the configuration and
# the wizard with it.
#
# A machine without a runtime is asked whether it may install Node with the
# official script of Node. The question comes from the terminal, and the
# environment variable FLOW_INSTALL_NODE gives the answer of the machine:
# yes or no. It wins over the terminal, so that a machine that nobody watches
# can install the package on its own. The script never calls sudo, so a
# machine that is not the root user gets the command of the human and stops.
#
# When the script runs from a pipe, it has no package of its own: it clones
# the repository into a temporary folder when the machine has git, and it
# downloads an archive over HTTPS when it has not. It runs the installation
# from there and removes the folder afterwards. The guided setup of the
# machine is part of that installation: the command above sets the machine up.
#
# The package is self contained: the global agents, the skills and the
# templates of the projects all live inside it. Copying this folder to
# another machine and running this script is enough.

set -euo pipefail

# The repository that the script downloads when it runs from a pipe.
REPOSITORY_URL="${FLOW_REPOSITORY_URL:-https://github.com/adev-app/opencode-flow-workflow.git}"

# The archive of the same repository. It holds the same package as the clone,
# and it needs no git: a machine without git installs from it.
#
# The environment variable FLOW_ARCHIVE_URL changes it.
REPOSITORY_BASE="${REPOSITORY_URL%.git}"
REPOSITORY_BASE="${REPOSITORY_BASE%/}"
ARCHIVE_URL="${FLOW_ARCHIVE_URL:-$REPOSITORY_BASE/archive/refs/heads/main.tar.gz}"

# The path of the installer that the download brought. The functions that
# download the package put it there.
INSTALLER_PATH=""

# The file of the GitHub CLI. The token of the machine lives in there.
HOME_DIR="${HOME:-$(getent passwd "$(id -u)" | cut -d: -f6)}"
GH_HOSTS_FILE="$HOME_DIR/.config/gh/hosts.yml"

CONFIG_DIR="${OPENCODE_CONFIG_DIR:-$HOME_DIR/.config/opencode}"
FORCE=""
SHADCN="auto"
WIZARD="no"

# The official script of Node. It installs into /usr/local, so it needs the
# root user. The wizard of the machine uses the same command.
NODE_INSTALL_SCRIPT="https://nodejs.org/install.sh"
NODE_INSTALL_COMMAND="curl -fsSL $NODE_INSTALL_SCRIPT | bash -s -- --lts"

# The runtime of the machine that runs a file of TypeScript, and the
# arguments that come before the file. They are empty when the machine has
# no runtime at all.
RUNTIME=""
RUNTIME_ARGS=()

say() { printf '%s\n' "$*"; }

# Is git on this machine?
#
# The script never runs a git command before it has asked: a machine without
# git must not see an error of the shell.
has_git() {
  command -v git >/dev/null 2>&1
}

# The folder of the package. It is empty when the script runs from a pipe:
# bash reads the script from the standard input and there is no file.
script_dir() {
  local source="${BASH_SOURCE[0]:-}"
  case "$source" in
    "" | /dev/stdin) return 0 ;;
  esac
  (cd "$(dirname "$source")" 2>/dev/null && pwd) || return 0
}

# Is this folder the package of the workflow? A checkout of the repository
# has the package of the plugin, the global assets and the installer.
is_a_checkout() {
  [ -n "$1" ] || return 1
  [ -f "$1/package.json" ] || return 1
  [ -d "$1/global" ] || return 1
  [ -f "$1/install.sh" ] || return 1
  return 0
}

# The token of the machine, from the file of the GitHub CLI.
#
# The file is outside of every repository, and the token never appears in a
# command line: git reads it through a helper.
token_of_the_machine() {
  [ -f "$GH_HOSTS_FILE" ] || return 0
  local line
  line="$(grep -m1 -E '^[[:space:]]*oauth_token:' "$GH_HOSTS_FILE" || true)"
  [ -n "$line" ] || return 0
  line="${line#*:}"
  line="${line# }"
  line="${line#\"}"
  line="${line%\"}"
  line="${line#\'}"
  line="${line%\'}"
  printf '%s' "$line"
}

# Ask a secret without showing it.
#
# The answer comes from the standard input when the script comes from a file.
# When the script comes from a pipe, the standard input carries the script
# itself: the answer comes from the terminal then, and there is no answer at
# all when the machine has no terminal.
ask_hidden() {
  local question="$1" answer=""
  local source="/dev/stdin"
  if [ -z "$PACKAGE_DIR" ]; then
    source="/dev/tty"
    if ! (: > /dev/tty) 2>/dev/null; then
      return 0
    fi
  fi
  # The question goes to the error output: the answer is read from the
  # standard output of this function.
  printf '%s' "$question" >&2
  if [ "$source" = "/dev/tty" ]; then
    stty -echo < /dev/tty 2>/dev/null || true
    IFS= read -r answer < /dev/tty || answer=""
    stty echo < /dev/tty 2>/dev/null || true
  elif [ -t 0 ]; then
    stty -echo 2>/dev/null || true
    IFS= read -r answer || answer=""
    stty echo 2>/dev/null || true
  else
    IFS= read -r answer || answer=""
  fi
  printf '\n' >&2
  printf '%s' "$answer"
}

# The helper that gives the token of the machine to git.
#
# The token is in a file that only the machine can read, and the helper
# reads it from there: it never appears in a command line.
write_askpass() {
  local file="$1"
  cat > "$file" <<'HELPER'
#!/bin/sh
# The helper of git: it gives the user name and the token of the machine.
case "$1" in
  *[Uu]sername*) printf '%s\n' "x-access-token" ;;
  *) cat "$FLOW_INSTALL_TOKEN_FILE" ;;
esac
HELPER
  chmod 700 "$file"
}

# Clone the repository with the token of the machine.
#
# The token is in a file that only the machine can read, and git reads it
# through the helper: the token never appears in a command line.
clone_with_token() {
  local token="$1" target="$2" folder="$3"
  rm -rf "$target"
  printf '%s' "$token" > "$folder/token"
  chmod 600 "$folder/token"
  write_askpass "$folder/askpass"
  FLOW_INSTALL_TOKEN_FILE="$folder/token" \
    GIT_ASKPASS="$folder/askpass" \
    GIT_TERMINAL_PROMPT=0 \
    git clone --depth 1 "$REPOSITORY_URL" "$target"
}

# Clone the repository and put the path of the installer in INSTALLER_PATH.
#
# The machine has git: the clone is the way to get the package.
clone_the_repository() {
  local folder="$1"
  local token
  token="$(token_of_the_machine)"
  local checkout="$folder/checkout"
  local cloned="no"

  if [ -n "$token" ]; then
    say "The token of the machine is used for the clone."
    if clone_with_token "$token" "$checkout" "$folder"; then
      cloned="yes"
    fi
  else
    say "The machine has no GitHub token."
    token="$(ask_hidden "The GitHub token (an empty answer clones the repository without a token): ")"
    if [ -n "$token" ] && clone_with_token "$token" "$checkout" "$folder"; then
      cloned="yes"
    fi
  fi
  if [ "$cloned" = "no" ]; then
    # The repository is public: the clone works without a token.
    if git clone --depth 1 "$REPOSITORY_URL" "$checkout"; then
      cloned="yes"
    fi
  fi
  if [ "$cloned" = "no" ]; then
    say "The repository could not be cloned: $REPOSITORY_URL"
    return 1
  fi

  if [ ! -f "$checkout/install.sh" ]; then
    say "The repository does not hold the installer: $checkout/install.sh is missing."
    return 1
  fi
  INSTALLER_PATH="$checkout/install.sh"
}

# Download the package over HTTPS, without git.
#
# The archive of the repository holds the same package as the clone. The
# token of the machine, when there is one, is in a file that curl reads: it
# never appears in a command line.
fetch_the_archive() {
  local folder="$1"
  local archive="$folder/package.tar.gz"
  local token
  token="$(token_of_the_machine)"
  local netrc=""
  if [ -n "$token" ]; then
    netrc="$folder/netrc"
    printf 'machine github.com login x-access-token password %s\n' "$token" > "$netrc"
    chmod 600 "$netrc"
  fi

  if command -v curl >/dev/null 2>&1; then
    if [ -n "$netrc" ]; then
      curl -fsSL --netrc-file "$netrc" "$ARCHIVE_URL" -o "$archive" || return 1
    else
      curl -fsSL "$ARCHIVE_URL" -o "$archive" || return 1
    fi
  elif command -v wget >/dev/null 2>&1; then
    wget -q "$ARCHIVE_URL" -O "$archive" || return 1
  else
    say "  the machine has neither curl nor wget: the archive cannot be downloaded."
    return 1
  fi

  if [ ! -s "$archive" ]; then
    say "  the archive is empty: $ARCHIVE_URL"
    return 1
  fi
  if ! command -v tar >/dev/null 2>&1; then
    say "  the machine has no tar: the archive cannot be unpacked."
    return 1
  fi

  local unpacked="$folder/unpacked"
  mkdir -p "$unpacked"
  # The archive of GitHub is a tarball with a gzip inside. The tar of the
  # machine may not know the gzip, and the plain tar reads both.
  if ! tar -xzf "$archive" -C "$unpacked" 2>/dev/null && ! tar -xf "$archive" -C "$unpacked"; then
    say "  the archive could not be unpacked: $ARCHIVE_URL"
    return 1
  fi
  # The archive holds the package in a folder of its own: the installer is
  # one level deeper.
  local installer=""
  local candidate
  for candidate in "$unpacked"/*/install.sh; do
    if [ -f "$candidate" ]; then
      installer="$candidate"
      break
    fi
  done
  if [ -z "$installer" ]; then
    say "  the archive does not hold the installer: $ARCHIVE_URL"
    return 1
  fi
  INSTALLER_PATH="$installer"
}

# The family of the distribution of the machine, from the file of the system.
#
# A machine whose distribution is not known has no family: the installer
# gives the commands of every family then.
distribution_family() {
  local id="" like=""
  if [ -r /etc/os-release ]; then
    while IFS= read -r line; do
      case "$line" in
        ID=*) id="${line#ID=}" ;;
        ID_LIKE=*) like="${line#ID_LIKE=}" ;;
      esac
    done < /etc/os-release
  fi
  id="$(printf '%s' "$id" | tr -d '"' | tr '[:upper:]' '[:lower:]')"
  like="$(printf '%s' "$like" | tr -d '"' | tr '[:upper:]' '[:lower:]')"

  case "$id" in
    debian|ubuntu|raspbian) printf 'debian'; return 0 ;;
    fedora|rhel|centos|rocky|almalinux|ol) printf 'rhel'; return 0 ;;
    alpine) printf 'alpine'; return 0 ;;
    sles|opensuse|opensuse-leap|opensuse-tumbleweed) printf 'suse'; return 0 ;;
    arch|archarm) printf 'arch'; return 0 ;;
  esac
  case " $like " in
    *" debian "*) printf 'debian'; return 0 ;;
    *" rhel "*|*" fedora "*) printf 'rhel'; return 0 ;;
    *" alpine "*) printf 'alpine'; return 0 ;;
    *" suse "*) printf 'suse'; return 0 ;;
    *" arch "*) printf 'arch'; return 0 ;;
  esac
  printf 'unknown'
}

# The command that installs a tool with the package manager of the
# distribution.
install_command_of() {
  local tool="$1" family="$2"
  case "$family" in
    debian) printf 'apt install %s' "$tool" ;;
    rhel) printf 'dnf install %s' "$tool" ;;
    alpine) printf 'apk add %s' "$tool" ;;
    suse) printf 'zypper install %s' "$tool" ;;
    arch) printf 'pacman -S %s' "$tool" ;;
    *) printf '' ;;
  esac
}

# The commands that install a tool with the package manager of every
# distribution.
install_commands_of_every_family() {
  local tool="$1"
  say "  apt install $tool      (Debian, Ubuntu)"
  say "  dnf install $tool      (Fedora, RHEL, CentOS, Rocky, AlmaLinux)"
  say "  apk add $tool          (Alpine)"
  say "  zypper install $tool   (openSUSE)"
  say "  pacman -S $tool        (Arch)"
}

# The package of the workflow could not be fetched at all.
#
# The message names git and the command of the distribution: the machine has
# no git, and the archive could not be fetched either.
say_the_package_is_missing() {
  local tool="git"
  local family
  family="$(distribution_family)"
  say ""
  say "The package of the flow workflow could not be downloaded."
  say "This machine has no git, and the package could not be fetched."
  say "Install $tool with the package manager of your distribution, and run this command again:"
  if [ "$family" = "unknown" ]; then
    install_commands_of_every_family "$tool"
  else
    say "  $(install_command_of "$tool" "$family")"
  fi
}

# Download the package and install it from there.
#
# The script runs from a pipe: there is no package around it. The repository
# is cloned into a temporary folder when the machine has git, and it comes
# from an archive over HTTPS when it has not. The installation runs from that
# folder and the folder goes away afterwards.
bootstrap() {
  if [ "${FLOW_INSTALL_WITHOUT_PACKAGE:-}" = "yes" ]; then
    say "The package of the workflow is not there. The installation stops here."
    exit 1
  fi

  local temporary
  temporary="$(mktemp -d "${TMPDIR:-/tmp}/flow-install-XXXXXX")"
  # The folder goes away when the installation ends, whatever it does.
  trap 'rm -rf "$temporary"' EXIT

  say "The flow workflow is downloaded into $temporary"

  if has_git; then
    say "The repository: $REPOSITORY_URL"
    if ! clone_the_repository "$temporary"; then
      exit 1
    fi
  else
    # The machine has no git: the package comes from an archive over HTTPS.
    say "The machine has no git: the package comes from an archive."
    say "The archive: $ARCHIVE_URL"
    if ! fetch_the_archive "$temporary"; then
      say_the_package_is_missing
      exit 1
    fi
  fi

  # The guided setup of the machine is part of the installation from a pipe:
  # the command installs the machine completely. The human may say no.
  local args=("$@")
  local wants_wizard="ask"
  for argument in "$@"; do
    case "$argument" in
      --wizard) wants_wizard="yes" ;;
      --no-wizard) wants_wizard="no" ;;
    esac
  done
  if [ "$wants_wizard" = "ask" ]; then
    args=(--wizard ${args[@]+"${args[@]}"})
  fi

  local status=0
  FLOW_INSTALL_WITHOUT_PACKAGE="yes" bash "$INSTALLER_PATH" ${args[@]+"${args[@]}"} || status=$?
  exit $status
}

# The package is not around: it comes from the repository.
PACKAGE_DIR="$(script_dir)"
if ! is_a_checkout "$PACKAGE_DIR"; then
  bootstrap "$@"
fi

for argument in "$@"; do
  case "$argument" in
    --force) FORCE="--force" ;;
    --with-shadcn) SHADCN="yes" ;;
    --without-shadcn) SHADCN="no" ;;
    --wizard) WIZARD="yes" ;;
    --no-wizard) WIZARD="no" ;;
    /*) CONFIG_DIR="$argument" ;;
    *) echo "Unknown argument: $argument" >&2; exit 1 ;;
  esac
done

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
  [ "$major" -gt 22 ] && return 0
  [ "$major" -eq 22 ] && [ "$minor" -ge 6 ] && return 0
  return 1
}

# Find the runtime of the machine that runs a file of TypeScript.
#
# The matrix is the one of the wizard: bun, node 22.6 or newer, deno, or npx
# with tsx. The first one that is there is the one of the plugin, and it runs
# the merge of the configuration and the wizard.
find_runtime() {
  RUNTIME=""
  RUNTIME_ARGS=()
  if command -v bun >/dev/null 2>&1; then
    RUNTIME="bun"
    RUNTIME_ARGS=(run)
    return 0
  fi
  if command -v node >/dev/null 2>&1 && node_can_run_typescript; then
    RUNTIME="node"
    # Node understands TypeScript itself since 23.6. The flag is the way to
    # ask for it on the versions that need it.
    if node --experimental-strip-types -e '' >/dev/null 2>&1; then
      RUNTIME_ARGS=(--experimental-strip-types)
    fi
    return 0
  fi
  if command -v deno >/dev/null 2>&1; then
    RUNTIME="deno"
    # The wizard needs more than the files of the machine: the addresses of
    # the machine come from the system (sys) and the name resolution asks the
    # DNS server of the machine (net).
    RUNTIME_ARGS=(
      run
      --allow-read
      --allow-write
      --allow-env
      --allow-run
      --allow-net
      --allow-sys
    )
    return 0
  fi
  if command -v npx >/dev/null 2>&1; then
    RUNTIME="npx"
    RUNTIME_ARGS=(-y tsx)
    return 0
  fi
  return 1
}

# Ask whether Node may be installed with the official script of Node.
#
# The answer comes from the terminal of the human, like the question of the
# token of GitHub. The environment variable FLOW_INSTALL_NODE gives the
# answer of the machine: yes or no. It wins over the terminal. A machine
# without a terminal and without that variable has no answer at all.
ask_about_node() {
  local answer=""
  printf '%s' "May Node be installed with the official script of Node? " >&2
  if [ -n "${FLOW_INSTALL_NODE:-}" ]; then
    answer="$FLOW_INSTALL_NODE"
  elif (: > /dev/tty) 2>/dev/null; then
    IFS= read -r answer < /dev/tty || answer=""
  fi
  printf '\n' >&2
  case "$answer" in
    y | Y | yes | YES | Yes) return 0 ;;
    *) return 1 ;;
  esac
}

# Install Node with the official script of Node.
#
# The script installs into /usr/local, so it needs the root user. The
# installer never calls sudo: a machine that is not the root user gets the
# reason and the command of the human.
install_node_official() {
  if ! command -v curl >/dev/null 2>&1; then
    say "  the official script of Node needs curl, and this machine has none."
    say "  Install curl with the package manager of your distribution, and run this command again:"
    local family
    family="$(distribution_family)"
    if [ "$family" = "unknown" ]; then
      install_commands_of_every_family curl
    else
      say "    $(install_command_of curl "$family")"
    fi
    return 1
  fi
  if [ "$(id -u)" != "0" ]; then
    say "  the official script of Node installs into /usr/local and needs the root user."
    say "  The installer never calls sudo. Run it by hand:"
    say "    sudo $NODE_INSTALL_COMMAND"
    return 1
  fi
  say "  the official script of Node is running, it takes a moment."
  # The command is a pipeline, so it cannot come from a variable: the shell
  # reads the pipe of the command line and not the text of the variable.
  if ! curl -fsSL "$NODE_INSTALL_SCRIPT" | bash -s -- --lts; then
    say "  the official script of Node failed, its output is above."
    return 1
  fi
  say "  Node was installed."
  return 0
}

# The runtime of the plugin. It is found before it is needed: the merge of
# the configuration and the wizard are programs of TypeScript.
#
# A machine without a runtime is asked whether it may install Node with the
# official script of Node. Without a runtime the installer cannot merge the
# configuration and cannot run the wizard, so a machine that says no stops
# with a plain message.
if ! find_runtime; then
  say "This machine has no runtime for the TypeScript of the plugin:"
  say "bun, node 22.6 or newer, deno, or npx with tsx."
  if ask_about_node && install_node_official; then
    # The script of Node puts the binary into /usr/local/bin, and that folder
    # is not on the PATH of every machine.
    PATH="/usr/local/bin:$PATH"
    export PATH
    # The runtime of the machine may be the node that was just installed.
    find_runtime || RUNTIME=""
  fi
  if [ -z "$RUNTIME" ]; then
    say ""
    say "The flow workflow needs a runtime for the TypeScript of the plugin."
    say "Without one the configuration of OpenCode cannot be merged and the guided setup cannot run."
    say "Install Node with the official script of Node, and run this command again:"
    say "  $NODE_INSTALL_COMMAND"
    exit 1
  fi
fi
say "The plugin runs with $RUNTIME."
if [ "$RUNTIME" = "npx" ]; then
  say "  tsx comes from the network and is only used for the merge and the wizard."
fi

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
#
#    The merge is a program of TypeScript of the plugin: it runs with the
#    runtime of the machine, the same one that runs the wizard. The file is
#    merged and never replaced, and a file that cannot be parsed is left
#    alone.
install_status=0
MERGE_ENTRY="$CONFIG_DIR/plugins/flow/merge-config.ts"
if [ ! -f "$MERGE_ENTRY" ]; then
  MERGE_ENTRY="$PACKAGE_DIR/merge-config.ts"
fi
if [ ! -f "$MERGE_ENTRY" ]; then
  say "  the merge of the configuration is not there, the plugin was not installed"
  install_status=1
else
  "$RUNTIME" ${RUNTIME_ARGS[@]+"${RUNTIME_ARGS[@]}"} "$MERGE_ENTRY" "$CONFIG_DIR/opencode.jsonc" || install_status=$?
fi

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

# 5. The official shadcn skill. It comes from the network, so it is installed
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

# 6. The guided setup of the machine. It asks for the local domain, the DNS
#    server and the folder of the projects, and it creates the certificate
#    authority of the machine. It is never part of the plain installation.
#
#    The wizard runs with the runtime of the machine, the same one that runs
#    the merge of the configuration.
#
#    The wizard may install git, and the setting of git comes after it.
wizard_status=0
if [ "$WIZARD" = "yes" ]; then
  say ""
  say "The guided setup of the machine:"
  WIZARD_ENTRY="$CONFIG_DIR/plugins/flow/wizard-cli.ts"
  if [ ! -f "$WIZARD_ENTRY" ]; then
    WIZARD_ENTRY="$PACKAGE_DIR/wizard-cli.ts"
  fi
  if [ ! -f "$WIZARD_ENTRY" ]; then
    say "  the guided setup is not there, the plugin was not installed"
    wizard_status=1
  else
    "$RUNTIME" ${RUNTIME_ARGS[@]+"${RUNTIME_ARGS[@]}"} "$WIZARD_ENTRY" || wizard_status=$?
  fi
fi

# 7. Git has to accept the repositories of the machine. The worktree of
#    OpenCode is created by its own git strategy, which runs git without an
#    exception. Without it git refuses a repository that belongs to another
#    user with "detected dubious ownership" and no flow can start.
#
#    The setting comes after the wizard: the wizard may have installed git.
if has_git; then
  if git config --system --replace-all safe.directory '*' 2>/dev/null; then
    say "git: safe.directory = * (system wide)"
  elif git config --global --replace-all safe.directory '*' 2>/dev/null; then
    say "git: safe.directory = * (for this user)"
  else
    say "git: safe.directory could not be set, a flow may refuse a repository"
  fi
else
  say "git is not on this machine, so safe.directory is not set. The wizard can install git."
fi

# The status of the installation. A merge that failed is a failure of the
# installation, even when the wizard worked.
if [ "$install_status" != "0" ]; then
  exit "$install_status"
fi

exit $wizard_status
