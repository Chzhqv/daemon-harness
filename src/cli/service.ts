/**
 * `daemon setup service`: a systemd user service that starts the daemon at login. It is written for
 * this user only, with this CLI's own Node and the PATH the command was run with, which is where
 * members find `claude`, `git` and the rest.
 *
 * The service runs `daemon daemon run` itself, so an upgrade, which starts the daemon again in the same
 * process, stays inside it. `daemon daemon stop` is a clean exit and is not undone: the service comes
 * back at the next login. A daemon that fails is started again.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { INTERRUPT_CAP_MS } from "../daemon/main.js";
import type { StatePaths } from "../paths.js";
import { SetupError } from "./setup.js";

export const SERVICE_UNIT = "daemon-harness.service";

export function serviceFile(paths: StatePaths): string {
  return join(paths.home, ".config", "systemd", "user", SERVICE_UNIT);
}

/** A word of a unit file, quoted: `%` is a specifier, and `$` a variable in ExecStart. */
function quoted(text: string, command: boolean): string {
  if (/[\n\r]/.test(text)) throw new SetupError(`a line break in ${JSON.stringify(text)} cannot be written in a service file`);
  const escaped = text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${command ? escaped.replaceAll("$", "$$$$") : escaped}"`;
}

/** The unit file for the daemon that `node` runs from `cli`. */
export function serviceText(o: { node: string; cli: string; path: string }): string {
  return `# Written by "daemon setup service"; run that again to change it, or with --remove to take it out.
[Unit]
Description=Daemon Harness
After=dbus.socket
# One that fails at every start is given up on, and "systemctl --user status" says why.
StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
ExecStart=${[o.node, o.cli].map((w) => quoted(w, true)).join(" ")} daemon run
Environment=${quoted(`PATH=${o.path}`, false)}
Environment="DBUS_SESSION_BUS_ADDRESS=unix:path=%t/bus"
Restart=on-failure
RestartSec=5
# The daemon stops its members' processes itself; systemd ends what is left after that.
KillMode=mixed
TimeoutStopSec=${Math.ceil(INTERRUPT_CAP_MS / 1000) + 20}

[Install]
WantedBy=default.target
`;
}

function systemctl(args: readonly string[]): string {
  const out = spawnSync("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"] });
  if (out.error !== undefined) {
    if ((out.error as NodeJS.ErrnoException).code === "ENOENT") throw new SetupError("systemctl is not on PATH: this needs a Linux with systemd");
    throw new SetupError(`cannot run systemctl: ${out.error.message}`);
  }
  if (out.status !== 0) throw new SetupError(`systemctl --user ${args.join(" ")} failed: ${out.stderr.trim() || out.stdout.trim() || "no reason given"}`);
  return out.stdout.trim();
}

/** Starts the service now. */
export function startService(): void {
  systemctl(["start", SERVICE_UNIT]);
}

/** Whether the process `pid` is this user's service. Asks systemd only when the service is installed. */
export function isService(paths: StatePaths, pid: number): boolean {
  if (!existsSync(serviceFile(paths))) return false;
  try {
    return Number(systemctl(["show", SERVICE_UNIT, "--property=MainPID", "--value"])) === pid;
  } catch {
    return false;
  }
}

/** Writes and enables the service; starts it unless a daemon runs (`running`). Each line is a report. */
export function installService(paths: StatePaths, o: { node: string; cli: string; path: string; running: boolean }): string[] {
  const file = serviceFile(paths);
  const text = serviceText(o);
  systemctl(["show-environment"]); // there is a user manager to talk to before any file is written
  const old = existsSync(file) ? readFileSync(file, "utf8") : null;
  const report: string[] = [];
  if (old === text) report.push(`${file} is current`);
  else {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    systemctl(["daemon-reload"]);
    report.push(`wrote ${file}`);
  }
  systemctl(["enable", SERVICE_UNIT]);
  report.push("enabled: the daemon starts when you log in");
  if (o.running) report.push(`a daemon is running already and was left alone; the service takes over at your next login, or now with: daemon daemon stop && systemctl --user start ${SERVICE_UNIT}`);
  else {
    startService();
    report.push("started the daemon");
  }
  report.push("to start it at boot, before you log in: loginctl enable-linger");
  return report;
}

/** Disables and removes the service. A daemon that runs goes on. Each line is a report. */
export function removeService(paths: StatePaths): string[] {
  const file = serviceFile(paths);
  if (!existsSync(file)) return ["the service is not installed; nothing to remove"];
  systemctl(["disable", SERVICE_UNIT]);
  rmSync(file);
  systemctl(["daemon-reload"]);
  return [`disabled the service and removed ${file}`, "a daemon that is running goes on until you stop it"];
}

/** `daemon setup`'s line for the service. */
export function serviceStatusLine(paths: StatePaths): string {
  return `${"service".padEnd(8)} ${existsSync(serviceFile(paths)) ? "installed" : "not installed"}  (daemon setup service)`;
}
