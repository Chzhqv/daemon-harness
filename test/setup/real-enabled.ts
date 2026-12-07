/** The real-Claude suite fails when it is not switched on, instead of skipping every case and passing. */
export default function checkEnabled(): void {
  if (process.env["DAEMON_REAL_CLAUDE"] !== "1" || process.platform !== "linux") {
    process.stderr.write("\nThe real-Claude suite did not run: it needs DAEMON_REAL_CLAUDE=1 on Linux.\n\n");
    process.exit(1);
  }
}
