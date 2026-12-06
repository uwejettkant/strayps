import os from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProcessMonitor } from '../src/core/process-monitor.js';
import { formatReadableCmd, redactSecrets } from '../src/core/processes/command-line.js';
import { homeDirectory } from '../src/core/processes/cwd.js';
import { formatMemory, MEMORY_READ_INTERVAL_MS, sumMemory } from '../src/core/processes/memory.js';
import { defaultProcessAges } from '../src/core/processes/system.js';
import { createHarness } from './helpers/harness.js';
import { agent, mcp, OTHER, REPO, setup } from './helpers/processes.js';

describe('ProcessMonitor bookkeeping', () => {
  it('forgets the history of a process it ended, so a new process under its PID starts clean', async () => {
    const h = createHarness({ procs: [{ pid: 300, name: 'claude', cmd: 'claude', cwd: OTHER, rssKb: 120_000, etime: '03-00:00:00', cpuTimeSec: 10 }], killGraceMs: 0 });
    await h.monitor.scan();
    // internal state, read through a cast
    const state = h.monitor as unknown as { cpuSamples: Map<number, unknown>; children: Map<number, unknown>; footprints: Map<number, unknown> };
    expect([state.cpuSamples.has(300), state.children.has(300), state.footprints.has(300)]).toEqual([true, true, true]);
    expect(h.monitor.killProcess(300)).toBe(true);
    await h.monitor.scan();
    expect([state.cpuSamples.has(300), state.children.has(300), state.footprints.has(300)]).toEqual([false, false, false]);
  });

  it('keeps the first-seen time of a process across scans, and starts it over when its PID names a younger process', async () => {
    const { monitor, procs } = setup([agent(300, OTHER, { etime: '10:00', cpuTimeSec: 5 })]);
    const t0 = 1_000_000;
    expect((await monitor.scan(t0))[0].firstSeenAt).toBe(t0);
    // ps reads the age from the wall clock: a second less is the same process
    procs[0].etime = '09:59';
    expect((await monitor.scan(t0 + 2_000))[0].firstSeenAt).toBe(t0);
    procs[0].etime = '00:03';
    expect((await monitor.scan(t0 + 4_000))[0].firstSeenAt).toBe(t0 + 4_000);
  });

  it('places the start of a process on the monotonic clock, from its age as ps read it', async () => {
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => [agent(100, REPO, { etime: '00:30' })],
      monotonicNow: () => 50_000,
    });
    const [proc] = await monitor.scan(1_000);
    expect(proc).toMatchObject({ elapsedSec: 30, startedAt: 20_000 });
  });

  it('reads the age of several processes with one ps call, and keeps those it found', () => {
    // read-only: ps on this process and on a PID that is almost surely free
    const ages = defaultProcessAges([process.pid, 99_998]);
    expect(ages.get(process.pid)).toBeGreaterThanOrEqual(0);
    expect([...ages.keys()].every((pid) => pid === process.pid || pid === 99_998)).toBe(true);
    expect(defaultProcessAges([])).toEqual(new Map());
  });
});

describe('secrets in command lines', () => {
  it('shows command lines with token, key and password values and URL credentials redacted', async () => {
    const { monitor } = setup([
      mcp(70, 69, { cmd: 'node /x/node_modules/.bin/mcp-server-api --api-key sk-live-123 --token=abc API_SECRET=s3cr3t https://me:pw@example.com/x' }),
    ]);
    const [proc] = await monitor.scan(Date.now());
    expect(proc.category).toBe('mcp');
    expect(proc.cmd).not.toMatch(/sk-live-123|abc|s3cr3t|me:pw/);
    expect(redactSecrets('tool --api-key sk-1 --password hunter2 --verbose')).toBe('tool --api-key [redacted] --password [redacted] --verbose');
    expect(redactSecrets('git clone https://user:pw@github.com/a/b')).toBe('git clone https://[redacted]@github.com/a/b');
    // flags that only look alike keep their value when it is another flag
    expect(redactSecrets('node server --auth-mode -v')).toBe('node server --auth-mode -v');
    // only where a flag starts: a path that contains "auth" keeps the word after it
    expect(redactSecrets('/srv/mcp-auth-proxy.js /Users/x/repoA')).toBe('/srv/mcp-auth-proxy.js /Users/x/repoA');
    expect(redactSecrets('node --no-auth server.js')).toBe('node --no-auth server.js');
    expect(redactSecrets('tool --key abc --openai-key def')).toBe('tool --key [redacted] --openai-key [redacted]');
    expect(redactSecrets('curl -H x-api-key: v123 -H Authorization: token ghp_abcdefghijklmnop')).toBe(
      'curl -H x-api-key: [redacted] -H Authorization: token [redacted]',
    );
  });

  it('redacts query parameters, JSON keys, quoted values, tokens before the @ of a URL and common token formats', () => {
    // each of these was shown in full (external audit, 21.11.2026)
    const cases: Array<[string, string]> = [
      ['mcp-remote https://api.example.com/sse?api_key=SUPERSECRET1&foo=bar', 'mcp-remote https://api.example.com/sse?api_key=[redacted]&foo=bar'],
      ['mcp-remote https://api.example.com/sse?x=1&token=SUPERSECRET1', 'mcp-remote https://api.example.com/sse?x=1&token=[redacted]'],
      [`x --headers '{"x-api-key":"SUPERSECRET1"}'`, `x --headers '{"x-api-key":"[redacted]"}'`],
      ['x --headers {"Authorization": "Bearer A B", "accept": "json"}', 'x --headers {"Authorization": "[redacted]", "accept": "json"}'],
      // quotes that are part of the argument (a command for sh -c): up to the closing one
      ['sh -c x --token "my secret with spaces" --other', 'sh -c x --token [redacted] --other'],
      ["sh -c x --token='my secret' --next", 'sh -c x --token=[redacted] --next'],
      ['sh -c x API_KEY="a b c" y', 'sh -c x API_KEY=[redacted] y'],
      ['git clone https://SUPERSECRETTOKEN1@github.com/a/b', 'git clone https://[redacted]@github.com/a/b'],
      ['curl --header=Authorization: token abc123', 'curl --header=Authorization: token [redacted]'],
      [
        'x AIzaSyA1234567890abcdefghijklmnopqrstu AKIAIOSFODNN7EXAMPLE npm_abcdefghijklmnopqrstuvwxyz0123456789 glpat-abcdefghij1234567890',
        'x [redacted] [redacted] [redacted] [redacted]',
      ],
      ['x sk-proj-abcdefghij1234 xoxb-1234567890-abcdefghij github_pat_11ABCDEFG0123456789_abcdefghij', 'x [redacted] [redacted] [redacted]'],
      // a bearer token outside a header a pattern knows
      ['mcp-remote https://mcp.example.com/sse --header Bearer abcdefghijklmnop', 'mcp-remote https://mcp.example.com/sse --header Bearer [redacted]'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);

    // shapes the first rewrite showed in full and the old patterns had hidden (safety review, 21.11.2026)
    const kept: Array<[string, string]> = [
      ['curl -H Accept:json,Authorization:Basic dXNlcjpwYXNz https://x', 'curl -H Accept:json,Authorization:Basic [redacted] https://x'],
      ['x {Authorization: token abc123def}', 'x {Authorization: token [redacted]}'],
      ['x headers:Authorization:token abc123def', 'x headers:Authorization:token [redacted]'],
      ['x -H x-api-key : v123', 'x -H x-api-key : [redacted]'],
      ['sh -c curl -H x-api-key:"abc123" https://x', 'sh -c curl -H x-api-key:"[redacted]" https://x'],
      ['sh -c curl -H "x-api-key: abc 123" https://x', 'sh -c curl -H "x-api-key: [redacted]" https://x'],
      ["sh -c curl -H 'Authorization: Bearer abc def'", "sh -c curl -H 'Authorization: Bearer [redacted]'"],
      ['redis-cli -u redis://default:pa#ss@host:6379', 'redis-cli -u redis://[redacted]@host:6379'],
      ['psql postgres://u:p?w@h/db', 'psql postgres://[redacted]@h/db'],
      ['pip install -ihttps://user:tok@host/simple x', 'pip install -ihttps://[redacted]@host/simple x'],
      [`x ${'a'.repeat(40)}+db://u:pw@h`, `x ${'a'.repeat(40)}+db://[redacted]@h`],
      ['node --NO-auth secret-value', 'node --NO-auth secret-value'],
    ];
    for (const [cmd, shown] of kept) expect(redactSecrets(cmd), cmd).toBe(shown);

    // what only looks alike stays readable
    for (const cmd of [
      'npx -y @modelcontextprotocol/server-github@1.2.3 https://registry.npmjs.org/@scope/pkg',
      'docker run -p 8080:80 -v /data:/run/data image:latest localhost:3000',
      'node --inspect=127.0.0.1:9229 x.js PATH=/usr/bin:/bin',
      'claude --model claude-sonnet-5-5 --permission-mode acceptEdits',
      'x --token',
      'x --token= y',
      'env API_TOKEN= node server.js',
    ]) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('redacts the secrets the audit of 30.11.2026 found shown, one case per kind', () => {
    const cases: Array<[string, string]> = [
      // user and password in one value
      ['curl -u admin:GEHEIM1 https://x', 'curl -u admin:[redacted] https://x'],
      ['curl --user admin:GEHEIM1 https://x', 'curl --user admin:[redacted] https://x'],
      ['curl --user=admin:GEHEIM1 https://x', 'curl --user=admin:[redacted] https://x'],
      ['curl --proxy-user bob:GEHEIM1 https://x', 'curl --proxy-user bob:[redacted] https://x'],
      // names that were missing
      ['x --pass GEHEIM1', 'x --pass [redacted]'],
      ['x --db-pass GEHEIM1', 'x --db-pass [redacted]'],
      ['env DB_PASS=GEHEIM1 x', 'env DB_PASS=[redacted] x'],
      ['x --passphrase GEHEIM1', 'x --passphrase [redacted]'],
      ['env GPG_PASSPHRASE=GEHEIM1 x', 'env GPG_PASSPHRASE=[redacted] x'],
      ['curl --cookie sid=GEHEIM1 https://x', 'curl --cookie [redacted] https://x'],
      ['x --session GEHEIM1', 'x --session [redacted]'],
      ['env SESSION=GEHEIM1 x', 'env SESSION=[redacted] x'],
      ['x --jwt GEHEIM1', 'x --jwt [redacted]'],
      // headers
      ['curl -H Cookie: session=GEHEIM1 https://x', 'curl -H Cookie: [redacted] https://x'],
      ['curl -H Set-Cookie: id=GEHEIM1 https://x', 'curl -H Set-Cookie: [redacted] https://x'],
      // name and value behind another flag
      ['docker run --env=API_KEY=GEHEIM1 img', 'docker run --env=API_KEY=[redacted] img'],
      ['kubectl create secret generic s --from-literal=password=GEHEIM1', 'kubectl create secret generic s --from-literal=password=[redacted]'],
      // connection strings
      ['x "Server=db;User Id=sa;Password=GEHEIM1;"', 'x "Server=db;User Id=sa;Password=[redacted];"'],
      // flags of particular programs
      ['mysql -u root -pGEHEIM1 db', 'mysql -u root -p[redacted] db'],
      ['/usr/local/bin/mysqldump -pGEHEIM1 db', '/usr/local/bin/mysqldump -p[redacted] db'],
      ['sh -c "mysql -pGEHEIM1 db"', 'sh -c "mysql -p[redacted] db"'],
      ['docker login -u me -p GEHEIM1 registry.example.com', 'docker login -u me -p [redacted] registry.example.com'],
      ['sshpass -p GEHEIM1 ssh -p 2222 host', 'sshpass -p [redacted] ssh -p 2222 host'],
      ['sshpass -pGEHEIM1 ssh host', 'sshpass -p[redacted] ssh host'],
      ['redis-cli -h host -a GEHEIM1 ping', 'redis-cli -h host -a [redacted] ping'],
      ['sqlcmd -S srv -U sa -P GEHEIM1', 'sqlcmd -S srv -U sa -P [redacted]'],
      // -pass is a secret name of its own, so its whole value goes
      ['openssl enc -aes-256-cbc -pass pass:GEHEIM1 -in f', 'openssl enc -aes-256-cbc -pass [redacted] -in f'],
      ['openssl pkcs12 -passin pass:GEHEIM1 -passout pass:GEHEIM2', 'openssl pkcs12 -passin pass:[redacted] -passout pass:[redacted]'],
      ['htpasswd -b .htpasswd user GEHEIM1', 'htpasswd -b .htpasswd user [redacted]'],
      ['htpasswd -cbB .htpasswd user GEHEIM1', 'htpasswd -cbB .htpasswd user [redacted]'],
      ['htpasswd -nb user GEHEIM1', 'htpasswd -nb user [redacted]'],
      // formats
      ['x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX3ZhbHVl', 'x [redacted]'],
      ['x hf_abcdefghijklmnopqrstuvwxyz0123456789', 'x [redacted]'],
      // a secret in the path of a URL (maintainer decision 06.12.2026)
      ['npx mcp-remote https://mcp.example.com/api/mcp/s/aB3dE5gH7jK9mN1pQ3sT5v/sse', 'npx mcp-remote https://mcp.example.com/api/mcp/s/[redacted]/sse'],
      [
        'curl https://hooks.slack.example/services/T0ABC1234/B0DEF5678/aBcDeFgHiJkLmNoPqRsTuV12',
        'curl https://hooks.slack.example/services/T0ABC1234/B0DEF5678/[redacted]',
      ],
      ['x "https://h.example/a/aB3dE5gH7jK9mN1pQ3sT5v"', 'x "https://h.example/a/[redacted]"'],
      ['x https://h.example/aB3dE5gH7jK9mN1pQ3sT5v?x=1#y', 'x https://h.example/[redacted]?x=1#y'],
      // a value that starts with a dash
      ['x --token -aB3xY9zQ7wE5', 'x --token [redacted]'],
      ['x --api-key -GEHEIM1 --verbose', 'x --api-key [redacted] --verbose'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);

    // what only looks alike stays readable
    for (const cmd of [
      'mkdir -p some/dir',
      'ssh -p 2222 host',
      'docker run -p 8080:80 img',
      'docker run -u 1000:1000 img',
      'x --user root',
      'mysql -p db',
      'docker ps -a',
      'x --session-name main',
      'claude --session-id 0f3c9a7e',
      'curl --cookie-jar /tmp/c https://x',
      'x --pass-file /etc/x --passphrase-file /etc/y',
      'git clone https://github.com/some-org/some-repository-name',
      'curl https://api.example.com/v1/models/claude-sonnet-5-5',
      'curl https://discord.example/api/channels/123456789012345678901/messages',
      'curl https://example.com/files/mcp-server-2.1.0-darwin-arm64.tar.gz',
      'node server --auth-mode --verbose',
      'node server --auth-mode -v',
      'x --token --next-flag',
      'x --token -X POST',
      'openssl pkcs12 -passin env:MY_VAR -in f',
      'htpasswd -D .htpasswd user',
      'sh -c "htpasswd -c .htpasswd user && echo done"',
      'git push -u --force-with-lease=main:abc123 origin',
      'docker run --env=NODE_ENV=production img',
      'helm upgrade x --set=image.tag=1.2.3',
      'openssl s_client -connect host:443',
      'docker login -u me registry.example.com',
      'redis-cli -a',
    ]) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('redacts what the safety review of the first fix still found shown', () => {
    const cases: Array<[string, string]> = [
      // curl's short forms: -b is --cookie, -U is --proxy-user, -E is --cert FILE:PASSWORD
      ['curl -b sid=GEHEIM1 https://x', 'curl -b [redacted] https://x'],
      ['curl -U bob:GEHEIM1 https://x', 'curl -U bob:[redacted] https://x'],
      ['curl -uadmin:GEHEIM1 https://x', 'curl -uadmin:[redacted] https://x'],
      ['curl -E cert.pem:GEHEIM1 https://x', 'curl -E cert.pem:[redacted] https://x'],
      // a URL after --user keeps its form; its credentials go as in every URL
      ['x --user https://u:GEHEIM1@h', 'x --user https://[redacted]@h'],
      // htpasswd options that take a value are not the file, the user or the password
      ['htpasswd -bBC 10 .htpasswd user GEHEIM1', 'htpasswd -bBC 10 .htpasswd user [redacted]'],
      ['htpasswd -b -r 5 f user GEHEIM1', 'htpasswd -b -r 5 f user [redacted]'],
      ['htpasswd -bC10 f user GEHEIM1', 'htpasswd -bC10 f user [redacted]'],
      // a key inside a path segment, or a segment that ends in , ; ) & |
      [
        'curl https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage',
        'curl https://api.telegram.org/bot123456789:[redacted]/sendMessage',
      ],
      ['x https://h.example/aB3dE5gH7jK9mN1pQ3sT5v.json', 'x https://h.example/[redacted].json'],
      ['x https://h.example/aB3dE5gH7jK9mN1p~Q3sT5vW7', 'x https://h.example/[redacted]'],
      ['x --urls=https://a.example/aB3dE5gH7jK9mN1pQ3sT5v,https://b.example/x', 'x --urls=https://a.example/[redacted],https://b.example/x'],
      ["sh -c 'curl https://h.example/aB3dE5gH7jK9mN1pQ3sT5v;echo ok'", "sh -c 'curl https://h.example/[redacted];echo ok'"],
      // a value in quotes that are part of the argument (sh -c), up to its closing quote
      [`sh -c "mysql -p'GEH EIM1' db"`, 'sh -c "mysql -p[redacted] db"'],
      [`sh -c 'sshpass -p "GEH EIM1" ssh h'`, "sh -c 'sshpass -p [redacted] ssh h'"],
      // the quote before a name may open the command of sh -c, not the value: only this word goes
      ['x --env "API_KEY=GEH EIM1" y', 'x --env "API_KEY=[redacted] EIM1" y'],
      ['x "API_KEY=GEHEIM1" y', 'x "API_KEY=[redacted]" y'],
      ['x "Server=db;Password=GEH EIM1;"', 'x "Server=db;Password=[redacted];"'],
      ['x "Server=db;Password = GEHEIM1;"', 'x "Server=db;Password = [redacted];"'],
      // without a closing ";" a value ends at its first space: the command after it stays readable
      ['sh -c "cd /x;API_KEY=GEHEIM1 node server.js"', 'sh -c "cd /x;API_KEY=[redacted] node server.js"'],
      [`x "Server=db;Password='GEHEIM1';"`, 'x "Server=db;Password=[redacted];"'],
      // attached values and more tools
      ['docker login -pGEHEIM1 r', 'docker login -p[redacted] r'],
      ['docker login -p=GEHEIM1 r', 'docker login -p=[redacted] r'],
      ['sqlcmd -S s -U sa -PGEHEIM1', 'sqlcmd -S s -U sa -P[redacted]'],
      ['mysqlimport -pGEHEIM1 db f', 'mysqlimport -p[redacted] db f'],
      ['mariadb-admin -pGEHEIM1 status', 'mariadb-admin -p[redacted] status'],
      // an encrypted JWT has five parts
      ['x eyJhbGciOiJSU0EifQ.ZW5jcnlwdGVka2V5.aXY.Y2lwaGVydGV4dA.dGFn', 'x [redacted]'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);

    // what only looks alike stays readable
    for (const cmd of [
      'x --auth --allowedTools Bash',
      'x --auth-mode -Dfoo=bar',
      'x --auth-mode -Xmx2g',
      'tmux attach -t session:1',
      'docker exec -u www-data:www-data c',
      'rsync -u host:/remote/path /local',
      'curl -u admin: https://x',
      'curl -u admin https://x',
      'podman run --user 1000:1000 img',
      'x --user --proxy=host:8080 y',
      'x "Server=db;Database=my app;Encrypt=true;"',
      'x https://h.example/files/report_2024_final_version.pdf',
    ]) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('redacts what the second safety review found shown, and keeps the commands of shells readable', () => {
    const cases: Array<[string, string]> = [
      // a word that ends a shell command can carry the secret, and ";" inside a quoted argument ends nothing
      ['sh -c "mysql -pGEHEIM1; echo done"', 'sh -c "mysql -p[redacted]; echo done"'],
      ['sh -c "sshpass -pGEHEIM1; echo"', 'sh -c "sshpass -p[redacted]; echo"'],
      ['sh -c "htpasswd -nb user GEHEIM1; echo"', 'sh -c "htpasswd -nb user [redacted]; echo"'],
      ['sh -c "curl -b sid=GEHEIM1; echo"', 'sh -c "curl -b [redacted]; echo"'],
      [
        'curl -H "Content-Type: application/json; charset=utf-8" -u admin:GEHEIM1 https://x',
        'curl -H "Content-Type: application/json; charset=utf-8" -u admin:[redacted] https://x',
      ],
      ['mysql -e "USE db; SELECT 1" -pGEHEIM1', 'mysql -e "USE db; SELECT 1" -p[redacted]'],
      ['sqlcmd -S s -U sa -Q "USE db; SELECT 1" -P GEHEIM1', 'sqlcmd -S s -U sa -Q "USE db; SELECT 1" -P [redacted]'],
      // random keys with - and _, and UUIDs, which are the secret in some URLs (n8n, healthchecks)
      ['curl https://h.example/hook/aB3dE5gH-7jK9mN1p-Q3sT5vW7xY9z', 'curl https://h.example/hook/[redacted]'],
      [
        'curl https://api.telegram.org/bot123456789:AAH-dqTcvCH1vGW_JxfSeof-As0K5PALDsaw/sendMessage',
        'curl https://api.telegram.org/bot123456789:[redacted]/sendMessage',
      ],
      ['npx mcp-remote https://n8n.example.com/mcp/550e8400-e29b-41d4-a716-446655440000/sse', 'npx mcp-remote https://n8n.example.com/mcp/[redacted]/sse'],
      ['curl https://hc-ping.com/7c9e6679-7425-40de-944b-e07fc1f90ae7', 'curl https://hc-ping.com/[redacted]'],
      // programs behind $( ( and a backtick
      ['sh -c "x=$(curl -u admin:GEHEIM1 https://x)"', 'sh -c "x=$(curl -u admin:[redacted] https://x)"'],
      ['sh -c "(curl -u admin:GEHEIM1 https://x)"', 'sh -c "(curl -u admin:[redacted] https://x)"'],
      ['sh -c "`mysql -pGEHEIM1 db`"', 'sh -c "`mysql -p[redacted] db`"'],
      // htpasswd -2 and -5 take no value, -r does
      ['htpasswd -b -5 f user GEHEIM1', 'htpasswd -b -5 f user [redacted]'],
      ['htpasswd -b -r 5000 -5 f user GEHEIM1', 'htpasswd -b -r 5000 -5 f user [redacted]'],
      // curl: bundled short flags, the long forms of -E, two secrets in one line
      ['curl -su admin:GEHEIM1 https://x', 'curl -su admin:[redacted] https://x'],
      ['curl -fsSLu admin:GEHEIM1 https://x', 'curl -fsSLu admin:[redacted] https://x'],
      ['curl --cert client.pem:GEHEIM1 https://x', 'curl --cert client.pem:[redacted] https://x'],
      ['curl --cert=client.pem:GEHEIM1 https://x', 'curl --cert=client.pem:[redacted] https://x'],
      ['curl --proxy-cert c.pem:GEHEIM1 https://x', 'curl --proxy-cert c.pem:[redacted] https://x'],
      ['curl -u admin:GEHEIM1 -b sid=GEHEIM2 https://x', 'curl -u admin:[redacted] -b [redacted] https://x'],
      ['sshpass -vp GEHEIM1 ssh h', 'sshpass -vp [redacted] ssh h'],
      ['mysqlbinlog -pGEHEIM1 binlog.000001', 'mysqlbinlog -p[redacted] binlog.000001'],
      // the closing quote of the sh -c line stays
      ['sh -c "sshpass -pGEHEIM1"', 'sh -c "sshpass -p[redacted]"'],
      ['x "Server=db;Password=GEH EIM1;Encrypt=true;"', 'x "Server=db;Password=[redacted];Encrypt=true;"'],
      // values that only start like a flag
      ['x --token --Secret123', 'x --token [redacted]'],
      ['x --token -Dk9fa83kd93', 'x --token [redacted]'],
      ['x --api-key -Xyz123abc', 'x --api-key [redacted]'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);

    // what only looks alike stays readable: the command a shell runs after a secret, a program after
    // a pipe, and names made of words
    const shells: Array<[string, string]> = [
      ['sh -c "GITHUB_TOKEN=GEHEIM1 npx -y @modelcontextprotocol/server-github"', 'sh -c "GITHUB_TOKEN=[redacted] npx -y @modelcontextprotocol/server-github"'],
      ["sh -c 'API_KEY=GEHEIM1 node /srv/mcp/server.js --port 3000'", "sh -c 'API_KEY=[redacted] node /srv/mcp/server.js --port 3000'"],
      [
        'sh -c "cd /x; API_KEY=GEHEIM1 npx -y @modelcontextprotocol/server-github; wait"',
        'sh -c "cd /x; API_KEY=[redacted] npx -y @modelcontextprotocol/server-github; wait"',
      ],
      [
        'bash -lc "export X=1; TOKEN=GEHEIM1 node server.js 2>&1 | tee log; exec bash"',
        'bash -lc "export X=1; TOKEN=[redacted] node server.js 2>&1 | tee log; exec bash"',
      ],
    ];
    for (const [cmd, shown] of shells) expect(redactSecrets(cmd), cmd).toBe(shown);
    for (const cmd of [
      'curl https://h.example/files/report_2024_final_version.pdf',
      'npx https://github.com/org/mcp-server-v2-0-final-release',
      "x 'API_KEY='",
      'x --allowedTools Bash --token -Dname=value',
      'java -Xmx2g -Xms512m -XX:+UseG1GC -jar x.jar --auth-mode -Xmx2g',
      'x --auth-mode -XX:+UseG1GC',
      'curl --cert-type=ENG:pkcs11 https://x',
      'curl -LO https://example.com/releases/download/tool-v123-linux-x64-musl-static',
      'sh -c "mysql -e \'SELECT 1\' db"',
    ]) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('redacts what the third safety review found shown: arguments as ps prints them, nested quotes, flag-like values', () => {
    const cases: Array<[string, string]> = [
      // the program's own arguments, as ps prints them without the quotes the shell removed: a ";" in
      // them ends nothing
      [
        'curl -H Content-Type: application/json; charset=utf-8 -u admin:GEHEIM1 https://x',
        'curl -H Content-Type: application/json; charset=utf-8 -u admin:[redacted] https://x',
      ],
      ['curl -A Mozilla/5.0 (X11; Linux x86_64) -u admin:GEHEIM1 https://x', 'curl -A Mozilla/5.0 (X11; Linux x86_64) -u admin:[redacted] https://x'],
      ['mysql -e USE db; SELECT 1 -pGEHEIM1', 'mysql -e USE db; SELECT 1 -p[redacted]'],
      ['sqlcmd -S s -U sa -Q USE db; SELECT 1 -P GEHEIM1', 'sqlcmd -S s -U sa -Q USE db; SELECT 1 -P [redacted]'],
      // a quote inside the quoted shell line: its ";" ends nothing either
      [
        `/bin/zsh -c source /x/snap.sh && eval 'curl -H "Content-Type: application/json; charset=utf-8" -u admin:GEHEIM1 https://x' < /dev/null`,
        `/bin/zsh -c source /x/snap.sh && eval 'curl -H "Content-Type: application/json; charset=utf-8" -u admin:[redacted] https://x' < /dev/null`,
      ],
      [`sh -c "mysql -e 'USE db; SELECT 1' -pGEHEIM1"`, `sh -c "mysql -e 'USE db; SELECT 1' -p[redacted]"`],
      [`bash -lc 'curl -H "Accept: a; b" -u admin:GEHEIM1 https://x'`, `bash -lc 'curl -H "Accept: a; b" -u admin:[redacted] https://x'`],
      [`eval 'sqlcmd -S s -U sa -Q "USE db; SELECT 1" -P GEHEIM1'`, `eval 'sqlcmd -S s -U sa -Q "USE db; SELECT 1" -P [redacted]'`],
      [`eval 'curl -H "mysql a; b" -u admin:GEHEIM1 https://x'`, `eval 'curl -H "mysql a; b" -u admin:[redacted] https://x'`],
      [`eval 'htpasswd -n u "curl a; b" -u admin:GEHEIM1'`, `eval 'htpasswd -n u "curl a; b" -u admin:[redacted]'`],
      // a password flag of a program always takes the next word, even one that looks like a flag
      ['sshpass -p -geheim1 ssh h', 'sshpass -p [redacted] ssh h'],
      ['docker login -u me -p -geheim1 r', 'docker login -u me -p [redacted] r'],
      ['redis-cli -a -geheim1 ping', 'redis-cli -a [redacted] ping'],
      ['sqlcmd -S s -U sa -P -geheim1', 'sqlcmd -S s -U sa -P [redacted]'],
      ['curl -b -v https://x', 'curl -b [redacted] https://x'],
      // a value that opens its own quote, inside another one: up to its closing quote
      [`eval 'API_KEY="GEH EIM1" node server.js'`, `eval 'API_KEY=[redacted] node server.js'`],
      [`sh -c "TOKEN='GEH EIM1' node server.js"`, 'sh -c "TOKEN=[redacted] node server.js"'],
      // the same quote again closes the line's, it opens no value: the command stays
      ['sh -c "API_KEY="GEHEIM1 node server.js"', 'sh -c "API_KEY=[redacted] node server.js"'],
      // a program name as an argument does not end the rules of the program it is passed to
      ['curl -T /usr/bin/mysql -u admin:GEHEIM1 ftp://x', 'curl -T /usr/bin/mysql -u admin:[redacted] ftp://x'],
      ['curl -o mysql -u admin:GEHEIM1 https://x', 'curl -o mysql -u admin:[redacted] https://x'],
      ['curl https://h.example/dl/htpasswd -u admin:GEHEIM1', 'curl https://h.example/dl/htpasswd -u admin:[redacted]'],
      ['htpasswd -nb docker GEHEIM1', 'htpasswd -nb docker [redacted]'],
      // a program glued to the separator before it
      ['sh -c "cd /x;mysql -pGEHEIM1 db"', 'sh -c "cd /x;mysql -p[redacted] db"'],
      ['sh -c "true&&mysql -pGEHEIM1 db"', 'sh -c "true&&mysql -p[redacted] db"'],
      ['sh -c "echo|mysql -pGEHEIM1 db"', 'sh -c "echo|mysql -p[redacted] db"'],
      ['sh -c "true||sshpass -p GEHEIM1 ssh h"', 'sh -c "true||sshpass -p [redacted] ssh h"'],
      // what closes the shell line after a value stays, in any order
      ['sh -c "x=$(mysql -pGEHEIM1)"', 'sh -c "x=$(mysql -p[redacted])"'],
      ['sh -c "x=`mysql -pGEHEIM1`"', 'sh -c "x=`mysql -p[redacted]`"'],
      ['sh -c "mysql -pGEHEIM1;"', 'sh -c "mysql -p[redacted];"'],
      // a value in its own quotes keeps the words after it
      ['mysql -p"GEHEIM1" -h db -e "SELECT 1"', 'mysql -p[redacted] -h db -e "SELECT 1"'],
      // a key part of six letters and digits
      ['curl https://h.example/report-ab12cd-final-version', 'curl https://h.example/[redacted]'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);

    // a part of five is a word, not a key
    for (const cmd of ['curl https://h.example/report-ab12c-final-version']) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('keeps program password rules past escaped shell quotes, and keeps htpasswd and docker login on their own names', () => {
    const cases: Array<[string, string]> = [
      // '\'' is one quote in the command inside the line: a ";" in a string after it ends nothing
      [
        String.raw`eval 'curl -d '\''{"query": "SELECT 1; SELECT 2"}'\'' -u admin:GEHEIM1 https://x'`,
        String.raw`eval 'curl -d '\''{"query": "SELECT 1; SELECT 2"}'\'' -u admin:[redacted] https://x'`,
      ],
      [String.raw`eval 'curl -H '\''X: a; b'\'' -u admin:GEHEIM1 https://x'`, String.raw`eval 'curl -H '\''X: a; b'\'' -u admin:[redacted] https://x'`],
      [String.raw`eval 'mysql -e '\''SELECT "a | b"'\'' -pGEHEIM1'`, String.raw`eval 'mysql -e '\''SELECT "a | b"'\'' -p[redacted]'`],
      [String.raw`eval 'curl -d don'\''t -H "Accept: a; b" -u admin:GEHEIM1 https://x'`, String.raw`eval 'curl -d don'\''t -H "Accept: a; b" -u admin:[redacted] https://x'`],
      // \" inside a quoted string of the command, and in a line in double quotes
      [String.raw`bash -lc 'curl -d "{\"q\": \"a; b\"}" -u admin:GEHEIM1 https://x'`, String.raw`bash -lc 'curl -d "{\"q\": \"a; b\"}" -u admin:[redacted] https://x'`],
      [String.raw`eval "curl -H \"Accept: a; b\" -u admin:GEHEIM1 https://x"`, String.raw`eval "curl -H \"Accept: a; b\" -u admin:[redacted] https://x"`],
      [String.raw`eval "curl -d a\; -u admin:GEHEIM1 https://x"`, String.raw`eval "curl -d a\; -u admin:[redacted] https://x"`],
      [String.raw`eval 'curl -d a\ "x; y" -u admin:GEHEIM1 https://x'`, String.raw`eval 'curl -d a\ "x; y" -u admin:[redacted] https://x'`],
      // the quotes of a value that spans several words count too
      [String.raw`sh -c "curl -b 'k=a b'\"c d; e\" -u admin:GEHEIM1 https://x"`, String.raw`sh -c "curl -b [redacted] d; e\" -u admin:[redacted] https://x"`],
      // htpasswd: a file named htpasswd, and what stands before its options is not its
      ['htpasswd -bc /etc/nginx/htpasswd admin GEHEIM1', 'htpasswd -bc /etc/nginx/htpasswd admin [redacted]'],
      ['htpasswd -bc htpasswd admin GEHEIM1', 'htpasswd -bc htpasswd admin [redacted]'],
      ['docker run --rm --entrypoint htpasswd httpd:2 -Bbn testuser GEHEIM1', 'docker run --rm --entrypoint htpasswd httpd:2 -Bbn testuser [redacted]'],
      // a listed name as an argument keeps the rules of its own program where they are
      ['docker login -u docker -p GEHEIM1 r', 'docker login -u docker -p [redacted] r'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
  });

  it('keeps program password rules past escaped quotes and $-quotes, and lets htpasswd see every word', () => {
    const cases: Array<[string, string]> = [
      // a quote of the other kind earlier in the line, escaped as the shell escapes it
      [
        String.raw`eval 'grep -n "don'\''t" f && curl -H "Accept: a; b" -u admin:GEHEIM1 https://x'`,
        String.raw`eval 'grep -n "don'\''t" f && curl -H "Accept: a; b" -u admin:[redacted] https://x'`,
      ],
      [
        String.raw`eval "git commit -m \"don't\" && curl -H 'Content-Type: application/json; charset=utf-8' -u admin:GEHEIM1 https://x"`,
        String.raw`eval "git commit -m \"don't\" && curl -H 'Content-Type: application/json; charset=utf-8' -u admin:[redacted] https://x"`,
      ],
      [String.raw`eval "echo \"it's\" && mysql -e 'SELECT 1; SELECT 2' -pGEHEIM1"`, String.raw`eval "echo \"it's\" && mysql -e 'SELECT 1; SELECT 2' -p[redacted]"`],
      [String.raw`eval "echo 'a\"b' && curl -H 'X: a; b' -u admin:GEHEIM1 x"`, String.raw`eval "echo 'a\"b' && curl -H 'X: a; b' -u admin:[redacted] x"`],
      [String.raw`eval 'curl -H "it'\''s; a" -u admin:GEHEIM1 x'`, String.raw`eval 'curl -H "it'\''s; a" -u admin:[redacted] x'`],
      // $'…' takes \' as a quote inside it, in the line and in the command it holds
      [String.raw`bash -c eval $'curl -H \'X: a; b\' -u admin:GEHEIM1 https://x'`, String.raw`bash -c eval $'curl -H \'X: a; b\' -u admin:[redacted] https://x'`],
      [String.raw`eval 'curl -H $'\''X: it\'\''s; b'\'' -u admin:GEHEIM1 x'`, String.raw`eval 'curl -H $'\''X: it\'\''s; b'\'' -u admin:[redacted] x'`],
      // the quotes of every word a value took count, not only the last one's
      [`eval 'curl -b "k=a b" -H "X: a; b" -u admin:GEHEIM1 x'`, `eval 'curl -b [redacted] -H "X: a; b" -u admin:[redacted] x'`],
      // htpasswd sees the words another program's rules took: curl's -b is also htpasswd's
      ['bash -lc curl -fsSL https://x/setup.sh | bash; htpasswd -cb /etc/nginx/.htpasswd admin GEHEIM1', 'bash -lc curl -fsSL https://x/setup.sh | bash; htpasswd -cb [redacted] admin [redacted]'],
      ['bash -lc curl -s https://x/u | htpasswd -nb user GEHEIM1', 'bash -lc curl -s https://x/u | htpasswd -nb [redacted] [redacted]'],
      ['bash -lc curl -s https://x && htpasswd -c -b /etc/f admin GEHEIM1', 'bash -lc curl -s https://x && htpasswd -c -b [redacted] admin [redacted]'],
      // after its file, a word that starts with a dash is the password: htpasswd reads no options there
      ['htpasswd -b /etc/f admin -GEHEIM1x', 'htpasswd -b /etc/f admin [redacted]'],
      ['htpasswd -nb user -GEHEIM1x', 'htpasswd -nb user [redacted]'],
      // a word named htpasswd starts its own count beside the one running: a file, or htpasswd itself
      // (the count the file started takes -bc as its password: hidden too)
      ['bash -lc cat /etc/nginx/htpasswd && git checkout -b feat; htpasswd -bc /etc/f admin GEHEIM1', 'bash -lc cat /etc/nginx/htpasswd && git checkout -b feat; htpasswd [redacted] /etc/f admin [redacted]'],
      // a quoted file with a space is one word for htpasswd, and a quoted password goes to its closing quote
      [`sh -c 'htpasswd -b "/srv/my site/f" admin GEHEIM1'`, `sh -c 'htpasswd -b "/srv/my site/f" admin [redacted]'`],
      [`sh -c 'htpasswd -nb user "GEH EIM1"'`, `sh -c 'htpasswd -nb user [redacted]'`],
      ['htpasswd -b "f" admin GEHEIM1', 'htpasswd -b "f" admin [redacted]'],
      // one word gives one value: the second program with a -p rule keeps its own
      ['bash -lc docker login -u u r && mysql -uroot -pGEHEIM1 db -pGEHEIM2', 'bash -lc docker login -u u r && mysql -uroot -p[redacted] db -p[redacted]'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
  });

  it('redacts a query parameter behind a variable that holds a URL, and a query value up to its end', () => {
    // a name that is not secret gives back only itself: its value can hold a URL with a token in it
    const cases: Array<[string, string]> = [
      ['sh -c "API_URL=https://api.example.com/v1?token=GEHEIM1 node app.js"', 'sh -c "API_URL=https://api.example.com/v1?token=[redacted] node app.js"'],
      ["sh -c 'MCP_URL=https://h.example/sse?api_key=GEHEIM1 npx mcp-remote'", "sh -c 'MCP_URL=https://h.example/sse?api_key=[redacted] npx mcp-remote'"],
      ['sh -c "cd /app;URL=https://h.example/x?api_key=GEHEIM1 node app"', 'sh -c "cd /app;URL=https://h.example/x?api_key=[redacted] node app"'],
      ['x "Server=db;Data=a=b;Password=GEHEIM1;"', 'x "Server=db;Data=a=b;Password=[redacted];"'],
      // a ";" in a query value is part of it, as main read it
      ['curl https://h.example/x?token=abc;GEHEIM1', 'curl https://h.example/x?token=[redacted]'],
      ['curl https://h.example/x?a=1&token=abc;GEHEIM1', 'curl https://h.example/x?a=1&token=[redacted]'],
      ['curl https://h.example/x?token=abc;password=GEHEIM1', 'curl https://h.example/x?token=[redacted]'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    for (const cmd of ['x "Server=db;Database=app;Encrypt=true;"', 'curl https://h.example/x?page=2&sort=name']) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('redacts the password flags of a listed program up to the end of the line, past ; && and |', () => {
    // Where a command ends could not be told reliably, and every wrong end showed a password: the
    // flag of a later command is redacted instead (maintainer decision, 06.12.2026)
    const cases: Array<[string, string]> = [
      ['sh -c "curl -b sid=GEHEIM1; ssh -b 10.0.0.1 host"', 'sh -c "curl -b [redacted]; ssh -b [redacted] host"'],
      [`sh -c "curl -H 'a; b' -u admin:GEHEIM1; ssh -b 10.0.0.1 h"`, `sh -c "curl -H 'a; b' -u admin:[redacted]; ssh -b [redacted] h"`],
      [String.raw`eval 'curl -H '\''X: a'\'' -b sid; ssh -b 10.0.0.1 h'`, String.raw`eval 'curl -H '\''X: a'\'' -b [redacted]; ssh -b [redacted] h'`],
      ['sh -c "curl -s x" ; git checkout -b feat1', 'sh -c "curl -s x" ; git checkout -b [redacted]'],
      ['bash -lc curl -s x && docker run -u 1000:1000 img', 'bash -lc curl -s x && docker run -u 1000:[redacted] img'],
      ['sh -c "mysql db && ssh -p2222 host"', 'sh -c "mysql db && ssh -p[redacted] host"'],
      ['sh -c "mysql db | ssh -p2222 host"', 'sh -c "mysql db | ssh -p[redacted] host"'],
      // a password flag of a program that ran before is still taken once: the one after it stays
      ['sh -c "mysql -pGEHEIM1 db; ssh -p2222 host"', 'sh -c "mysql -p[redacted] db; ssh -p2222 host"'],
      ['sshpass -p GEHEIM1 ssh -p 2222 h', 'sshpass -p [redacted] ssh -p 2222 h'],
    ];
    for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);

    // without a listed program nothing changes
    for (const cmd of ['sh -c "cd /x; ssh -b 10.0.0.1 -p2222 host"', 'bash -lc git checkout -b feat1 && docker run -u 1000:1000 img']) {
      expect(redactSecrets(cmd), cmd).toBe(cmd);
    }
  });

  it('takes milliseconds for a command line of 100,000 characters, not seconds per scan', async () => {
    // One argument of 50,000 letters held every scan for 2.7 s: the patterns started anew at each
    // character (external audit, 21.11.2026). macOS allows command lines of 1 MB.
    const n = 100_000;
    const hostile = [
      ' ' + 'a'.repeat(n),
      ' ' + 'token'.repeat(n / 5),
      ' ' + 'x-'.repeat(n / 2),
      ' --' + 'a-'.repeat(n / 2),
      ' ' + 'a://b:'.repeat(n / 6),
      ' "token":"' + 'x'.repeat(n),
      ' ?' + 'token=a&'.repeat(n / 8),
      ' --token "a'.repeat(n / 11),
      ' ' + 'sk-'.repeat(n / 3),
      ' "token:a'.repeat(n / 9),
      ' token:"a'.repeat(n / 9),
      ' ' + 'token:a,'.repeat(n / 8),
      ' x://' + 'a:'.repeat(n / 2),
      ' ' + '-eyJ'.repeat(n / 4),
      ' ' + 'eyJa.'.repeat(n / 5),
      ' ' + 'hf_'.repeat(n / 3),
      ' x://' + 'a/'.repeat(n / 2),
      ' ' + 'a://b/'.repeat(n / 6),
      ' ' + 'a://' + 'a1'.repeat(n / 2),
      ' ;' + 'password=a;'.repeat(n / 11),
      ' --env=' + 'API_KEY='.repeat(n / 8),
      ' mysql' + ' -pa'.repeat(n / 4),
      ' sshpass' + ' -p'.repeat(n / 3),
      ' htpasswd' + ' -b'.repeat(n / 3),
      ' openssl' + ' pass:a'.repeat(n / 7),
      ' ' + 'mysql '.repeat(n / 6),
      ' --token' + ' -a'.repeat(n / 3),
      ' ;password=' + 'a '.repeat(n / 2),
      ' ' + ";password='a".repeat(n / 12),
      ' ' + ';password = a'.repeat(n / 13),
      ' curl' + ' -u'.repeat(n / 3),
      ' curl' + ' -ua:'.repeat(n / 5),
      ' https://h/' + 'a1-'.repeat(n / 3),
      ' https://h/' + 'a1b2c3d4e5f6g7h8~'.repeat(n / 17),
      ' ' + '"API_KEY="a'.repeat(n / 11),
      ' eyJa' + '.'.repeat(n),
      ' htpasswd -b' + ' -C'.repeat(n / 3),
      ' ;password=a' + '; b'.repeat(n / 3),
      ' curl' + ' -su'.repeat(n / 4),
      ' https://h/' + 'abc123-'.repeat(n / 7),
      ' ' + '$(curl'.repeat(n / 6),
      ' htpasswd -b' + ' -5'.repeat(n / 3),
      ' "a=' + 'a='.repeat(n / 2),
      ' ?a=' + 'a;'.repeat(n / 2),
      ' mysql -p' + ';'.repeat(n) + 'x',
      ' curl -u a:' + ')'.repeat(n) + 'x',
      ' htpasswd -nb u ' + '`'.repeat(n) + 'x',
      ' sh -c "curl' + ` -H "a;`.repeat(n / 6),
      ' ' + 'curl -o mysql '.repeat(n / 14),
      ' ' + 'htpasswd x '.repeat(n / 11),
      " eval 'curl " + String.raw`'\''a; `.repeat(n / 8),
      ' eval "curl ' + '\\'.repeat(n),
    ];
    // the fastest of three runs: a quadratic case is slow every time, a pause of the machine under
    // the load of the whole suite is not (maintainer decision, 06.12.2026)
    for (const cmd of hostile) {
      let fastest = Infinity;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        redactSecrets(cmd);
        fastest = Math.min(fastest, performance.now() - started);
      }
      expect(fastest, cmd.slice(0, 12)).toBeLessThan(250);
    }

    // the whole scan, with such a line on an agent, an MCP server and a process nobody lists
    const { monitor } = setup([
      agent(100, REPO, { cmd: `claude -p ${'a'.repeat(n)}` }),
      mcp(101, 100, { cmd: `node /x/node_modules/.bin/some-mcp-server ${'token'.repeat(n / 5)}` }),
      { pid: 300, ppid: 1, name: 'python3', cmd: `python3 -c ${'x-'.repeat(n / 2)}`, etime: '10:00' },
    ]);
    const started = performance.now();
    const list = await monitor.scan(1_000);
    expect(performance.now() - started).toBeLessThan(500);
    expect(list.map((p) => p.pid).sort()).toEqual([100, 101]);
  });

  it('redacts before it shortens: a secret cut at the edge of the line stays hidden', async () => {
    // Shortened first, a URL lost its "@" and a token its length, and neither was recognized any
    // more: the visible part of the password or token was shown (external audit, 21.11.2026)
    const { monitor } = setup([
      mcp(70, 69, { cmd: `node mcp-proxy ${'a'.repeat(60)} https://u:hunter2hunter2hunter2@host.example/x` }),
      agent(80, REPO, { cmd: `claude ${'x'.repeat(60)} ghp_abcdefghijklmnopqrstuvwxyz` }),
    ]);
    const list = await monitor.scan(Date.now());
    const text = list.map((p) => p.cmd).join('\n');
    expect(list).toHaveLength(2);
    expect(text).not.toMatch(/hunter|ghp_a/);
  });
});

describe('readable command lines', () => {
  it('shows the script of a .bin wrapper, Claude Code with its model, and cuts long lines at 100 characters', () => {
    expect(formatReadableCmd('node', 'node /x/node_modules/.bin/some-mcp-server --port 3000')).toBe('node .bin/some-mcp-server');
    expect(formatReadableCmd('node', 'node /usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js --model claude-sonnet-5-5')).toBe(
      'claude-code (claude-sonnet-5-5)',
    );
    const long = `python3 /srv/tools/worker.py ${'a'.repeat(120)}`;
    expect(formatReadableCmd('python3', long)).toBe(`${long.slice(0, 97)}...`);
    expect(formatReadableCmd('python3', 'python3 /srv/tools/worker.py')).toBe('python3 /srv/tools/worker.py');
  });
});

describe('working directories', () => {
  it('shortens the home directory to ~, but not a directory whose name only starts like it', async () => {
    // /Users/x-backup/repo was shown as ~-backup/repo (external audit, 21.11.2026)
    const home = os.homedir();
    const { monitor } = setup([agent(100, `${home}/projects/app`), agent(200, `${home}-backup/repo`), agent(300, home)]);
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p.cwd]));
    expect(byPid.get(100)).toBe('~/projects/app');
    expect(byPid.get(200)).toBe(`${home}-backup/repo`);
    expect(byPid.get(300)).toBe('~');
  });

  describe('with a home directory from the environment', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('compares the home directory without a trailing slash', async () => {
      vi.stubEnv('HOME', '/Users/example/');
      expect(homeDirectory()).toBe('/Users/example');
      const { monitor } = setup([agent(100, '/Users/example/projects/app'), agent(200, '/Users/example')]);
      const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p.cwd]));
      expect(byPid.get(100)).toBe('~/projects/app');
      expect(byPid.get(200)).toBe('~');
    });

    it('never shortens a path when the home directory is the root directory', async () => {
      vi.stubEnv('HOME', '/');
      const { monitor } = setup([agent(100, '/work/app')]);
      const [proc] = await monitor.scan(1_000);
      expect(proc.cwd).toBe('/work/app');
    });
  });
});

describe('memory', () => {
  it('marks RSS as approximate, alone and in a sum with a footprint', () => {
    expect(formatMemory(263, false)).toBe('263.0 MB');
    expect(formatMemory(12.34, true)).toBe('~12.3 MB');
    expect(formatMemory(12.6, false, 0)).toBe('13 MB');
    const footprint = { memoryMb: 200, memorySource: 'footprint' as const };
    const rss = { memoryMb: 50, memorySource: 'rss' as const };
    expect(sumMemory([footprint, footprint])).toBe('400 MB');
    expect(sumMemory([footprint, rss])).toBe('~250 MB');
    expect(sumMemory([])).toBe('0 MB');
  });

  // RSS was wrong both ways: an idle MCP server showed 12 KB RSS and 24 MB footprint, a Claude
  // session 486 MB RSS and 263 MB footprint (measured on 20.11.2026)
  function withReader(reader: (pids: number[]) => Promise<Map<number, number>>) {
    const procs = [agent(100, REPO, { cpu: 1, rssKb: 486_000 }), mcp(101, 100, { rssKb: 12 })];
    const calls: number[][] = [];
    const monitor = new ProcessMonitor({
      rootDir: REPO,
      selfPid: 999_999,
      processLister: async () => procs,
      memoryReader: async (pids) => {
        calls.push([...pids].sort((a, b) => a - b));
        return reader(pids);
      },
    });
    return { monitor, calls, procs };
  }
  const MB = 1024 * 1024;

  it('shows the physical footprint, and RSS marked as approximate where it cannot be read', async () => {
    const { monitor } = withReader(async () => new Map([[100, 263 * MB]]));
    const byPid = new Map((await monitor.scan(1_000)).map((p) => [p.pid, p]));
    expect(byPid.get(100)).toMatchObject({ memoryMb: 263, memorySource: 'footprint' });
    // 12 KB RSS: shown, but not as the footprint
    expect(byPid.get(101)).toMatchObject({ memoryMb: 0, memorySource: 'rss' });
  });

  it('reads the footprint at most every 15 seconds, and forgets the value of a PID that left the list', async () => {
    const { monitor, calls, procs } = withReader(async (pids) => new Map(pids.map((pid) => [pid, 50 * MB])));
    const t0 = 1_000_000;
    await monitor.scan(t0);
    await monitor.scan(t0 + 2_000);
    await monitor.scan(t0 + MEMORY_READ_INTERVAL_MS - 1);
    expect(calls).toEqual([[100, 101]]);

    // 101 exits and a new MCP server gets the same PID before the next read
    const gone = procs.splice(1, 1)[0];
    await monitor.scan(t0 + MEMORY_READ_INTERVAL_MS - 500);
    procs.push({ ...gone, cmd: 'node /x/node_modules/.bin/mcp-server-time', rssKb: 20_480, etime: '00:01' });
    const reused = (await monitor.scan(t0 + MEMORY_READ_INTERVAL_MS - 200)).find((p) => p.pid === 101)!;
    expect(reused).toMatchObject({ memoryMb: 20, memorySource: 'rss' });

    await monitor.scan(t0 + MEMORY_READ_INTERVAL_MS);
    expect(calls).toHaveLength(2);
  });

  it('drops the footprint of a PID that now names a younger process, unless it was read in that scan', async () => {
    const { monitor, procs } = withReader(async (pids) => new Map(pids.map((pid) => [pid, 50 * MB])));
    const t0 = 1_000_000;
    await monitor.scan(t0);
    // between two reads: the value belonged to the process that had the PID before
    procs[1] = { ...procs[1], etime: '00:01' };
    const between = (await monitor.scan(t0 + 2_000)).find((p) => p.pid === 101)!;
    expect(between).toMatchObject({ memorySource: 'rss', memoryMb: 0 });
    // read in the same scan: the value is the new process's own
    procs[0] = { ...procs[0], etime: '00:02' };
    const read = (await monitor.scan(t0 + MEMORY_READ_INTERVAL_MS)).find((p) => p.pid === 100)!;
    expect(read).toMatchObject({ memorySource: 'footprint', memoryMb: 50 });
  });

  it('falls back to RSS for good when the system has no footprint tool, and for one read on any other failure', async () => {
    let failure: NodeJS.ErrnoException | null = Object.assign(new Error('spawn footprint ENOENT'), { code: 'ENOENT' });
    const { monitor, calls } = withReader(async () => {
      if (failure) throw failure;
      return new Map([[100, 263 * MB]]);
    });
    const [first] = await monitor.scan(1_000);
    expect(first.memorySource).toBe('rss');
    failure = null;
    await monitor.scan(1_000 + MEMORY_READ_INTERVAL_MS);
    expect(calls).toHaveLength(1);

    const flaky = withReader(async () => {
      if (failure) throw failure;
      return new Map([[100, 263 * MB]]);
    });
    failure = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
    expect((await flaky.monitor.scan(1_000))[0].memorySource).toBe('rss');
    failure = null;
    expect((await flaky.monitor.scan(1_000 + MEMORY_READ_INTERVAL_MS))[0]).toMatchObject({ memorySource: 'footprint', memoryMb: 263 });
  });

  it('never inspects the memory of a PID from a custom process table', async () => {
    // tests and the demo make PIDs up; on a real machine they can name anyone's process
    const monitor = new ProcessMonitor({ rootDir: REPO, selfPid: 999_999, processLister: async () => [agent(100, REPO, { rssKb: 2048 })] });
    const [proc] = await monitor.scan(1_000);
    expect(proc).toMatchObject({ memoryMb: 2, memorySource: 'rss' });
  });
});
