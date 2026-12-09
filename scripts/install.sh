#!/bin/sh
# Updates daemon-harness on this machine from main: fast-forwards the checkout, installs its
# packages, builds it, restarts a running daemon (never with --force) and sets the Claude Code
# plugin up again when it is installed. It builds here; there are no releases. See --help.
set -eu

usage() {
    cat <<'USAGE'
Usage: scripts/install.sh [-h|--help]

Updates daemon-harness on this machine from the main branch:
  1. Uses the checkout this script lives in, or $DAEMON_SRC. It must be clean and on main;
     it runs `git pull --ff-only`.
  2. Runs `npm ci`, then `npm run build`, with the checkout's pinned Node (.tools/node) when
     it has one.
  3. Restarts the daemon if one is running, never with --force: it waits up to 5 minutes for
     the members' runs to end; while a thread's run is active the restart is refused, and the
     daemon goes on with the old build until it is restarted.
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
    # 3. The daemon, only when one is running, and never with --force: a restart refused because
    #    a thread's run is active leaves it on the old build.
    if daemon daemon status >/dev/null 2>&1; then
        if daemon daemon restart; then
            echo "daemon restarted"
        else
            echo "daemon not restarted; it is still running the old build." >&2
            echo "If a thread's run is active, wait for it and run: daemon daemon restart" >&2
            echo "or interrupt it with: daemon daemon restart --force" >&2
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
    echo "note: daemon is not on PATH, so no daemon was restarted; see README.md, Local install" >&2
fi

# 5. Finish.
version=$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$src/package.json" | head -n 1)
echo "installed: daemon-harness $version (commit $rev) in $src"
