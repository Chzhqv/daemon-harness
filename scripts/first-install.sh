#!/bin/sh
# From a fresh clone to a `daemon` command: the pinned Node into .tools/node, the packages, the build and
# a launcher. Run again, it does only what is missing. It starts no daemon. See --help.
set -eu

usage() {
    cat <<'USAGE'
Usage: scripts/first-install.sh [-h|--help]

Sets daemon-harness up from the checkout this script lives in:
  1. Puts the Node that .nvmrc names in .tools/node, unless it is there: from nodejs.org, checked
     against its published SHA-256. Nothing is installed for the system.
  2. Runs `npm ci`, then `npm run build`, with that Node.
  3. Writes the launcher ~/.local/bin/daemon. One that is not this script's own is left alone.
It starts no daemon and writes no config. To update later: scripts/install.sh

Needs: Linux or macOS (x64 or arm64), git, curl, tar, and sha256sum or shasum.
Environment: NODE_MIRROR (default https://nodejs.org/dist).
USAGE
}

die() {
    printf 'first-install.sh: %s\n' "$*" >&2
    exit 1
}

case "${1:-}" in
    -h | --help) usage; exit 0 ;;
    '') ;;
    *) usage >&2; exit 2 ;;
esac

src=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
version=$(cat "$src/.nvmrc")
command -v git >/dev/null 2>&1 || die "git is required"

# 1. Node.
if [ "$("$src/.tools/node/bin/node" --version 2>/dev/null || true)" = "v$version" ]; then
    echo "Node $version is in .tools/node"
else
    case "$(uname -s)" in
        Linux) os=linux ;;
        Darwin) os=darwin ;;
        *) die "$(uname -s) is not supported: it runs on Linux and macOS" ;;
    esac
    case "$(uname -m)" in
        x86_64 | amd64) arch=x64 ;;
        aarch64 | arm64) arch=arm64 ;;
        *) die "no Node build is known for $(uname -m)" ;;
    esac
    for tool in curl tar; do command -v "$tool" >/dev/null 2>&1 || die "$tool is required"; done
    if command -v sha256sum >/dev/null 2>&1; then sum=sha256sum
    elif command -v shasum >/dev/null 2>&1; then sum="shasum -a 256"
    else die "sha256sum or shasum is required"; fi

    name=node-v$version-$os-$arch
    url=${NODE_MIRROR:-https://nodejs.org/dist}/v$version
    mkdir -p "$src/.tools"
    tmp=$(mktemp -d "$src/.tools/get.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    echo "getting Node $version from $url"
    curl -fsSL "$url/SHASUMS256.txt" -o "$tmp/sums" || die "cannot download $url/SHASUMS256.txt"
    curl -fsSL "$url/$name.tar.gz" -o "$tmp/$name.tar.gz" || die "cannot download $url/$name.tar.gz"
    want=$(awk -v f="$name.tar.gz" '$2 == f { print $1 }' "$tmp/sums")
    got=$($sum "$tmp/$name.tar.gz" | awk '{ print $1 }')
    [ -n "$want" ] && [ "$want" = "$got" ] || die "the checksum of $name.tar.gz is not the published one; nothing was installed"
    tar -xzf "$tmp/$name.tar.gz" -C "$tmp"
    rm -rf "$src/.tools/$name"
    mv "$tmp/$name" "$src/.tools/$name"
    # A folder of that name, from another way of installing it, would take the link inside it.
    if [ -d "$src/.tools/node" ] && [ ! -L "$src/.tools/node" ]; then die "$src/.tools/node is a folder of another Node; move it away and run this again"; fi
    ln -sfn "$name" "$src/.tools/node"
fi
PATH=$src/.tools/node/bin:$PATH
export PATH

# 2. Packages and build.
cd "$src"
npm ci || die "npm ci failed in $src"
npm run build || die "npm run build failed in $src"

# 3. The launcher.
launcher=$HOME/.local/bin/daemon
mark="# Runs the daemon harness from "
quote() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }
if [ -e "$launcher" ] && ! grep -qF "$mark" "$launcher"; then
    echo "note: $launcher is another program and was left alone; run $src/dist/cli/main.js with $src/.tools/node/bin/node" >&2
else
    mkdir -p "$HOME/.local/bin"
    {
        echo '#!/bin/sh'
        printf '%s%s with the Node kept in that repo.\n' "$mark" "$src"
        printf 'exec %s %s "$@"\n' "$(quote "$src/.tools/node/bin/node")" "$(quote "$src/dist/cli/main.js")"
    } >"$launcher.tmp"
    chmod 755 "$launcher.tmp"
    mv "$launcher.tmp" "$launcher"
    echo "wrote $launcher"
fi
case ":$PATH:" in
    *":$HOME/.local/bin:"*) ;;
    *) echo "note: $HOME/.local/bin is not on your PATH; add it in your shell's profile" >&2 ;;
esac

cat <<'NEXT'
installed. Next:
  daemon daemon run            start the daemon (or: daemon setup service, to start it at login)
  daemon board new --driver claude --cwd <project> -- "<task>"      with Claude Code signed in
  daemon board watch b1
README.md says how to use another model provider.
NEXT
