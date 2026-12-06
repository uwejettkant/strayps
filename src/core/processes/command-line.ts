// Command lines as strayps shows them: secrets redacted first, then shortened. They come from
// every process on the machine and end up in screenshots and logs.
//
// Secret redaction. Every pattern below either starts at a fixed literal or at the start of a word
// and has a bounded name, so its cost grows with the length of the command line, not its square:
// unbounded, one argument of 50,000 letters held each scan for 2.7 s (external audit, 21.11.2026),
// and a command line can be 1 MB on macOS.
const SECRET_WORD = /token|secret|passw(?:or)?d|pwd|api[-_]?key|access[-_]?key|private[-_]?key|auth|credential|bearer/i;
// Secret only as the last part of a name: --db-pass, DB_PASS, GPG_PASSPHRASE, Set-Cookie, --jwt; not
// --pass-file, --cookie-jar, --keyboard (audit 30.11.2026)
const SECRET_SUFFIX = /(?:^|[-_])(?:key|pass|passphrase|cookie|jwt)$/i;
// "session" only alone: --session-name and --session-id say which session, they are not its token
// (maintainer decision 06.12.2026)
const SECRET_EXACT = /^session$/i;
/** Longer names are not taken for secret names; the bound keeps the patterns linear. */
const MAX_SECRET_NAME = 64;
/** How many words a quoted value may span (`sh -c 'x --token "a b"'` shows the quotes). */
const MAX_QUOTED_WORDS = 16;
// --token VALUE, --api-key=VALUE, -key VALUE; --no-auth is a switch without a value
const SECRET_FLAG = /^(--(?!no-)|-(?!-))([A-Za-z0-9_.-]{1,64})(?:=([\s\S]*))?$/i;
// API_KEY=VALUE as a word of its own
const SECRET_VAR = /^([A-Za-z0-9_.-]{1,64})=([\s\S]*)$/;
// a header name and its colon where a word or a list item starts: "x-api-key:", "{Authorization :",
// "Accept:json,Authorization:Basic ..."
const HEADER_NAME = /(?<=^|[\s"'=,;{(\[:])([A-Za-z0-9_-]{1,64})[ \t]*:/g;
// what follows the colon and stays: spaces and a scheme
const HEADER_PREFIX = /[ \t]*(?:(?:bearer|token|basic)[ \t]+)?/iy;
// the value: quoted, or plain up to a space, a quote or the end of a list item; one the arguments
// already redacted ("Cookie: session=[redacted]") whole, with its "]"
const HEADER_VALUE = /"[^"]*"|'[^']*'|[^\s"',;)}\]]*\[redacted\]|["']?[^\s"',;)}\]]+/y;
// JSON: {"x-api-key":"VALUE"}
const SECRET_JSON = /"([A-Za-z0-9_.-]{1,64})"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g;
// query parameters: ?api_key=VALUE&token=VALUE; connection strings: "Server=db;Password=VALUE;".
// Only the name: a value is read only for a secret name (`redactNamedValues`)
const SECRET_QUERY = /([?&;"'])([A-Za-z0-9_.-]{1,64})=/g;
// a query value runs to the next parameter and may hold ";"; an item of a connection string ends
// at ";"
const QUERY_VALUE = /[^\s&#"']+/y;
const ITEM_VALUE = /[^\s&#;"']+/y;
// a connection string item whose value runs to the next ";": "Password=a b;", "Password = x;",
// "Password='x';". Only where that ";" ends the string or starts the next item: in a shell line
// ("cd x; TOKEN=a node server.js; wait") the words after the value are the command it runs, and
// hiding them hid what the process is (safety review, 06.12.2026). Starts only after a ";", and a
// value never holds one, so each part is read once
const SECRET_CONN =
  /(;\s*)([A-Za-z0-9_.-]{1,64})(\s*=\s*)('[^'\n]{0,256}'|[^;"'\s]+(?: +[^;"'\s]+)*)(?=;(?:\s*["']|$|\s*[A-Za-z][A-Za-z0-9 _.-]{0,63}=))/g;
// "API_KEY=VALUE" in quotes that are part of the argument (sh -c)
const QUOTED_VAR = /^(["'])([A-Za-z0-9_.-]{1,64})=([\s\S]*)$/;
// whatever stands between "://" and "@": user:password (which may hold ? and #), or a token alone.
// It starts at "://", not at the scheme, which may be long or follow a letter (-ihttps://...)
const URL_USERINFO = /:\/\/(?:[^\s/@:]*:[^\s/@]*|[^\s/?#@:]+)@/g;
const BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;
// well-known token formats anywhere: GitHub, OpenAI/Anthropic/Stripe (sk-), Slack, Google, AWS, npm,
// GitLab, Hugging Face
const TOKEN_FORMATS =
  /\b(?:(?:ghp|gho|ghs|ghu|ghr|github_pat|sk|xox[abprs])[-_][A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|npm_[A-Za-z0-9]{30,}|glpat-[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{30,})/g;
// a JSON Web Token: three base64url parts, the first a JSON object ("eyJ"). It starts only where no
// part character stands before it, so each run of them is read once: "-eyJ-eyJ…" took quadratic time
// (five parts when encrypted)
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,4}/g;
// a key in the path of a URL: a run of 20 or more letters, digits, -, _ and ~ with a part of 6 or
// more between them that mixes letters and digits (npx mcp-remote https://host/api/mcp/s/KEY/sse,
// webhook URLs, bot123:KEY, UUIDs, which are the secret of n8n and healthchecks URLs). Commit hashes
// and IDs go with it (maintainer decision 06.12.2026). Names made of words and numbers
// (report_2024_final_version, mcp-server-v2-0-final) stay. A stretch of 16 letters and digits in a
// row was asked for instead, and let a quarter of random keys through (safety review, 06.12.2026)
const KEY_RUN = /[A-Za-z0-9_~-]{20,}/g;
const KEY_PART = /^(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{6,}$/;
// where the path of a URL ends; "," ";" ")" end a run of key characters anyway
const PATH_END = /[\s"'?#]/;
// --verbose, --allowedTools, -v, -X, -key, -Dname=value, -Xmx2g, -XX:+Opt: a flag, not the value of
// the flag before it. -aB3xY9zQ, -GEHEIM, --Secret123 or -Dk9fa83 is a value (audit 30.11.2026)
const FLAG_LIKE =
  /^(?:-[A-Za-z]|--[a-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*(?:=[\s\S]*)?|-[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:=[\s\S]*)?|-D[a-z][\w.-]*=[\s\S]*|-X(?:m[sx]|ss)\d+[kKmMgG]?|-XX:[\s\S]*)$/;
// --user and --proxy-user take user:password (curl, wget); a numeric user:group stays. -u is curl's
// alone: docker -u user:group and rsync -u host:path keep their form (see PROGRAM_SECRETS)
const USER_FLAGS = new Set(['user', 'proxy-user']);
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

/** `header`: as a header name, where "session:" is a tmux target or a label, not a token. */
function isSecretName(name: string, header = false): boolean {
  return (
    name.length <= MAX_SECRET_NAME &&
    (SECRET_WORD.test(name) || SECRET_SUFFIX.test(name) || (!header && SECRET_EXACT.test(name)))
  );
}

/**
 * Replaces secrets in a command line with [redacted]: values of flags, variables, headers, query
 * parameters and JSON keys named like a token, key, secret or password, credentials in URLs, and
 * well-known token formats. Command lines come from every process on the machine and are shown in
 * the terminal, the dashboard and /api/status, where they end up in screenshots and logs.
 * Recognition always uses the original command line.
 *
 * `ps` joins the arguments with spaces and drops the quotes the shell removed: a value with spaces
 * that was one argument cannot be told from several, and only its first word is redacted. Where the
 * quotes are part of the argument (a command for `sh -c`), the value is redacted up to its closing
 * quote.
 */
export function redactSecrets(cmd: string): string {
  const named = redactHeaders(redactArguments(cmd))
    .replace(SECRET_CONN, (match, sep: string, name: string, eq: string) =>
      isSecretName(name) ? `${sep}${name}${eq}[redacted]` : match,
    )
    .replace(SECRET_JSON, (match, name: string, colon: string) =>
      isSecretName(name) ? `"${name}"${colon}"[redacted]"` : match,
    );
  return redactNamedValues(named)
    .replace(URL_USERINFO, '://[redacted]@')
    .replace(BEARER, '$1 [redacted]')
    .replace(TOKEN_FORMATS, '[redacted]')
    .replace(JWT, '[redacted]')
    .split('://')
    .map((piece, index) => (index === 0 ? piece : redactUrlPath(piece)))
    .join('://');
}

/**
 * Query parameters and items named like a secret. A name that is not secret gives back only itself,
 * never its value: "API_URL=https://h/v1?token=VALUE" took the URL as the value of API_URL, and the
 * token in it was never looked at (safety review, 06.12.2026). Each value is read once, so the cost
 * stays linear.
 */
function redactNamedValues(text: string): string {
  let out = '';
  let copied = 0;
  SECRET_QUERY.lastIndex = 0;
  for (let item = SECRET_QUERY.exec(text); item; item = SECRET_QUERY.exec(text)) {
    const [, sep, name] = item;
    if (!isSecretName(name)) continue;
    const value = sep === '?' || sep === '&' ? QUERY_VALUE : ITEM_VALUE;
    value.lastIndex = SECRET_QUERY.lastIndex;
    if (!value.exec(text)) continue;
    out += `${text.slice(copied, item.index)}${sep}${name}=[redacted]`;
    copied = value.lastIndex;
    SECRET_QUERY.lastIndex = copied;
  }
  return out + text.slice(copied);
}

/**
 * The text after a "://": host, then the path up to a space, a quote, "?" or "#". Each path segment
 * that looks like a key is redacted; the host and everything after the path stay.
 */
function redactUrlPath(text: string): string {
  const end = text.search(PATH_END);
  const url = end === -1 ? text : text.slice(0, end);
  const slash = url.indexOf('/');
  if (slash === -1) return text;
  const path = url
    .slice(slash)
    .replace(KEY_RUN, (run) => (run.split(/[-_~]/).some((part) => KEY_PART.test(part)) ? '[redacted]' : run));
  return `${url.slice(0, slash)}${path}${end === -1 ? '' : text.slice(end)}`;
}

/**
 * Header values. A header with a harmless name gives up only its name: in "Accept:json,Authorization:
 * Basic ..." the value of Accept must not swallow the header after it (safety review, 21.11.2026).
 */
function redactHeaders(text: string): string {
  let out = '';
  let copied = 0;
  HEADER_NAME.lastIndex = 0;
  for (let name = HEADER_NAME.exec(text); name; name = HEADER_NAME.exec(text)) {
    if (!isSecretName(name[1], true)) continue;
    HEADER_PREFIX.lastIndex = HEADER_NAME.lastIndex;
    HEADER_PREFIX.exec(text);
    const start = HEADER_PREFIX.lastIndex;
    // "x-api-key: a b" in quotes that are part of the argument (sh -c): up to the closing quote
    const opened = text[name.index - 1];
    let end = opened === '"' || opened === "'" ? text.indexOf(opened, start) : -1;
    let replacement = '[redacted]';
    if (end === -1) {
      HEADER_VALUE.lastIndex = start;
      const value = HEADER_VALUE.exec(text);
      if (!value) continue;
      end = HEADER_VALUE.lastIndex;
      const quote = value[0][0] === '"' || value[0][0] === "'" ? value[0][0] : '';
      const closed = quote !== '' && value[0].length > 1 && value[0].endsWith(quote);
      replacement = `${quote}[redacted]${closed ? quote : ''}`;
    } else if (end === start) {
      continue;
    }
    out += `${text.slice(copied, start)}${replacement}`;
    copied = end;
    // on after the value: a name inside it was redacted with it
    HEADER_NAME.lastIndex = end;
  }
  return out + text.slice(copied);
}

/** Flags and variables, word by word: only where a word starts, never inside a path. */
function redactArguments(cmd: string): string {
  // even indexes: the words; odd indexes: the whitespace between them
  const parts = cmd.split(/(\s+)/);
  for (let i = 0; i < parts.length; i += 2) {
    const flag = SECRET_FLAG.exec(parts[i]);
    if (flag && isSecretName(flag[2])) {
      if (flag[3] !== undefined) {
        if (flag[3] === '') continue;
        parts[i] = `${flag[1]}${flag[2]}=[redacted]`;
        i = redactQuotedRest(parts, i, flag[3]);
      } else if (i + 2 < parts.length && parts[i + 2] !== '' && !FLAG_LIKE.test(parts[i + 2])) {
        // the next word is the value, unless it is another flag
        i += 2;
        const value = parts[i];
        parts[i] = '[redacted]';
        i = redactQuotedRest(parts, i, value);
      }
      continue;
    }
    if (flag && USER_FLAGS.has(flag[2])) {
      // --user admin:VALUE, --user=admin:VALUE
      const k = flag[3] !== undefined ? i : i + 2;
      const value = flag[3] ?? parts[k];
      if (k < parts.length && value !== undefined && (k === i || !FLAG_LIKE.test(value))) {
        const colon = value.indexOf(':');
        // a URL keeps its form: its credentials are redacted with every URL's (URL_USERINFO)
        if (colon !== -1 && colon < value.length - 1 && !/^\d+:\d+$/.test(value) && !value.includes('://')) {
          parts[k] = `${k === i ? `${flag[1]}${flag[2]}=` : ''}${value.slice(0, colon)}:[redacted]`;
          i = redactQuotedRest(parts, k, value);
          continue;
        }
      }
    }
    if (flag && flag[3] !== undefined) {
      // a name and a value as the value of another flag: --env=API_KEY=VALUE, --from-literal=password=VALUE
      const inner = SECRET_VAR.exec(flag[3]);
      if (inner && inner[2] !== '' && isSecretName(inner[1])) {
        parts[i] = `${flag[1]}${flag[2]}=${inner[1]}=[redacted]`;
        i = redactQuotedRest(parts, i, inner[2]);
        continue;
      }
    }
    const variable = SECRET_VAR.exec(parts[i]);
    if (variable && variable[2] !== '' && isSecretName(variable[1])) {
      parts[i] = `${variable[1]}=[redacted]`;
      i = redactQuotedRest(parts, i, variable[2]);
      continue;
    }
    const quoted = QUOTED_VAR.exec(parts[i]);
    if (quoted && quoted[3] !== '' && quoted[3] !== quoted[1] && isSecretName(quoted[2])) {
      // "API_KEY=VALUE": this word only. The quote may open the value or the whole command of
      // sh -c "TOKEN=a npx server"; hidden up to the closing quote, the command was gone (safety
      // review, 06.12.2026). A value with spaces in the same quote shows its later words, as
      // without quotes
      const [, quote, name, value] = quoted;
      parts[i] = `${quote}${name}=[redacted]${value.endsWith(quote) ? quote : ''}`;
      // a value in the other quote opens it, inside the line: eval 'API_KEY="a b" node server.js'
      if (value[0] !== quote) i = redactQuotedRest(parts, i, value);
    }
  }
  redactProgramArguments(parts);
  return parts.join('');
}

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
function htpasswdWord(state: HtpasswdState, parts: string[], word: string, j: number): boolean {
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
  redactQuotedRest(parts, j, core);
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
function redactProgramArguments(parts: string[]): void {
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
      const next = redactProgramFlag(parts, i, rules.flags);
      if (next === undefined) continue;
      last = next;
      if (rules.once) active.delete(rules);
      break;
    }
    // htpasswd sees the words the rules took too: curl's -b is htpasswd's -b as well, and the file
    // it took as a cookie moved the password one word on (safety review, 06.12.2026)
    for (let k = i; k <= last; k += 2) {
      htpasswd = htpasswd.filter((state) => !htpasswdWord(state, parts, original[k], k));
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
function redactProgramFlag(parts: string[], i: number, flags: ProgramSecretFlag[]): number | undefined {
  const word = parts[i];
  for (const rule of flags) {
    const long = rule.flag.startsWith('--');
    let k: number;
    let prefix: string;
    let raw: string;
    if (rule.attached && word.startsWith(rule.flag) && word.length > rule.flag.length && (!long || word[rule.flag.length] === '=')) {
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

/**
 * A value that opens a quote and does not close it in the same word goes on up to the word with
 * the closing quote: those words go too. Returns the index of the last word redacted.
 */
function redactQuotedRest(parts: string[], i: number, value: string): number {
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return i;
  if (value.length > 1 && value.indexOf(quote, 1) !== -1) return i;
  for (let j = i + 2; j < parts.length && j <= i + 2 * MAX_QUOTED_WORDS; j += 2) {
    const end = parts[j].indexOf(quote);
    if (end !== -1) {
      // what closes the shell line after the value stays: "a b"' in sh -c '… "a b"'
      const after = parts[j].slice(end + 1);
      for (let k = i + 1; k <= j; k++) parts[k] = '';
      if (/^[;)`'"]*$/.test(after)) parts[j] = after;
      return j;
    }
  }
  return i;
}

/**
 * Redacted first, shortened after: cut first, a URL lost its "@" and a token its length, and the
 * visible part of a secret was shown (external audit, 21.11.2026).
 */
export function formatReadableCmd(rawName: string, rawCmd: string): string {
  return readableCmd(rawName, redactSecrets(rawCmd));
}

function readableCmd(rawName: string, rawCmd: string): string {
  const cmd = rawCmd.trim();

  if (
    cmd.includes('claude-code') ||
    cmd.includes('/native-binary/claude') ||
    cmd.includes('/claude.app/Contents/MacOS/claude')
  ) {
    const modelMatch = cmd.match(/--model[=\s]+([^\s]+)/);
    const modelSuffix = modelMatch ? ` (${modelMatch[1]})` : '';
    return `claude-code${modelSuffix}`;
  }

  if (rawName === 'claude' || cmd === 'claude' || cmd.startsWith('claude ')) {
    return cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd;
  }

  const binMatch = cmd.match(/\.bin\/([^\s]+)/);
  if (binMatch) {
    return `node .bin/${binMatch[1]}`;
  }

  return cmd.length > 100 ? `${cmd.slice(0, 97)}...` : cmd;
}
