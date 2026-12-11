// The command-line checks server.mjs and demo.mjs share. Node's util.parseArgs in strict mode refuses an unknown
// option (a typo such as --embeder-port or -task) and a missing value; on top of it every option value must be
// non-blank and must not look like an option (a value starting with "-": no option here takes a negative number),
// an option may be given once, a positional argument is refused, and a number must be a plain whole number in range
// (digits only: Number('') and Number(' ') are 0, Number('1e3') is 1000). Messages name the option, never echo a value.
import { parseArgs } from 'node:util';

export class UsageError extends Error {}

// `options` is a parseArgs options map of string options. With `leadingDashDash`, one leading "--" is dropped (pnpm
// passes it on: `pnpm demo -- --task t01` runs `node demo.mjs -- --task t01`); any other "--" is refused.
// Returns { values, int(name, min, max) }.
export function parseCli(argv, options, { leadingDashDash = false } = {}) {
  const args = leadingDashDash && argv[0] === '--' ? argv.slice(1) : argv;
  const names = Object.keys(options).map(n => `--${n}`).join(', ') || 'none';
  let parsed;
  try {
    parsed = parseArgs({ args, options, strict: true, allowPositionals: true, tokens: true });
  } catch (e) {
    if (e?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') throw new UsageError(`unknown option (the options are ${names})`);
    if (e?.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') throw new UsageError('an option is missing its value, or its value looks like an option');
    throw new UsageError('the command line could not be read');
  }
  const seen = new Set();
  for (const t of parsed.tokens) {
    if (t.kind === 'positional' || t.kind === 'option-terminator') throw new UsageError(`unexpected argument (this command takes options only: ${names})`);
    if (t.kind !== 'option') continue;
    if (seen.has(t.name)) throw new UsageError(`--${t.name} is given more than once`);
    seen.add(t.name);
    if (options[t.name].type === 'string') {
      if (typeof t.value !== 'string' || t.value.trim() === '') throw new UsageError(`--${t.name} needs a value`);
      if (t.value.startsWith('-')) throw new UsageError(`--${t.name} needs a value, not something that looks like an option`);
    }
  }
  const { values } = parsed;
  const int = (name, min, max) => {
    const s = values[name];
    if (typeof s !== 'string' || !/^[0-9]+$/.test(s)) throw new UsageError(`--${name} must be a whole number written in digits`);
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be in [${min}, ${max}]`);
    return n;
  };
  return { values, int };
}
