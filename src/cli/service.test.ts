/**
 * `daemon setup service` against a stub `systemctl` that records its calls: the built CLI runs with
 * HOME in a scratch folder and a PATH that holds only the stub, so the real user services are never
 * touched. Then `daemon daemon restart` of a daemon that is the service.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { serviceText } from "./service.js";

const CLI = join(fileURLToPath(new URL("../../", import.meta.url)), "dist", "cli", "main.js");
const UNIT = "daemon-harness.service";

let root: string;
let home: string;
let bin: string;
let started: ChildProcess[];

beforeEach(() => {
  root = mkdtempSync("/tmp/daemon-svc-"); // short: a socket's path is limited to 108 bytes
  home = join(root, "home");
  bin = join(root, "bin");
  started = [];
  for (const d of [home, bin]) mkdirSync(d);
  // `start` runs the service's daemon, as systemd would; `show` gives the pid that the test wrote.
  stub(`echo "$*" >> '${root}/calls'
case "$*" in
  "--user show-environment"|"--user daemon-reload"|"--user enable ${UNIT}"|"--user disable ${UNIT}") ;;
  "--user show ${UNIT} --property=MainPID --value") read -r pid < '${root}/pid'; echo "$pid" ;;
  "--user start ${UNIT}") [ ! -e '${root}/run' ] || '${process.execPath}' '${CLI}' daemon run >/dev/null 2>&1 & ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac`);
});

afterEach(async () => {
  cli("daemon", "stop", "--force");
  for (const c of started) c.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

function stub(body: string): void {
  writeFileSync(join(bin, "systemctl"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, "systemctl"), 0o755);
}
function cli(...args: string[]): { code: number; out: string[]; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { HOME: home, PATH: bin }, timeout: 40_000 });
  return { code: r.status ?? -1, out: r.stdout.split("\n").filter((l) => l !== ""), err: r.stderr };
}
let seen = 0;
function calls(): string[] {
  const all = existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : [];
  const fresh = all.slice(seen);
  seen = all.length;
  return fresh.map((c) => c.replace("--user ", ""));
}
beforeEach(() => void (seen = 0));
async function up(): Promise<void> {
  const child = spawn(process.execPath, [CLI, "daemon", "run"], { env: { HOME: home, PATH: bin }, stdio: "ignore" });
  started.push(child);
  const end = Date.now() + 15_000;
  while (cli("daemon", "status").code !== 0) if (Date.now() > end) throw new Error("no daemon");
}

it("writes, enables and starts the service; a second run changes nothing; --remove takes it out", () => {
  const file = join(home, ".config", "systemd", "user", UNIT);
  const first = cli("setup", "service");
  expect(first).toMatchObject({ code: 0, out: [`wrote ${file}`, "enabled: the daemon starts when you log in", "started the daemon", expect.stringMatching(/enable-linger/)] });
  expect(calls()).toEqual(["show-environment", "daemon-reload", `enable ${UNIT}`, `start ${UNIT}`]);
  const unit = readFileSync(file, "utf8");
  expect(unit).toContain(`ExecStart="${process.execPath}" "${CLI}" daemon run\n`);
  expect(unit).toContain(`Environment="PATH=${bin}"\n`);
  expect(cli("setup").out).toContain("service  installed  (daemon setup service)");

  expect(cli("setup", "service").out[0]).toBe(`${file} is current`);
  expect(calls()).toEqual(["show-environment", `enable ${UNIT}`, `start ${UNIT}`]);

  expect(cli("setup", "service", "--remove").out[0]).toBe(`disabled the service and removed ${file}`);
  expect(calls()).toEqual([`disable ${UNIT}`, "daemon-reload"]);
  expect(existsSync(file)).toBe(false);
  expect(cli("setup", "service", "--remove")).toMatchObject({ code: 0, out: ["the service is not installed; nothing to remove"] });
});

it("leaves a daemon that runs alone", async () => {
  await up();
  const r = cli("setup", "service");
  expect(r.code).toBe(0);
  expect(r.out.join("\n")).toMatch(/running already and was left alone/);
  expect(calls()).not.toContain(`start ${UNIT}`);
});

it("restarts a daemon that is the service through systemd, and another one as before", async () => {
  await up();
  cli("setup", "service");
  const pid = (): number => Number(/pid: (\d+)/.exec(cli("daemon", "status").out.join("\n"))![1]);
  writeFileSync(join(root, "run"), "");
  writeFileSync(join(root, "pid"), "1\n"); // the service is some other process
  calls();
  expect(cli("daemon", "restart").code).toBe(0);
  expect(calls()).toEqual([`show ${UNIT} --property=MainPID --value`]);
  const second = pid();
  writeFileSync(join(root, "pid"), `${second}\n`);
  expect(cli("daemon", "restart")).toMatchObject({ code: 0, out: [expect.stringMatching(/^daemon restarted \(pid \d+\)$/)] });
  expect(calls()).toEqual([`show ${UNIT} --property=MainPID --value`, `start ${UNIT}`]);
  expect(pid()).not.toBe(second);
}, 60_000);

it("says why when systemd cannot be reached, and writes nothing", () => {
  stub("echo 'Failed to connect to bus' >&2; exit 1");
  expect(cli("setup", "service")).toMatchObject({ code: 1, err: expect.stringMatching(/daemon setup service: systemctl --user show-environment failed: Failed to connect to bus/) });
  rmSync(join(bin, "systemctl"));
  expect(cli("setup", "service")).toMatchObject({ code: 1, err: expect.stringMatching(/systemctl is not on PATH/) });
  expect(existsSync(join(home, ".config"))).toBe(false);
});

it("escapes what a unit file reads as more than text", () => {
  const text = serviceText({ node: "/opt/a b/node", cli: "/x/100%/$HOME/main.js", path: '/a%b:/c"d' });
  expect(text).toContain('ExecStart="/opt/a b/node" "/x/100%%/$$HOME/main.js" daemon run\n');
  expect(text).toContain('Environment="PATH=/a%%b:/c\\"d"\n');
  expect(() => serviceText({ node: "/n", cli: "/c", path: "/a\n/b" })).toThrow(/line break/);
});
