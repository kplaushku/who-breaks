#!/usr/bin/env node
import { globSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { check, isFailure } from './check.ts';
import { FORMATS } from './report.ts';
import { Spec, SpecError } from './spec.ts';
import { mergeUsage, readUsage, type Usage, UsageError } from './usage.ts';

const FORMAT_NAMES = [...FORMATS.keys()].join(', ');

const HELP = `Tells which consumers of an API a change to its OpenAPI document breaks.

  who-breaks check --old <file> --new <file> --usage <glob> [--public <path>] [--format <format>]

  --old, --new   the two versions of the document
  --usage        usage files written by recordUsage, such as 'usage/*.json'; can be repeated
  --public       paths with unknown consumers, such as '/v1/**': any breaking change there fails; can be repeated
  --format       ${FORMAT_NAMES} (default: text)

Exits with 1 if a known consumer or a public path is hit, and with 2 if the check could not be made.`;

class CommandError extends Error {}

function main(args: string[]): number {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      old: { type: 'string' },
      new: { type: 'string' },
      usage: { type: 'string', multiple: true },
      public: { type: 'string', multiple: true, default: [] },
      format: { type: 'string', default: 'text' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean' },
    },
  });
  if (values.help) return say(HELP);
  if (values.version) return say(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  if (positionals.join() !== 'check') throw new CommandError('the only command is "check"; see --help');
  if (!values.old || !values.new || !values.usage) throw new CommandError('check needs --old, --new and --usage');
  const format = FORMATS.get(values.format);
  if (!format) throw new CommandError(`--format is one of ${FORMAT_NAMES}`);
  const report = check(new Spec(values.old), new Spec(values.new), readUsages(values.usage), values.public);
  say(format(report));
  return isFailure(report) ? 1 : 0;
}

function readUsages(globs: string[]): Usage[] {
  const byConsumer = new Map<string, Usage>();
  for (const glob of globs) {
    const files = globSync(glob).sort();
    // a typo in the pattern must not pass as a change without impact
    if (!files.length) throw new CommandError(`no usage file matches ${glob}`);
    for (const usage of files.map(readUsage)) {
      const known = byConsumer.get(usage.consumer);
      byConsumer.set(usage.consumer, known ? mergeUsage(known, usage) : usage);
    }
  }
  return [...byConsumer.values()].sort((a, b) => (a.consumer < b.consumer ? -1 : 1));
}

const say = (text: string): number => {
  console.log(text);
  return 0;
};

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  const isExpected = error instanceof SpecError || error instanceof UsageError || error instanceof CommandError;
  const isBadOption = (error as NodeJS.ErrnoException).code?.startsWith('ERR_PARSE_ARGS');
  if (isExpected || isBadOption) console.error(`who-breaks: ${(error as Error).message}`);
  else console.error('who-breaks could not finish. If both documents are valid OpenAPI, this is a bug:', error);
  process.exitCode = 2;
}
