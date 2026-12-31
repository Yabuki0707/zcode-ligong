#!/usr/bin/env node
const argv = process.argv.slice(2);
if (argv.length === 1 && (argv[0] === "-v" || argv[0] === "--version")) {
  const { APP_VERSION } = await import("../src/cli-help.mjs");
  process.stdout.write(`${APP_VERSION}\n`);
  process.exitCode = 0;
} else if (argv.length === 0 || (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help"))) {
  const { HELP_TEXT } = await import("../src/cli-help.mjs");
  process.stdout.write(HELP_TEXT);
  process.exitCode = 0;
} else {
  const { main } = await import("../src/cli.mjs");
  const code = await main(argv);
  process.exitCode = code;
}
