import { homedir } from "node:os";
import { join } from "node:path";

export interface StatePaths {
  home: string;
  stateDir: string; // <home>/.local/state/daemon-harness
  socket: string; // <stateDir>/daemon.sock
  memberSocket: string; // <stateDir>/member.sock: the member API (HTTP and JSON), for a member's own process
  log: string; // <stateDir>/daemon.log
  threadsDir: string; // <stateDir>/threads
  db: string; // <stateDir>/daemon.db: boards, members, posts and traces
  processGroupsDir: string; // <stateDir>/process-groups
  jobsDir: string; // <stateDir>/jobs: the output of each job, <scope>/j<n>.log
  configFile: string; // <home>/.daemon/config.toml
}

/** Socket paths of this length or more do not fit in sockaddr_un. */
export const SOCKET_PATH_LIMIT = 108;

/**
 * Every harness path, derived from `home` (default: os.homedir(), which honours $HOME).
 * The harness reads no DAEMON_* or XDG_* variables.
 */
export function statePaths(home: string = homedir()): StatePaths {
  const stateDir = join(home, ".local", "state", "daemon-harness");
  return {
    home,
    stateDir,
    socket: join(stateDir, "daemon.sock"),
    memberSocket: join(stateDir, "member.sock"),
    log: join(stateDir, "daemon.log"),
    threadsDir: join(stateDir, "threads"),
    db: join(stateDir, "daemon.db"),
    processGroupsDir: join(stateDir, "process-groups"),
    jobsDir: join(stateDir, "jobs"),
    configFile: join(home, ".daemon", "config.toml"),
  };
}

export function threadDir(paths: StatePaths, id: number): string {
  return join(paths.threadsDir, `t${id}`);
}

export function eventsFile(paths: StatePaths, id: number): string {
  return join(threadDir(paths, id), "events.jsonl");
}

export function metaFile(paths: StatePaths, id: number): string {
  return join(threadDir(paths, id), "meta.json");
}

export function assertSocketPathFits(path: string): void {
  const bytes = Buffer.byteLength(path);
  if (bytes >= SOCKET_PATH_LIMIT) {
    throw new Error(
      `socket path ${path} is ${bytes} bytes, which is at or over the ${SOCKET_PATH_LIMIT}-byte limit`,
    );
  }
}
