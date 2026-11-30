#!/usr/bin/env node
/**
 * generate-registry — CLI for @playwright-elements/testids.
 *
 * Statically analyzes `defineTestId` / `defineTestIdScope` declarations in a
 * TypeScript project and generates a typed registry module. No JSON manifests,
 * no generator config: `npx generate-registry` works out of the box.
 *
 * Commands: generate (default) | check | migrate | discover
 * Exit codes: 0 success, 1 out-of-date/missing artifact (check), 2 invalid
 * arguments/declarations/incomplete migration, 3 I/O or lock error.
 *
 * Node-only entry point: never imported by the browser entry points.
 */

import { parseArgs } from 'node:util';
import process from 'node:process';

const COMMANDS = ['generate', 'check', 'migrate', 'discover'] as const;
type Command = (typeof COMMANDS)[number];

const help = `Usage: generate-registry <generate|check|migrate|discover> [options]

  (no command)           Runs "generate".
  --project <tsconfig>   TS project to scan (default: nearest tsconfig.json, else src/ scan).
  --out <file>           Output module (default: src/testIds/registry.generated.ts).
  --attribute <name>     Test ID attribute (default: data-testid).
  --no-selectors         Do not emit the selectors projection.
  --from <file>          Source registry for migrate.
  --format <text|json>   Diagnostic format (default: text).
  --help, -h             Print this help.

Exit codes: 0 success, 1 check drift, 2 arguments/declarations/incomplete, 3 I/O or lock.
`;

interface CliOptions {
  command: Command;
  format: 'text' | 'json';
  project?: string;
  out?: string;
  attribute?: string;
  selectors: boolean;
  from?: string;
}

function parseCli(argv: string[]): CliOptions {
  const [commandArg, ...rest] = argv;
  let command: Command;
  let args = rest;
  if (commandArg === '--help' || commandArg === '-h') {
    process.stdout.write(help);
    process.exit(0);
  }
  if (commandArg === undefined) {
    command = 'generate';
  } else if ((COMMANDS as readonly string[]).includes(commandArg)) {
    command = commandArg as Command;
  } else {
    process.stderr.write(help);
    process.exit(2);
  }
  // parseArgs (strict) has no --no- negation; handle --no-selectors manually.
  const noSelectors = args.includes('--no-selectors');
  const filtered = args.filter((a) => a !== '--no-selectors');
  let values;
  try {
    values = parseArgs({
      args: filtered,
      options: {
        project: { type: 'string' },
        out: { type: 'string' },
        attribute: { type: 'string' },
        selectors: { type: 'boolean', default: true },
        from: { type: 'string' },
        format: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }).values;
  } catch (error) {
    process.stderr.write(`generate-registry: ${error instanceof Error ? error.message : String(error)}\n\n${help}`);
    process.exit(2);
  }
  if (values.help) {
    process.stdout.write(help);
    process.exit(0);
  }
  const format = values.format ?? 'text';
  if (format !== 'text' && format !== 'json') {
    process.stderr.write('generate-registry: --format must be text or json\n');
    process.exit(2);
  }
  if (command !== 'migrate' && values.from) {
    process.stderr.write('generate-registry: --from is only valid for migrate\n');
    process.exit(2);
  }
  return {
    command,
    format: format as 'text' | 'json',
    project: values.project,
    out: values.out,
    attribute: values.attribute,
    selectors: values.selectors !== false && !noSelectors,
    from: values.from,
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
