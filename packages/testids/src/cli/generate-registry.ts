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

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import process from 'node:process';

const COMMANDS = ['generate', 'check', 'migrate', 'discover'] as const;
type Command = (typeof COMMANDS)[number];

const version = (): string => {
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
};

const help = `Usage: generate-registry <generate|check|migrate|discover> [options]

Commands:
  (no command)           Runs "generate".
  generate               Scan declarations and write the registry module.
  check                  Read-only CI gate: exit 1 when missing or out of date.

Macro mode (--macro): the reserved testIdProps JSX stamp in TSX is the single
source of test ID declaration; the registry is generated from the stamps as
ids / selectors (see packages/testids/README.md).
  migrate --from <file>  Convert a legacy handwritten ids registry (stdout: JSON).
  discover               JSX inventory: registered|candidate|missing|unresolved (stdout: JSON).

Options:
  --project <tsconfig>   TS project to scan (default: nearest tsconfig.json, else src/ scan).
  --out <file>           Output module (default: src/testIds/registry.generated.ts).
  --attribute <name>     Test ID attribute (default: data-testid).
  --macro                Scan testIdProps JSX stamps in TSX (macro mode) instead of
                         defineTestId declarations; the stamp is the only source.
  --no-selectors         Do not emit the selectors projection.
  --from <file>          Source registry for migrate.
  --format <text|json>   Diagnostic format (default: text).
  --version, -v          Print the version and exit.
  --help, -h             Print this help.

Script usage (npm scripts / CI):
  "scripts": { "testids": "generate-registry", "testids:check": "generate-registry check" }
  npm run testids && npm run testids:check

On success, generate/check write nothing to stdout — diagnostics go to stderr,
data (migrate/discover) to stdout. Exit codes: 0 success, 1 check drift,
2 arguments/declarations/incomplete, 3 I/O or lock.
`;

interface CliOptions {
  command: Command;
  format: 'text' | 'json';
  project?: string;
  out?: string;
  attribute?: string;
  selectors: boolean;
  from?: string;
  macro: boolean;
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
        macro: { type: 'boolean', default: false },
        format: { type: 'string' },
        version: { type: 'boolean', short: 'v' },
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
  if (values.version) {
    process.stdout.write(version() + '\n');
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
    macro: values.macro === true,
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
