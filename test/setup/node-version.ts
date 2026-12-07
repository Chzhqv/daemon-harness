/** Stops the run at once on an old Node, instead of dozens of tests failing on `node:sqlite`. */
export default function checkNode(): void {
  const major = Number(process.versions.node.split(".")[0]);
  if (major < 26) {
    process.stderr.write(
      `\nNode ${process.versions.node} is too old: the harness needs Node 26 or newer (package.json "engines").\n` +
        `Put the project's own Node first:  export PATH="$PWD/.tools/node/bin:$PATH"\n\n`,
    );
    process.exit(1);
  }
}
