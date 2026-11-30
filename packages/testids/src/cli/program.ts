/**
 * CLI program dispatch (node-only). Stage 0 skeleton: command routing and
 * diagnostic plumbing are in place; the analyzer/validator/renderer pipeline
 * lands with stage 1.
 */

import process from 'node:process';

export interface RunOptions {
  command: 'generate' | 'check' | 'migrate' | 'discover';
  format: 'text' | 'json';
  project?: string;
  out?: string;
  attribute?: string;
  selectors: boolean;
  from?: string;
}

export async function run(options: RunOptions): Promise<void> {
  process.stderr.write(
    `generate-registry: "${options.command}" is not implemented in this build yet\n`,
  );
  process.exitCode = 2;
}
