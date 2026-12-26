#!/usr/bin/env node
import { runCli } from './commands';

const { stdout, stderr } = process;
runCli(process.argv.slice(2), {
  out: (l) => stdout.write(`${l}\n`),
  err: (l) => stderr.write(`${l}\n`),
  env: process.env,
}).then(
  // An answer larger than the pipe (64 KiB) is still on its way when the command is done.
  (code) => stdout.write('', () => process.exit(code)),
  (e) => {
    stderr.write(`Fatal: ${(e as Error).message}\n`);
    process.exit(1);
  },
);
