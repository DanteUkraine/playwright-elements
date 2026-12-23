#!/usr/bin/env node
/**
 * generate-registry — the CLI of `@playwright-elements/testids`.
 *
 * One command reads the JSX stamps of a TypeScript project and writes the
 * typed module the tests import; `check` is the CI gate.
 *
 * Commands: generate (default) | check
 * Exit codes: 0 success, 1 out-of-date/missing artifact (check), 2 invalid
 * arguments/declarations, 3 I/O or lock error.
 *
 * Node-only entry point: never imported by the browser entry points.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { printDiagnostics } from './diagnostics';
import { parseForwardEntries } from './forward';

const COMMANDS = ['generate', 'check'] as const;
type Command = (typeof COMMANDS)[number];

const version = (): string => {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
};

const help = `Usage: generate-registry <generate|check> [options]

Commands:
  (no command)           Runs "generate".
  generate               Scan the testIdProps stamps and write the module.
  check                  Read-only CI gate: exit 1 when missing or out of date.

Options:
  --project <tsconfig>   TS project to scan (default: nearest tsconfig.json, else src/ scan).
  --out <file>           Output module (default: src/testIds/registry.generated.ts).
  --format <text|json>   Diagnostic format (default: text).
  --forward <entry>      A component that passes a stamp on to its element, as
                         "<module>#<export>" (repeatable), e.g. next/link#default.
  --version, -v          Print the version and exit.
  --help, -h             Print this help.

Script usage (npm scripts / CI):
  "scripts": { "testids": "generate-registry", "testids:check": "generate-registry check" }
  npm run testids && npm run testids:check

On success, generate/check write nothing to stdout — diagnostics go to stderr.
Exit codes: 0 success, 1 check drift, 2 arguments/declarations, 3 I/O or lock.
`;

interface CliOptions {
  command: Command;
  format: 'text' | 'json';
  project?: string;
  out?: string;
  forward: string[];
}

/**
 * The format the arguments ask for, read before they are parsed: an argument
 * error answers in it too, so a `--format json` consumer always gets one JSON
 * array. The last spelling wins, as it does for the parser.
 */
const requestedFormat = (argv: readonly string[]): 'text' | 'json' => {
  let format: string | undefined;
  argv.forEach((arg, index) => {
    if (arg === '--format') format = argv[index + 1];
    else if (arg.startsWith('--format=')) format = arg.slice('--format='.length);
  });
  return format === 'json' ? 'json' : 'text';
};

/** Exit 2 with the argument errors as diagnostics, and the usage after them in text. */
function refuseArguments(messages: readonly string[], format: 'text' | 'json'): never {
  printDiagnostics(
    messages.map((message) => ({ code: 'ARGUMENTS', location: 'cli', message })),
    format,
    process.cwd(),
  );
  if (format === 'text') process.stderr.write(`\n${help}`);
  process.exit(2);
}

function parseCli(argv: string[]): CliOptions {
  const [commandArg, ...rest] = argv;
  let command: Command;
  let args = rest;
  if (commandArg === '--help' || commandArg === '-h') {
    process.stdout.write(help);
    process.exit(0);
  }
  if (commandArg === '--version' || commandArg === '-v') {
    process.stdout.write(version() + '\n');
    process.exit(0);
  }
  if (commandArg === undefined) {
    command = 'generate';
  } else if ((COMMANDS as readonly string[]).includes(commandArg)) {
    command = commandArg as Command;
  } else if (commandArg.startsWith('-')) {
    // Flags before the command are a documented form: `generate-registry
    // --project tsconfig.json --out registry.ts` runs generate, and treating
    // the first flag as a subcommand turned it into exit 2 with the help text.
    command = 'generate';
    args = argv;
  } else {
    refuseArguments([`unknown command ${JSON.stringify(commandArg)}: expected ${COMMANDS.join(' or ')}`], requestedFormat(argv));
  }
  let values;
  try {
    values = parseArgs({
      args,
      options: {
        project: { type: 'string' },
        out: { type: 'string' },
        format: { type: 'string' },
        forward: { type: 'string', multiple: true },
        version: { type: 'boolean', short: 'v' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }).values;
  } catch (error) {
    // Same shape as every other diagnostic: `cli [ARGUMENTS] message`. A bare
    // prefix here was the one place the CLI broke its own output contract.
    refuseArguments([error instanceof Error ? error.message : String(error)], requestedFormat(args));
  }
  if (values.help) {
    process.stdout.write(help);
    process.exit(0);
  }
  if (values.version) {
    process.stdout.write(version() + '\n');
    process.exit(0);
  }
  const format = values.format ?? 'text';
  if (format !== 'text' && format !== 'json') refuseArguments(['--format must be text or json'], 'text');
  const forward = values.forward ?? [];
  const malformed = parseForwardEntries(forward).errors;
  if (malformed.length) refuseArguments(malformed, format);
  return {
    command,
    format,
    project: values.project,
    out: values.out,
    forward,
  };
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  const { run } = await import('./program');
  await run(options);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`generate-registry: ${message}\n`);
  process.exitCode = 3;
});
