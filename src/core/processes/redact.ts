import { redactProgramArguments } from './redact-programs.js';

// Secret redaction. Every pattern below either starts at a fixed literal or at the start of a word
// and has a bounded name, so its cost grows with the length of the command line, not its square:
// unbounded, one argument of 50,000 letters held each scan for 2.7 s (external audit, 21.11.2026),
// and a command line can be 1 MB on macOS.
//
// Stateful (/g and /y) regexes are constructed locally per call via factories instead of sharing
// mutable `lastIndex` state at module scope.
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
const SECRET_FLAG = new RegExp(
  String.raw`^(--(?!no-)|-(?!-))([A-Za-z0-9_.-]{1,${MAX_SECRET_NAME}})(?:=([\s\S]*))?$`,
  'i',
);
// API_KEY=VALUE as a word of its own
const SECRET_VAR = new RegExp(String.raw`^([A-Za-z0-9_.-]{1,${MAX_SECRET_NAME}})=([\s\S]*)$`);
// "API_KEY=VALUE" in quotes that are part of the argument (sh -c)
const QUOTED_VAR = new RegExp(String.raw`^(["'])([A-Za-z0-9_.-]{1,${MAX_SECRET_NAME}})=([\s\S]*)$`);

// a header name and its colon where a word or a list item starts: "x-api-key:", "{Authorization :",
// "Accept:json,Authorization:Basic ..."
const HEADER_NAME_SOURCE = String.raw`(?<=^|[\s"'=,;{(\[:])([A-Za-z0-9_-]{1,${MAX_SECRET_NAME}})[ \t]*:`;
// JSON: {"x-api-key":"VALUE"}
const SECRET_JSON_SOURCE = String.raw`"([A-Za-z0-9_.-]{1,${MAX_SECRET_NAME}})"(\s*:\s*)"((?:[^"\\]|\\.)*)"`;
// query parameters: ?api_key=VALUE&token=VALUE; connection strings: "Server=db;Password=VALUE;".
// Only the name: a value is read only for a secret name (`redactNamedValues`)
const SECRET_QUERY_SOURCE = String.raw`([?&;"'])([A-Za-z0-9_.-]{1,${MAX_SECRET_NAME}})=`;
// a connection string item whose value runs to the next ";": "Password=a b;", "Password = x;",
// "Password='x';". Only where that ";" ends the string or starts the next item: in a shell line
// ("cd x; TOKEN=a node server.js; wait") the words after the value are the command it runs, and
// hiding them hid what the process is (safety review, 06.12.2026). Starts only after a ";", and a
// value never holds one, so each part is read once
const SECRET_CONN_SOURCE = String.raw`(;\s*)([A-Za-z0-9_.-]{1,${MAX_SECRET_NAME}})(\s*=\s*)('[^'\n]{0,256}'|[^;"'\s]+(?: +[^;"'\s]+)*)(?=;(?:\s*["']|$|\s*[A-Za-z][A-Za-z0-9 _.-]{0,${MAX_SECRET_NAME - 1}}=))`;

const createHeaderNameRegex = (): RegExp => new RegExp(HEADER_NAME_SOURCE, 'g');
// what follows the colon and stays: spaces and a scheme
const createHeaderPrefixRegex = (): RegExp => /[ \t]*(?:(?:bearer|token|basic)[ \t]+)?/iy;
// the value: quoted, or plain up to a space, a quote or the end of a list item; one the arguments
// already redacted ("Cookie: session=[redacted]") whole, with its "]"
const createHeaderValueRegex = (): RegExp =>
  /"[^"]*"|'[^']*'|[^\s"',;)}\]]*\[redacted\]|["']?[^\s"',;)}\]]+/y;
const createSecretJsonRegex = (): RegExp => new RegExp(SECRET_JSON_SOURCE, 'g');
const createSecretQueryRegex = (): RegExp => new RegExp(SECRET_QUERY_SOURCE, 'g');
// a query value runs to the next parameter and may hold ";"; an item of a connection string ends at ";"
const createQueryValueRegex = (): RegExp => /[^\s&#"']+/y;
const createItemValueRegex = (): RegExp => /[^\s&#;"']+/y;
const createSecretConnRegex = (): RegExp => new RegExp(SECRET_CONN_SOURCE, 'g');
// whatever stands between "://" and "@": user:password (which may hold ? and #), or a token alone.
// It starts at "://", not at the scheme, which may be long or follow a letter (-ihttps://...)
const createUrlUserinfoRegex = (): RegExp => /:\/\/(?:[^\s/@:]*:[^\s/@]*|[^\s/?#@:]+)@/g;
const createBearerRegex = (): RegExp => /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/g;
// well-known token formats anywhere: GitHub, OpenAI/Anthropic/Stripe (sk-), Slack, Google, AWS, npm,
// GitLab, Hugging Face
const createTokenFormatsRegex = (): RegExp =>
  /\b(?:(?:ghp|gho|ghs|ghu|ghr|github_pat|sk|xox[abprs])[-_][A-Za-z0-9_-]{10,}|AIza[0-9A-Za-z_-]{30,}|(?:AKIA|ASIA)[0-9A-Z]{16}\b|npm_[A-Za-z0-9]{30,}|glpat-[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{30,})/g;
// a JSON Web Token: three base64url parts, the first a JSON object ("eyJ"). It starts only where no
// part character stands before it, so each run of them is read once: "-eyJ-eyJ…" took quadratic time
// (five parts when encrypted)
const createJwtRegex = (): RegExp => /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*){2,4}/g;
// a key in the path of a URL: a run of 20 or more letters, digits, -, _ and ~ with a part of 6 or
// more between them that mixes letters and digits (npx mcp-remote https://host/api/mcp/s/KEY/sse,
// webhook URLs, bot123:KEY, UUIDs, which are the secret of n8n and healthchecks URLs). Commit hashes
// and IDs go with it (maintainer decision 06.12.2026). Names made of words and numbers
// (report_2024_final_version, mcp-server-v2-0-final) stay. A stretch of 16 letters and digits in a
// row was asked for instead, and let a quarter of random keys through (safety review, 06.12.2026)
const createKeyRunRegex = (): RegExp => /[A-Za-z0-9_~-]{20,}/g;
const KEY_PART = /^(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*[0-9])[A-Za-z0-9]{6,}$/;
// where the path of a URL ends; "," ";" ")" end a run of key characters anyway
const PATH_END = /[\s"'?#]/;

// Individual shapes recognized as a CLI flag rather than the secret value of the preceding flag.
const SHORT_FLAG = /^-[A-Za-z]$/;
const LONG_FLAG = /^--[a-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*(?:=[\s\S]*)?$/;
const SINGLE_DASH_FLAG = /^-[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:=[\s\S]*)?$/;
const JVM_PROPERTY_FLAG = /^-D[a-z][\w.-]*=[\s\S]*$/;
const JVM_MEMORY_FLAG = /^-X(?:m[sx]|ss)\d+[kKmMgG]?$/;
const JVM_OPTION_FLAG = /^-XX:[\s\S]*$/;

// --user and --proxy-user take user:password (curl, wget); a numeric user:group stays. -u is curl's
// alone: docker -u user:group and rsync -u host:path keep their form (see PROGRAM_SECRETS)
const USER_FLAGS = new Set(['user', 'proxy-user']);

/**
 * True when `word` looks like a CLI flag rather than the value of the flag before it:
 * --verbose, --allowedTools, -v, -X, -key, -Dname=value, -Xmx2g, -XX:+Opt.
 * -aB3xY9zQ, -GEHEIM, --Secret123 or -Dk9fa83 is a value (audit 30.11.2026).
 */
function isFlagLike(word: string): boolean {
  if (!word.startsWith('-')) return false;
  return (
    SHORT_FLAG.test(word) ||
    LONG_FLAG.test(word) ||
    SINGLE_DASH_FLAG.test(word) ||
    JVM_PROPERTY_FLAG.test(word) ||
    JVM_MEMORY_FLAG.test(word) ||
    JVM_OPTION_FLAG.test(word)
  );
}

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
    .replace(createSecretConnRegex(), (match, sep: string, name: string, eq: string) =>
      isSecretName(name) ? `${sep}${name}${eq}[redacted]` : match,
    )
    .replace(createSecretJsonRegex(), (match, name: string, colon: string) =>
      isSecretName(name) ? `"${name}"${colon}"[redacted]"` : match,
    );
  return redactNamedValues(named)
    .replace(createUrlUserinfoRegex(), '://[redacted]@')
    .replace(createBearerRegex(), '$1 [redacted]')
    .replace(createTokenFormatsRegex(), '[redacted]')
    .replace(createJwtRegex(), '[redacted]')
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
  const secretQuery = createSecretQueryRegex();
  const queryValue = createQueryValueRegex();
  const itemValue = createItemValueRegex();
  for (let item = secretQuery.exec(text); item; item = secretQuery.exec(text)) {
    const [, sep, name] = item;
    if (!isSecretName(name)) continue;
    const value = sep === '?' || sep === '&' ? queryValue : itemValue;
    value.lastIndex = secretQuery.lastIndex;
    if (!value.exec(text)) continue;
    out += `${text.slice(copied, item.index)}${sep}${name}=[redacted]`;
    copied = value.lastIndex;
    secretQuery.lastIndex = copied;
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
    .replace(createKeyRunRegex(), (run) => (run.split(/[-_~]/).some((part) => KEY_PART.test(part)) ? '[redacted]' : run));
  return `${url.slice(0, slash)}${path}${end === -1 ? '' : text.slice(end)}`;
}

/**
 * Header values. A header with a harmless name gives up only its name: in "Accept:json,Authorization:
 * Basic ..." the value of Accept must not swallow the header after it (safety review, 21.11.2026).
 */
function redactHeaders(text: string): string {
  let out = '';
  let copied = 0;
  const headerName = createHeaderNameRegex();
  const headerPrefix = createHeaderPrefixRegex();
  const headerValue = createHeaderValueRegex();
  for (let name = headerName.exec(text); name; name = headerName.exec(text)) {
    if (!isSecretName(name[1], true)) continue;
    headerPrefix.lastIndex = headerName.lastIndex;
    headerPrefix.exec(text);
    const start = headerPrefix.lastIndex;
    // "x-api-key: a b" in quotes that are part of the argument (sh -c): up to the closing quote
    const opened = text[name.index - 1];
    let end = opened === '"' || opened === "'" ? text.indexOf(opened, start) : -1;
    let replacement = '[redacted]';
    if (end === -1) {
      headerValue.lastIndex = start;
      const value = headerValue.exec(text);
      if (!value) continue;
      end = headerValue.lastIndex;
      const quote = value[0][0] === '"' || value[0][0] === "'" ? value[0][0] : '';
      const closed = quote !== '' && value[0].length > 1 && value[0].endsWith(quote);
      replacement = `${quote}[redacted]${closed ? quote : ''}`;
    } else if (end === start) {
      continue;
    }
    out += `${text.slice(copied, start)}${replacement}`;
    copied = end;
    // on after the value: a name inside it was redacted with it
    headerName.lastIndex = end;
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
      } else if (i + 2 < parts.length && parts[i + 2] !== '' && !isFlagLike(parts[i + 2])) {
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
      if (k < parts.length && value !== undefined && (k === i || !isFlagLike(value))) {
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
  redactProgramArguments(parts, redactQuotedRest);
  return parts.join('');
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
