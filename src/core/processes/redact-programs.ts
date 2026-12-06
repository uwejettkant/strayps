// Program-specific password flags and positional password rules (e.g. mysql -p, curl -u,
// sshpass -p, htpasswd -b). Generic flag/variable/header/URL redaction lives in redact.ts.

export type QuotedRestRedactor = (parts: string[], i: number, value: string) => number;

// short flags bundled in one word, the one with the value last: curl -fsSLu VALUE, sshpass -vp VALUE
const BUNDLED_FLAGS = /^-[A-Za-z]{2,}$/;
// what may stand glued before a program word in a shell line
const PROGRAM_PREFIX = `"'(\`;&|`;

/**
 * Flags that hold a password for one program only: -p is a port for ssh and a parent switch for
 * mkdir. `attached`: -pVALUE or -p=VALUE; `separate`: -p VALUE; `afterColon`: only what follows the
 * first colon (curl -u user:PASSWORD).
 */
interface ProgramSecretFlag {
  flag: string;
  attached: boolean;
  separate: boolean;
  afterColon?: boolean;
}

/**
 * `after`: only behind this subcommand. `once`: only the first one after the program, as in
 * `sshpass -p VALUE ssh -p 2222` (audit 30.11.2026).
 */
interface ProgramSecrets {
  flags: ProgramSecretFlag[];
  after?: string;
  once: boolean;
}

const MYSQL: ProgramSecrets = { flags: [{ flag: '-p', attached: true, separate: false }], once: true };
const LOGIN: ProgramSecrets = { flags: [{ flag: '-p', attached: true, separate: true }], after: 'login', once: true };
// curl: -u user:PASSWORD, -U proxy user:PASSWORD, -E / --cert / --proxy-cert cert:PASSWORD,
// -b cookies
const CURL: ProgramSecrets = {
  flags: [
    { flag: '-u', attached: true, separate: true, afterColon: true },
    { flag: '-U', attached: true, separate: true, afterColon: true },
    { flag: '-E', attached: true, separate: true, afterColon: true },
    { flag: '--cert', attached: true, separate: true, afterColon: true },
    { flag: '--proxy-cert', attached: true, separate: true, afterColon: true },
    { flag: '-b', attached: true, separate: true },
  ],
  once: false,
};

const PROGRAM_SECRETS: ReadonlyMap<string, ProgramSecrets> = new Map([
  ...[
    'mysql',
    'mysqldump',
    'mysqladmin',
    'mysqlimport',
    'mysqlshow',
    'mysqlcheck',
    'mariadb',
    'mariadb-dump',
    'mariadb-admin',
    'mariadb-import',
    'mariadb-show',
    'mariadb-check',
    'mysqlbinlog',
    'mysqlslap',
    'mysqlpump',
    'mariadb-binlog',
    'mariadb-slap',
  ].map((name): [string, ProgramSecrets] => [name, MYSQL]),
  ['sshpass', { flags: [{ flag: '-p', attached: true, separate: true }], once: true }],
  ['redis-cli', { flags: [{ flag: '-a', attached: false, separate: true }], once: true }],
  ['sqlcmd', { flags: [{ flag: '-P', attached: true, separate: true }], once: true }],
  ['docker', LOGIN],
  ['podman', LOGIN],
  ['curl', CURL],
]);

/**
 * The program a word names: its file name, after the quote, "$(", "(", backtick or separator of a
 * shell line glued to it (sh -c "x=$(curl …)", "cd /x;mysql …", "true&&mysql …").
 */
function programOf(word: string): string {
  let start = 0;
  for (let k = word.length - 1; k >= 0; k--) {
    if (PROGRAM_PREFIX.includes(word[k])) {
      start = k + 1;
      break;
    }
  }
  const bare = word.slice(start);
  return bare.slice(bare.lastIndexOf('/') + 1);
}

/**
 * Splits what closes a shell line after a value off it, in any order: "VALUE;" "VALUE)" "VALUE`"
 * 'VALUE"' 'VALUE)"'. A quote the value starts with is its own and stays with it. A loop from the
 * end: /[;)`]*$/ tried every place in a run of those and took minutes for one long argument
 * (safety review, 06.12.2026).
 */
function trailingCloser(value: string): [string, string] {
  let end = value.length;
  while (end > 0) {
    const c = value[end - 1];
    if (c === ';' || c === ')' || c === '`' || ((c === '"' || c === "'") && c !== value[0])) end -= 1;
    else break;
  }
  return [value.slice(0, end), value.slice(end)];
}

/** What `htpasswd` has taken so far: -b and -n, how many plain words, and whether -C or -r wait for their value. */
interface HtpasswdState {
  batch: boolean;
  noFile: boolean;
  positionals: number;
  skip: boolean;
  /** the quote a plain word opened and has not closed: its words are one argument */
  quote: string;
}

/**
 * One word for htpasswd -b[cmBdpsDv25] [-C cost] [-r rounds] FILE USER PASSWORD (no FILE with -n).
 * Returns true when the word was the password, now redacted. -C and -r take a value: counted as
 * the file, it moved the redaction onto the user name (safety review, 06.12.2026). Options come
 * before the file: plain words before them were not htpasswd's (docker run --entrypoint htpasswd
 * IMAGE -Bbn USER PASSWORD), and a word with a dash after the file is the password.
 */
function htpasswdWord(
  state: HtpasswdState,
  parts: string[],
  word: string,
  j: number,
  redactQuotedRest: QuotedRestRedactor,
): boolean {
  if (state.skip) {
    state.skip = false;
    return false;
  }
  if (state.quote !== '') {
    if (word.includes(state.quote)) state.quote = '';
    return false;
  }
  const options = word[0] === '-' ? /^-([A-Za-z0-9]+)$/.exec(word) : null;
  if (options && (state.positionals === 0 || !state.batch)) {
    state.batch ||= options[1].includes('b');
    state.noFile ||= options[1].includes('n');
    state.positionals = 0;
    state.skip = /[Cr]$/.test(options[1]);
    return false;
  }
  if (word === '') return false;
  state.positionals += 1;
  const [core, closer] = trailingCloser(word);
  if (!state.batch || state.positionals !== (state.noFile ? 2 : 3)) {
    // "/srv/my site/f" in the quotes of an sh -c line: one argument, not two
    if ((core[0] === '"' || core[0] === "'") && core.indexOf(core[0], 1) === -1) state.quote = core[0];
    return false;
  }
  parts[j] = `[redacted]${closer}`;
  // redactQuotedRest clears any continuation words of a quoted password in place in `parts`.
  // Its returned end index is intentionally unused here: this htpasswd state finishes on
  // `return true`, while the caller keeps stepping through `original` so parallel htpasswd counts
  // and other active program rules see every remaining word.
  void redactQuotedRest(parts, j, core);
  return true;
}

/**
 * Passwords that only particular programs take: `PROGRAM_SECRETS`, and the password `htpasswd -b`
 * takes as its last word. One pass over the words. Each listed program word starts its rules; a
 * listed name later in the line adds its rules and leaves those running as they are: it may be an
 * argument (curl -o mysql -u …, docker login -u docker -p …), and ending or restarting the rules
 * there showed the password (safety review, 06.12.2026). At most one set per program, so the pass
 * stays linear.
 *
 * The rules run to the end of the command line, past `;`, `&&` and `|`. Where a command ends could
 * not be told reliably: `ps` prints a program's own arguments without the quotes the shell removed
 * ("-H Accept: a; b -u admin:PASSWORD" is one curl call), and in quoted shell lines escapes, `$'…'`
 * and a stray apostrophe moved the end. Every wrong end showed a password, six safety reviews in a
 * row; a later command's flag is redacted instead (ssh -b ADDRESS after curl) (maintainer
 * decision, 06.12.2026). (`openssl … pass:VALUE` needs nothing here: "pass:" is redacted as a
 * header with a secret name.)
 */
export function redactProgramArguments(parts: string[], redactQuotedRest: QuotedRestRedactor): void {
  const original = parts.slice();
  const active = new Map<ProgramSecrets, { afterSeen: boolean }>();
  let htpasswd: HtpasswdState[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const word = original[i];
    // the last word this step looked at
    let last = i;
    for (const [rules, state] of active) {
      if (!state.afterSeen) {
        state.afterSeen = word === rules.after;
        continue;
      }
      const next = redactProgramFlag(parts, i, rules.flags, redactQuotedRest);
      if (next === undefined) continue;
      last = next;
      if (rules.once) active.delete(rules);
      break;
    }
    // htpasswd sees the words the rules took too: curl's -b is htpasswd's -b as well, and the file
    // it took as a cookie moved the password one word on (safety review, 06.12.2026)
    for (let k = i; k <= last; k += 2) {
      htpasswd = htpasswd.filter((state) => !htpasswdWord(state, parts, original[k], k, redactQuotedRest));
    }
    const program = programOf(word);
    const rules = PROGRAM_SECRETS.get(program);
    if (rules && !active.has(rules)) active.set(rules, { afterSeen: rules.after === undefined });
    // A word named htpasswd may be its file (htpasswd -bc /etc/nginx/htpasswd …) or the program
    // after a file of that name: it starts a count beside the one running, which goes on. Replacing
    // it, or keeping it alone, showed the password (safety review, 06.12.2026)
    if (program === 'htpasswd') {
      // the newest running count and the new one: two, so the pass stays linear
      htpasswd = [...htpasswd.slice(-1), { batch: false, noFile: false, positionals: 0, skip: false, quote: '' }];
    }
    i = last;
  }
}

/**
 * Redacts the value of one of `flags` at word `i`: attached (-pVALUE, -p=VALUE, --cert=VALUE), or in
 * the next word after the flag or bundled short flags ending in it (-su VALUE). That word is the
 * value even when it looks like a flag: these flags always take one (sshpass -p -abc).
 * Returns the index of the last word redacted, or undefined when word `i` gave no value.
 */
function redactProgramFlag(
  parts: string[],
  i: number,
  flags: ProgramSecretFlag[],
  redactQuotedRest: QuotedRestRedactor,
): number | undefined {
  const word = parts[i];
  for (const rule of flags) {
    const long = rule.flag.startsWith('--');
    let k: number;
    let prefix: string;
    let raw: string;
    if (
      rule.attached &&
      word.startsWith(rule.flag) &&
      word.length > rule.flag.length &&
      (!long || word[rule.flag.length] === '=')
    ) {
      const eq = word[rule.flag.length] === '=' ? 1 : 0;
      k = i;
      prefix = word.slice(0, rule.flag.length + eq);
      raw = word.slice(rule.flag.length + eq);
    } else if (
      rule.separate &&
      (word === rule.flag || (!long && word.endsWith(rule.flag[1]) && BUNDLED_FLAGS.test(word))) &&
      i + 2 < parts.length &&
      parts[i + 2] !== ''
    ) {
      k = i + 2;
      prefix = '';
      raw = parts[k];
    } else {
      continue;
    }
    const [value, closer] = trailingCloser(raw);
    if (value === '') return undefined;
    if (rule.afterColon) {
      // curl -u user prompts for the password: nothing to hide
      const colon = value.indexOf(':');
      if (colon === -1 || colon === value.length - 1) return undefined;
      parts[k] = `${prefix}${value.slice(0, colon)}:[redacted]${closer}`;
    } else {
      parts[k] = `${prefix}[redacted]${closer}`;
    }
    return redactQuotedRest(parts, k, value);
  }
  return undefined;
}
