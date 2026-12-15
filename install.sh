#!/bin/sh
# Installs Varys for this user, with no admin password, then starts its setup:
#
#   curl -fsSL https://janykoulen.github.io/Varys/install.sh | sh
#
# Run as ./install.sh in a clone of Varys's repository, it builds and installs that clone instead.
#
# Varys goes in ~/.varys/app and the `varys` command in ~/.local/bin. It runs on the Node.js
# already here when that is version 22 or newer; otherwise Node 24 is downloaded, checked against
# nodejs.org's published checksums, and kept for Varys alone in ~/.varys/node. Running this again
# updates Varys in place and keeps its settings, and `varys uninstall` takes it out again.
#
# Written for sh, so it runs the same with the sh, bash and zsh that Macs and Linux come with.
set -eu

usage() {
  cat <<'USAGE'
Installs Varys for you alone, with no admin password, then starts its setup.
Run in a clone of Varys's repository, it installs that clone.

Options:
  --from <package>   install this instead: a clone of Varys, a .tgz from `npm pack`,
                     or any other name npm installs
  --no-setup         stop once installed, without starting `varys setup`
  --no-modify-path   don't add ~/.local/bin to the PATH in your shell's startup file
  -h, --help         show this

The same as variables: VARYS_FROM, VARYS_NO_SETUP=1, VARYS_NO_MODIFY_PATH=1.
VARYS_HOME moves ~/.varys, VARYS_BIN_DIR moves ~/.local/bin, and VARYS_NODE_MIRROR
is where Node is downloaded from.
USAGE
}

varys_home=${VARYS_HOME:-$HOME/.varys}
app="$varys_home/app"
# The name Varys is published under on npm; the command it installs is still `varys`.
npm_package="@janykoulen/varys"
package="$app/lib/node_modules/$npm_package"
private_node="$varys_home/node"
bin_dir=${VARYS_BIN_DIR:-$HOME/.local/bin}
launcher="$bin_dir/varys"
node_mirror=${VARYS_NODE_MIRROR:-https://nodejs.org/dist}
from=${VARYS_FROM:-}
run_setup=yes
[ "${VARYS_NO_SETUP:-}" = 1 ] && run_setup=no
modify_path=yes
[ "${VARYS_NO_MODIFY_PATH:-}" = 1 ] && modify_path=no
# The oldest Node Varys runs on, and the one it downloads when there is none.
node_needed=22
node_downloaded=24
# The repository the npm package must come from, so a package of that name published by someone
# else is never installed.
repository="github.com/JanyKoulen/Varys"
# Marks what this script writes outside ~/.varys, so `varys uninstall` knows it is Varys's.
marker="Varys installer"

say() { printf '%s\n' "$*"; }
# A path as the user would write it, ~/.varys rather than /Users/them/.varys.
short() {
  case $1 in
    "$HOME"/*) printf '\176/%s' "${1#"$HOME"/}" ;;
    *) printf '%s' "$1" ;;
  esac
}
ticked() { printf '  \342\234\223 %s\n' "$*"; }
fail() {
  printf 'varys install: %s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case $1 in
    --from)
      [ $# -ge 2 ] || fail "--from needs a package, such as ./janykoulen-varys-0.1.0.tgz"
      from=$2
      shift 2
      ;;
    --from=*)
      from=${1#--from=}
      shift
      ;;
    --no-setup)
      run_setup=no
      shift
      ;;
    --no-modify-path)
      modify_path=no
      shift
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    *) fail "there is no option $1 (--help lists them)" ;;
  esac
done

# A file named by a relative path: npm runs elsewhere, so it gets the full path.
if [ -d "$from" ]; then
  from=$(cd "$from" && pwd -P)
elif [ -n "$from" ] && [ -e "$from" ]; then
  from="$(cd "$(dirname "$from")" && pwd -P)/$(basename "$from")"
fi

# This computer, in Node.js's words: $os is darwin or linux, $arch x64 or arm64.
case $(uname -s) in
  Darwin) os=darwin ;;
  Linux) os=linux ;;
  *) fail "Varys installs this way on macOS and Linux. On Windows, run install.ps1 in PowerShell" ;;
esac
case $(uname -m) in
  x86_64 | amd64) arch=x64 ;;
  arm64 | aarch64) arch=arm64 ;;
  *) arch=$(uname -m) ;;
esac
# A terminal under Rosetta says x86_64 on an Apple silicon Mac, which runs arm64 Node faster.
if [ "$os" = darwin ] && [ "$(sysctl -in sysctl.proc_translated 2>/dev/null)" = 1 ]; then
  arch=arm64
fi

# Downloads $1 to the file $2. curl follows a redirect only to another https address.
download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --proto-redir '=https' --tlsv1.2 --retry 3 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    fail "neither curl nor wget is here to download with"
  fi
}

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d ' ' -f 1
  else
    shasum -a 256 "$1" | cut -d ' ' -f 1
  fi
}

# Sets $node to a Node.js that runs Varys, with npm beside it or on the PATH: the one downloaded
# for Varys before, the one on the PATH, or a new download.
find_node() {
  for candidate in "$private_node/bin/node" "$(command -v node 2>/dev/null || true)"; do
    [ -n "$candidate" ] && [ -x "$candidate" ] || continue
    major=$("$candidate" -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)
    [ -n "$major" ] && [ "$major" -ge "$node_needed" ] || continue
    [ -x "$(dirname "$candidate")/npm" ] || command -v npm >/dev/null 2>&1 || continue
    node=$candidate
    ticked "Node $("$node" -v | cut -c 2-) ($(short "$node"))"
    return 0
  done
  download_node
}

download_node() {
  case $arch in
    x64 | arm64) ;;
    *) fail "nodejs.org has no Node.js for this processor ($arch). Install Node $node_needed or newer, then run this again." ;;
  esac
  if [ -e /etc/alpine-release ]; then
    fail "nodejs.org has no Node.js for Alpine. Install Node $node_needed or newer with apk, then run this again."
  fi
  say "  Downloading Node $node_downloaded for Varys, as Node $node_needed or newer isn't here..."
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  folder="$node_mirror/latest-v$node_downloaded.x"
  download "$folder/SHASUMS256.txt" "$work/SHASUMS256.txt" ||
    fail "couldn't reach $node_mirror to download Node"
  line=$(grep " node-v[0-9.]*-$os-$arch\.tar\.gz\$" "$work/SHASUMS256.txt" | head -n 1 || true)
  [ -n "$line" ] || fail "$node_mirror has no Node $node_downloaded for $os-$arch"
  sum=${line%% *}
  file=${line##* }
  download "$folder/$file" "$work/$file" || fail "couldn't download $folder/$file"
  [ "$(sha256 "$work/$file")" = "$sum" ] ||
    fail "the Node download doesn't match its published checksum, so it wasn't used"
  mkdir -p "$work/node"
  tar -xzf "$work/$file" -C "$work/node" --strip-components 1
  rm -rf "$private_node"
  mkdir -p "$varys_home"
  mv "$work/node" "$private_node"
  rm -rf "$work"
  trap - EXIT
  node="$private_node/bin/node"
  ticked "Node $("$node" -v | cut -c 2-), only for Varys, in $(short "$private_node")"
}

# Stops unless the npm package says it comes from this project's repository, so a package of that
# name from somewhere else, such as another registry, is never installed. A package says that of
# itself, so this keeps out a package that is plainly another project's, not one that pretends.
check_published() {
  where=$(npm view "$npm_package" repository.url 2>/dev/null || true)
  from_clone="install it from a clone: \`git clone https://$repository.git\`, then run ./install.sh in the Varys folder it makes"
  case $where in
    *"$repository"*) ;;
    "") fail "couldn't find Varys on npm. Check the internet connection and run this again, or $from_clone" ;;
    *) fail "npm's package called $npm_package isn't Varys from $repository, so nothing was installed. Instead, $from_clone" ;;
  esac
}

# Whether the folder $1 is a clone of Varys's repository: its source, not a built package.
is_source() {
  [ -f "$1/src/cli/main.ts" ] && [ -f "$1/package-lock.json" ] &&
    grep -qs "\"name\": \"$npm_package\"" "$1/package.json"
}

# The clone this script was run from, as `./install.sh` in it; nothing when it came from curl,
# or from an installed copy of Varys, which has no source.
own_clone() {
  [ -f "$0" ] || return 0
  folder=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P) || return 0
  if is_source "$folder"; then printf '%s\n' "$folder"; fi
}

# Builds the clone $from with its own locked dependencies, then packs it as npm would publish
# it, so what is installed is a copy of its own and the clone can change without breaking it.
pack_clone() {
  say "  Building Varys in $(short "$from")..."
  packed=$(mktemp -d)
  trap 'rm -rf "$packed"' EXIT
  (cd "$from" &&
    ONNXRUNTIME_NODE_INSTALL=skip npm ci --no-fund --no-audit --loglevel=error >/dev/null &&
    npm pack --ignore-scripts --pack-destination "$packed" --loglevel=error >/dev/null) ||
    fail "couldn't build Varys in $(short "$from"); what npm printed above says why"
  for file in "$packed"/*.tgz; do from=$file; done
  [ -f "$from" ] || fail "npm made no package of Varys in $(short "$from")"
}

# Varys's native parts ship for every system; only this computer's are kept, which saves about
# 200 MB. Nothing goes when the layout isn't the one expected.
keep_own_binaries() {
  # A folder installs as a link to itself, and its own files stay as they are.
  [ -L "$package" ] && return 0
  binaries="$package/node_modules/onnxruntime-node/bin/napi-v6"
  [ -d "$binaries/$os/$arch" ] || return 0
  for other in "$binaries"/*/*; do
    [ "$other" = "$binaries/$os/$arch" ] || rm -rf "$other"
  done
  for other in "$binaries"/*; do
    [ "$other" = "$binaries/$os" ] || rm -rf "$other"
  done
}

install_varys() {
  # npm and the packages' install scripts run on the chosen Node.
  PATH="$(dirname "$node"):$PATH"
  export PATH
  # Neither npm nor an npm the build starts stops to say that a newer npm is out.
  npm_config_update_notifier=false
  export npm_config_update_notifier
  [ -n "$from" ] || from=$(own_clone)
  if [ -z "$from" ]; then
    check_published
    from=$npm_package
  fi
  shown=$(short "$from")
  if [ -d "$from" ] && is_source "$from"; then
    pack_clone
  else
    say "  Installing Varys from $shown..."
  fi
  # Varys keeps keys, logs and what it heard in there: only the user may look inside.
  mkdir -p "$varys_home"
  chmod 700 "$varys_home"
  mkdir -p "$app"
  # Older installers put Varys here under the name varys, whose `varys` would stand in the way.
  if [ -d "$app/lib/node_modules/varys" ]; then
    npm uninstall --global --prefix "$app" --loglevel=error varys >/dev/null 2>&1 || true
  fi
  # onnxruntime-node would download 236 MB of NVIDIA GPU libraries on Linux that Varys never uses.
  ONNXRUNTIME_NODE_INSTALL=skip npm install --global --prefix "$app" --no-fund --no-audit \
    --loglevel=error "$from" >/dev/null ||
    fail "npm couldn't install Varys; what it printed above says why"
  [ -f "$package/dist/cli/main.js" ] || fail "$shown doesn't hold a built Varys"
  if [ -n "${packed:-}" ]; then
    rm -rf "$packed"
    trap - EXIT
  fi
  keep_own_binaries
  version=$("$node" -p 'require(process.argv[1]).version' "$package/package.json")
  ticked "Varys $version in $(short "$app")"
}

# The `varys` command: a small script that runs the copy installed here.
add_command() {
  if [ -e "$launcher" ] && ! grep -qs "$marker" "$launcher"; then
    fail "$launcher is already there and isn't the installer's. Move it away and run this again."
  fi
  mkdir -p "$bin_dir"
  cat >"$launcher" <<LAUNCHER
#!/bin/sh
# Made by the $marker: runs Varys from $app.
exec "$package/plugin/bin/varys" "\$@"
LAUNCHER
  chmod 755 "$launcher"
  # The command finds this Node by it, also when an app starts it without the shell's PATH.
  printf '%s\n' "$node" >"$varys_home/node-path"
  ticked "The varys command, in $(short "$bin_dir")"
}

# The startup file of the user's shell, where the PATH line goes.
shell_profile() {
  case ${SHELL:-} in
    */zsh) echo "${ZDOTDIR:-$HOME}/.zshrc" ;;
    */bash) if [ "$os" = darwin ]; then echo "$HOME/.bash_profile"; else echo "$HOME/.bashrc"; fi ;;
    */fish) echo "$HOME/.config/fish/conf.d/varys.fish" ;;
    *) echo "$HOME/.profile" ;;
  esac
}

add_to_path() {
  case :$PATH: in
    *":$bin_dir:"*) return 0 ;;
  esac
  if [ "$modify_path" = no ]; then
    say "  $(short "$bin_dir") isn't on your PATH: add it, or run Varys as $(short "$launcher")"
    return 0
  fi
  profile=$(shell_profile)
  if ! grep -qs "$marker" "$profile"; then
    mkdir -p "$(dirname "$profile")"
    # Written with $HOME, so the line still reads right if the home folder moves.
    case $bin_dir in
      "$HOME"/*) shown="\$HOME/${bin_dir#"$HOME"/}" ;;
      *) shown=$bin_dir ;;
    esac
    case $profile in
      *.fish) line="fish_add_path \"$shown\" # Added by the $marker" ;;
      *) line="export PATH=\"$shown:\$PATH\" # Added by the $marker" ;;
    esac
    printf '\n%s\n' "$line" >>"$profile"
  fi
  ticked "$(short "$bin_dir") on your PATH, from $(short "$profile")"
  path_changed=yes
}

# Whether a person is at a terminal to answer setup's questions, also when this script itself
# is read from curl.
at_terminal() {
  [ -t 1 ] && (: </dev/tty) 2>/dev/null
}

# Everything happens from here, at the very end of the file: when `curl | sh` is cut off part of
# the way, sh has only read definitions and stops having done nothing.
main() {
  say "Installing Varys"
  node=
  path_changed=no
  find_node
  install_varys
  add_command
  add_to_path

  if [ -f "$varys_home/config.json" ] && [ ! -f "$varys_home/setup-unfinished" ]; then
    # Set up before: this run updated Varys, and setup's answers stand.
    say ""
    say "Varys is up to date, and your settings are as they were."
  elif [ "$run_setup" = yes ] && at_terminal; then
    say ""
    say "Varys is installed. Now its setup."
    say ""
    exec "$launcher" setup </dev/tty
  else
    say ""
    say "Varys is installed. To finish, run this in a terminal: varys setup"
    say "Setup connects your agents, picks Varys's voice and checks your microphone, so it needs you there."
  fi
  if [ "$path_changed" = yes ]; then
    say "Open a new terminal first, so it finds the varys command."
  fi
}

main
