#!/bin/sh
# Updates daemon-harness on this machine from main: fast-forwards the checkout, installs its
# packages, builds it, upgrades a running daemon in place (never with --now) and sets the Claude
# Code plugin up again when it is installed. It builds here; there are no releases. See --help.
set -eu

usage() {
    cat <<'USAGE'
Usage: scripts/install.sh [-h|--help]

Updates daemon-harness on this machine from the main branch:
  1. Uses the checkout this script lives in, or $DAEMON_SRC. It must be clean and on main;
     it runs `git pull --ff-only`.
  2. Runs `npm ci`, then `npm run build`, with the checkout's pinned Node (.tools/node) when
     it has one.
  3. Upgrades the daemon if one is running (daemon daemon upgrade, never with --now): the
     daemon starts again in place, with the same pid. It first waits here up to 30 minutes for
     the members' runs to end. Ctrl-C while it waits leaves the old daemon running, as does a
     thread's run that is active; daemon daemon upgrade --now cuts the members' runs instead
     of waiting for them.
  4. Runs `daemon setup claude` again if the Claude Code plugin is installed, so that the
     plugin follows this build.
Steps 3 and 4 use the `daemon` command on PATH (README.md, Local install).

Environment: DAEMON_SRC (the checkout).
USAGE
}

die() {
    printf 'install.sh: %s\n' "$*" >&2
    exit 1
}

case "${1:-}" in
    -h | --help) usage; exit 0 ;;
    '') ;;
    *) usage >&2; exit 2 ;;
esac

src=${DAEMON_SRC:-$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)}
command -v git >/dev/null 2>&1 || die "git is required"

# 1. Source.
git -C "$src" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "$src is not a git checkout"
branch=$(git -C "$src" symbolic-ref --short -q HEAD || true)
[ "$branch" = main ] || die "$src is on '${branch:-a detached HEAD}', not main; switch it to main first"
[ -z "$(git -C "$src" status --porcelain --untracked-files=no)" ] ||
    die "$src has uncommitted changes; commit or stash them first"
git -C "$src" pull --ff-only --quiet || die "git pull --ff-only failed in $src"
rev=$(git -C "$src" rev-parse --short HEAD)

# 2. Packages and build, with the pinned Node when the checkout has one.
if [ -x "$src/.tools/node/bin/node" ]; then
    PATH=$src/.tools/node/bin:$PATH
    export PATH
fi
command -v npm >/dev/null 2>&1 || die "npm is required (Node 26, see .nvmrc)"
echo "building daemon-harness at $rev"
cd "$src"
npm ci || die "npm ci failed in $src"
npm run build || die "npm run build failed in $src"

if command -v daemon >/dev/null 2>&1; then
    # 3. The daemon, only when one is running, and never with --now: the upgrade waits for the
    #    members' runs, and one that is refused, gives up or is stopped leaves the old build running.
    #    When it succeeds, its own line says what it did (upgraded, started, or already this build).
    if daemon daemon status >/dev/null 2>&1; then
        echo "upgrading the daemon: it waits up to 30 minutes for the members' runs to end;"
        echo "Ctrl-C leaves the old daemon running, and daemon daemon upgrade --now cuts the runs"
        if ! daemon daemon upgrade; then
            echo "daemon not upgraded; it is still running the old build." >&2
            echo "Run daemon daemon upgrade again once the runs have ended," >&2
            echo "or cut them with: daemon daemon upgrade --now" >&2
        fi
    fi

    # 4. The Claude Code plugin, only when it is installed. Setup is idempotent, and one that fails
    #    does not fail the install.
    plugin=$(daemon setup 2>/dev/null | sed -n 's/^claude *//p')
    case "$plugin" in
        installed*)
            if daemon setup claude; then
                echo "Claude Code plugin set up again"
            else
                echo "Claude Code plugin not set up again; run: daemon setup claude" >&2
            fi
            ;;
    esac
else
    echo "note: daemon is not on PATH, so no daemon was upgraded; see README.md, Local install" >&2
fi

# 5. Finish.
version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$src/package.json" | head -n 1)
echo "installed: daemon-harness $version (commit $rev) in $src"
