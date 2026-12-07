import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../src/core/processes/command-line.js';
import { agent, mcp, REPO, setup } from './helpers/processes.js';

describe('secrets in command lines', () => {
  describe('flags and variables', () => {
    it('redacts secret flags, variables, --user/--proxy-user passwords, nested --env/--from-literal and quoted values', async () => {
      const { monitor } = setup([
        mcp(70, 69, {
          cmd: 'node /x/node_modules/.bin/mcp-server-api --api-key sk-live-123 --token=abc API_SECRET=s3cr3t https://me:pw@example.com/x',
        }),
      ]);
      const [proc] = await monitor.scan(Date.now());
      expect(proc.category).toBe('mcp');
      expect(proc.cmd).not.toMatch(/sk-live-123|abc|s3cr3t|me:pw/);

      const cases: Array<[string, string]> = [
        ['tool --api-key sk-1 --password hunter2 --verbose', 'tool --api-key [redacted] --password [redacted] --verbose'],
        ['tool --key abc --openai-key def', 'tool --key [redacted] --openai-key [redacted]'],
        // quotes that are part of the argument (a command for sh -c): up to the closing one
        ['sh -c x --token "my secret with spaces" --other', 'sh -c x --token [redacted] --other'],
        ["sh -c x --token='my secret' --next", 'sh -c x --token=[redacted] --next'],
        ['sh -c x API_KEY="a b c" y', 'sh -c x API_KEY=[redacted] y'],
        // user and password in one value
        ['curl --user admin:GEHEIM1 https://x', 'curl --user admin:[redacted] https://x'],
        ['curl --user=admin:GEHEIM1 https://x', 'curl --user=admin:[redacted] https://x'],
        ['curl --proxy-user bob:GEHEIM1 https://x', 'curl --proxy-user bob:[redacted] https://x'],
        // a URL after --user keeps its form; its credentials go as in every URL
        ['x --user https://u:GEHEIM1@h', 'x --user https://[redacted]@h'],
        // suffix and exact secret names (audit 30.11.2026)
        ['x --pass GEHEIM1', 'x --pass [redacted]'],
        ['x --db-pass GEHEIM1', 'x --db-pass [redacted]'],
        ['env DB_PASS=GEHEIM1 x', 'env DB_PASS=[redacted] x'],
        ['x --passphrase GEHEIM1', 'x --passphrase [redacted]'],
        ['env GPG_PASSPHRASE=GEHEIM1 x', 'env GPG_PASSPHRASE=[redacted] x'],
        ['curl --cookie sid=GEHEIM1 https://x', 'curl --cookie [redacted] https://x'],
        ['x --session GEHEIM1', 'x --session [redacted]'],
        ['env SESSION=GEHEIM1 x', 'env SESSION=[redacted] x'],
        ['x --jwt GEHEIM1', 'x --jwt [redacted]'],
        // name and value behind another flag
        ['docker run --env=API_KEY=GEHEIM1 img', 'docker run --env=API_KEY=[redacted] img'],
        [
          'kubectl create secret generic s --from-literal=password=GEHEIM1',
          'kubectl create secret generic s --from-literal=password=[redacted]',
        ],
        // -pass is a secret name of its own, so its whole value goes; pass: is redacted as a header
        ['openssl enc -aes-256-cbc -pass pass:GEHEIM1 -in f', 'openssl enc -aes-256-cbc -pass [redacted] -in f'],
        [
          'openssl pkcs12 -passin pass:GEHEIM1 -passout pass:GEHEIM2',
          'openssl pkcs12 -passin pass:[redacted] -passout pass:[redacted]',
        ],
        // values that start with a dash and only look like a flag
        ['x --token -aB3xY9zQ7wE5', 'x --token [redacted]'],
        ['x --api-key -GEHEIM1 --verbose', 'x --api-key [redacted] --verbose'],
        ['x --token --Secret123', 'x --token [redacted]'],
        ['x --token -Dk9fa83kd93', 'x --token [redacted]'],
        ['x --api-key -Xyz123abc', 'x --api-key [redacted]'],
        // the quote before a name may open the command of sh -c, not the value: only this word goes
        ['x --env "API_KEY=GEH EIM1" y', 'x --env "API_KEY=[redacted] EIM1" y'],
        ['x "API_KEY=GEHEIM1" y', 'x "API_KEY=[redacted]" y'],
        // without a closing ";" a value ends at its first space: the command after it stays readable
        ['sh -c "cd /x;API_KEY=GEHEIM1 node server.js"', 'sh -c "cd /x;API_KEY=[redacted] node server.js"'],
        [
          'sh -c "GITHUB_TOKEN=GEHEIM1 npx -y @modelcontextprotocol/server-github"',
          'sh -c "GITHUB_TOKEN=[redacted] npx -y @modelcontextprotocol/server-github"',
        ],
        [
          "sh -c 'API_KEY=GEHEIM1 node /srv/mcp/server.js --port 3000'",
          "sh -c 'API_KEY=[redacted] node /srv/mcp/server.js --port 3000'",
        ],
        [
          'sh -c "cd /x; API_KEY=GEHEIM1 npx -y @modelcontextprotocol/server-github; wait"',
          'sh -c "cd /x; API_KEY=[redacted] npx -y @modelcontextprotocol/server-github; wait"',
        ],
        [
          'bash -lc "export X=1; TOKEN=GEHEIM1 node server.js 2>&1 | tee log; exec bash"',
          'bash -lc "export X=1; TOKEN=[redacted] node server.js 2>&1 | tee log; exec bash"',
        ],
        // a value that opens its own quote, inside another one: up to its closing quote
        [`eval 'API_KEY="GEH EIM1" node server.js'`, `eval 'API_KEY=[redacted] node server.js'`],
        [`sh -c "TOKEN='GEH EIM1' node server.js"`, 'sh -c "TOKEN=[redacted] node server.js"'],
        // the same quote again closes the line's, it opens no value: the command stays
        ['sh -c "API_KEY="GEHEIM1 node server.js"', 'sh -c "API_KEY=[redacted] node server.js"'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });

    it('keeps switches, flag-like next words, paths and harmless flags readable', () => {
      for (const cmd of [
        // flags that only look alike keep their value when it is another flag
        'node server --auth-mode -v',
        // only where a flag starts: a path that contains "auth" keeps the word after it
        '/srv/mcp-auth-proxy.js /Users/x/repoA',
        'node --no-auth server.js',
        'node --NO-auth secret-value',
        'npx -y @modelcontextprotocol/server-github@1.2.3 https://registry.npmjs.org/@scope/pkg',
        'docker run -p 8080:80 -v /data:/run/data image:latest localhost:3000',
        'node --inspect=127.0.0.1:9229 x.js PATH=/usr/bin:/bin',
        'claude --model claude-sonnet-5-5 --permission-mode acceptEdits',
        'x --token',
        'x --token= y',
        'env API_TOKEN= node server.js',
        'docker run -u 1000:1000 img',
        'x --user root',
        'x --session-name main',
        'claude --session-id 0f3c9a7e',
        'curl --cookie-jar /tmp/c https://x',
        'x --pass-file /etc/x --passphrase-file /etc/y',
        'node server --auth-mode --verbose',
        'x --token --next-flag',
        'x --token -X POST',
        'openssl pkcs12 -passin env:MY_VAR -in f',
        'git push -u --force-with-lease=main:abc123 origin',
        'docker run --env=NODE_ENV=production img',
        'helm upgrade x --set=image.tag=1.2.3',
        'openssl s_client -connect host:443',
        'x --auth --allowedTools Bash',
        'x --auth-mode -Dfoo=bar',
        'x --auth-mode -Xmx2g',
        'tmux attach -t session:1',
        'docker exec -u www-data:www-data c',
        'rsync -u host:/remote/path /local',
        'podman run --user 1000:1000 img',
        'x --user --proxy=host:8080 y',
        "x 'API_KEY='",
        'x --allowedTools Bash --token -Dname=value',
        'java -Xmx2g -Xms512m -XX:+UseG1GC -jar x.jar --auth-mode -Xmx2g',
        'x --auth-mode -XX:+UseG1GC',
      ]) {
        expect(redactSecrets(cmd), cmd).toBe(cmd);
      }
    });
  });

  describe('headers', () => {
    it('redacts secret HTTP headers, schemes, list items and quoted header values', () => {
      const cases: Array<[string, string]> = [
        [
          'curl -H x-api-key: v123 -H Authorization: token ghp_abcdefghijklmnop',
          'curl -H x-api-key: [redacted] -H Authorization: token [redacted]',
        ],
        ['curl --header=Authorization: token abc123', 'curl --header=Authorization: token [redacted]'],
        // a bearer token outside a header a pattern knows
        [
          'mcp-remote https://mcp.example.com/sse --header Bearer abcdefghijklmnop',
          'mcp-remote https://mcp.example.com/sse --header Bearer [redacted]',
        ],
        [
          'curl -H Accept:json,Authorization:Basic dXNlcjpwYXNz https://x',
          'curl -H Accept:json,Authorization:Basic [redacted] https://x',
        ],
        ['x {Authorization: token abc123def}', 'x {Authorization: token [redacted]}'],
        ['x headers:Authorization:token abc123def', 'x headers:Authorization:token [redacted]'],
        ['x -H x-api-key : v123', 'x -H x-api-key : [redacted]'],
        ['sh -c curl -H x-api-key:"abc123" https://x', 'sh -c curl -H x-api-key:"[redacted]" https://x'],
        ['sh -c curl -H "x-api-key: abc 123" https://x', 'sh -c curl -H "x-api-key: [redacted]" https://x'],
        ["sh -c curl -H 'Authorization: Bearer abc def'", "sh -c curl -H 'Authorization: Bearer [redacted]'"],
        ['curl -H Cookie: session=GEHEIM1 https://x', 'curl -H Cookie: [redacted] https://x'],
        ['curl -H Set-Cookie: id=GEHEIM1 https://x', 'curl -H Set-Cookie: [redacted] https://x'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });
  });

  describe('JSON, query parameters and connection strings', () => {
    it('redacts secret JSON keys, query parameters and connection string items', () => {
      const cases: Array<[string, string]> = [
        [
          'mcp-remote https://api.example.com/sse?api_key=SUPERSECRET1&foo=bar',
          'mcp-remote https://api.example.com/sse?api_key=[redacted]&foo=bar',
        ],
        [
          'mcp-remote https://api.example.com/sse?x=1&token=SUPERSECRET1',
          'mcp-remote https://api.example.com/sse?x=1&token=[redacted]',
        ],
        [`x --headers '{"x-api-key":"SUPERSECRET1"}'`, `x --headers '{"x-api-key":"[redacted]"}'`],
        [
          'x --headers {"Authorization": "Bearer A B", "accept": "json"}',
          'x --headers {"Authorization": "[redacted]", "accept": "json"}',
        ],
        ['x "Server=db;User Id=sa;Password=GEHEIM1;"', 'x "Server=db;User Id=sa;Password=[redacted];"'],
        ['x "Server=db;Password=GEH EIM1;"', 'x "Server=db;Password=[redacted];"'],
        ['x "Server=db;Password = GEHEIM1;"', 'x "Server=db;Password = [redacted];"'],
        [`x "Server=db;Password='GEHEIM1';"`, 'x "Server=db;Password=[redacted];"'],
        ['x "Server=db;Password=GEH EIM1;Encrypt=true;"', 'x "Server=db;Password=[redacted];Encrypt=true;"'],
        // a name that is not secret gives back only itself: its value can hold a URL with a token in it
        [
          'sh -c "API_URL=https://api.example.com/v1?token=GEHEIM1 node app.js"',
          'sh -c "API_URL=https://api.example.com/v1?token=[redacted] node app.js"',
        ],
        [
          "sh -c 'MCP_URL=https://h.example/sse?api_key=GEHEIM1 npx mcp-remote'",
          "sh -c 'MCP_URL=https://h.example/sse?api_key=[redacted] npx mcp-remote'",
        ],
        [
          'sh -c "cd /app;URL=https://h.example/x?api_key=GEHEIM1 node app"',
          'sh -c "cd /app;URL=https://h.example/x?api_key=[redacted] node app"',
        ],
        ['x "Server=db;Data=a=b;Password=GEHEIM1;"', 'x "Server=db;Data=a=b;Password=[redacted];"'],
        // a ";" in a query value is part of it, as main read it
        ['curl https://h.example/x?token=abc;GEHEIM1', 'curl https://h.example/x?token=[redacted]'],
        ['curl https://h.example/x?a=1&token=abc;GEHEIM1', 'curl https://h.example/x?a=1&token=[redacted]'],
        ['curl https://h.example/x?token=abc;password=GEHEIM1', 'curl https://h.example/x?token=[redacted]'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });

    it('keeps non-secret connection string items and query parameters readable', () => {
      for (const cmd of [
        'x "Server=db;Database=my app;Encrypt=true;"',
        'x "Server=db;Database=app;Encrypt=true;"',
        'curl https://h.example/x?page=2&sort=name',
      ]) {
        expect(redactSecrets(cmd), cmd).toBe(cmd);
      }
    });
  });

  describe('URLs and token formats', () => {
    it('redacts URL credentials, URL path keys and well-known token formats', () => {
      const cases: Array<[string, string]> = [
        // URL userinfo (user:password or standalone token before @)
        ['git clone https://user:pw@github.com/a/b', 'git clone https://[redacted]@github.com/a/b'],
        ['git clone https://SUPERSECRETTOKEN1@github.com/a/b', 'git clone https://[redacted]@github.com/a/b'],
        ['redis-cli -u redis://default:pa#ss@host:6379', 'redis-cli -u redis://[redacted]@host:6379'],
        ['psql postgres://u:p?w@h/db', 'psql postgres://[redacted]@h/db'],
        ['pip install -ihttps://user:tok@host/simple x', 'pip install -ihttps://[redacted]@host/simple x'],
        [`x ${'a'.repeat(40)}+db://u:pw@h`, `x ${'a'.repeat(40)}+db://[redacted]@h`],
        // well-known token formats and JWTs (3-part signed and 5-part encrypted)
        [
          'x AIzaSyA1234567890abcdefghijklmnopqrstu AKIAIOSFODNN7EXAMPLE npm_abcdefghijklmnopqrstuvwxyz0123456789 glpat-abcdefghij1234567890',
          'x [redacted] [redacted] [redacted] [redacted]',
        ],
        [
          'x sk-proj-abcdefghij1234 xoxb-1234567890-abcdefghij github_pat_11ABCDEFG0123456789_abcdefghij',
          'x [redacted] [redacted] [redacted]',
        ],
        ['x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX3ZhbHVl', 'x [redacted]'],
        ['x eyJhbGciOiJSU0EifQ.ZW5jcnlwdGVka2V5.aXY.Y2lwaGVydGV4dA.dGFn', 'x [redacted]'],
        ['x hf_abcdefghijklmnopqrstuvwxyz0123456789', 'x [redacted]'],
        // a secret in the path of a URL (maintainer decision 06.12.2026)
        [
          'npx mcp-remote https://mcp.example.com/api/mcp/s/aB3dE5gH7jK9mN1pQ3sT5v/sse',
          'npx mcp-remote https://mcp.example.com/api/mcp/s/[redacted]/sse',
        ],
        [
          'curl https://hooks.slack.example/services/T0ABC1234/B0DEF5678/aBcDeFgHiJkLmNoPqRsTuV12',
          'curl https://hooks.slack.example/services/T0ABC1234/B0DEF5678/[redacted]',
        ],
        ['x "https://h.example/a/aB3dE5gH7jK9mN1pQ3sT5v"', 'x "https://h.example/a/[redacted]"'],
        ['x https://h.example/aB3dE5gH7jK9mN1pQ3sT5v?x=1#y', 'x https://h.example/[redacted]?x=1#y'],
        // a key inside a path segment, or a segment that ends in , ; ) & |
        [
          'curl https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage',
          'curl https://api.telegram.org/bot123456789:[redacted]/sendMessage',
        ],
        ['x https://h.example/aB3dE5gH7jK9mN1pQ3sT5v.json', 'x https://h.example/[redacted].json'],
        ['x https://h.example/aB3dE5gH7jK9mN1p~Q3sT5vW7', 'x https://h.example/[redacted]'],
        [
          'x --urls=https://a.example/aB3dE5gH7jK9mN1pQ3sT5v,https://b.example/x',
          'x --urls=https://a.example/[redacted],https://b.example/x',
        ],
        ["sh -c 'curl https://h.example/aB3dE5gH7jK9mN1pQ3sT5v;echo ok'", "sh -c 'curl https://h.example/[redacted];echo ok'"],
        // random keys with - and _, and UUIDs, which are the secret in some URLs (n8n, healthchecks)
        ['curl https://h.example/hook/aB3dE5gH-7jK9mN1p-Q3sT5vW7xY9z', 'curl https://h.example/hook/[redacted]'],
        [
          'curl https://api.telegram.org/bot123456789:AAH-dqTcvCH1vGW_JxfSeof-As0K5PALDsaw/sendMessage',
          'curl https://api.telegram.org/bot123456789:[redacted]/sendMessage',
        ],
        [
          'npx mcp-remote https://n8n.example.com/mcp/550e8400-e29b-41d4-a716-446655440000/sse',
          'npx mcp-remote https://n8n.example.com/mcp/[redacted]/sse',
        ],
        ['curl https://hc-ping.com/7c9e6679-7425-40de-944b-e07fc1f90ae7', 'curl https://hc-ping.com/[redacted]'],
        // a key part of six letters and digits
        ['curl https://h.example/report-ab12cd-final-version', 'curl https://h.example/[redacted]'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });

    it('keeps ordinary URL paths and word or version segments readable', () => {
      for (const cmd of [
        'git clone https://github.com/some-org/some-repository-name',
        'curl https://api.example.com/v1/models/claude-sonnet-5-5',
        'curl https://discord.example/api/channels/123456789012345678901/messages',
        'curl https://example.com/files/mcp-server-2.1.0-darwin-arm64.tar.gz',
        'x https://h.example/files/report_2024_final_version.pdf',
        'curl https://h.example/files/report_2024_final_version.pdf',
        'npx https://github.com/org/mcp-server-v2-0-final-release',
        'curl -LO https://example.com/releases/download/tool-v123-linux-x64-musl-static',
        // a part of five is a word, not a key
        'curl https://h.example/report-ab12c-final-version',
      ]) {
        expect(redactSecrets(cmd), cmd).toBe(cmd);
      }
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

  describe('program-specific password flags', () => {
    it('redacts password flags of mysql/mariadb, docker/podman login, sshpass, redis-cli, sqlcmd and curl', () => {
      const cases: Array<[string, string]> = [
        ['curl -u admin:GEHEIM1 https://x', 'curl -u admin:[redacted] https://x'],
        ['curl -b sid=GEHEIM1 https://x', 'curl -b [redacted] https://x'],
        ['curl -U bob:GEHEIM1 https://x', 'curl -U bob:[redacted] https://x'],
        ['curl -uadmin:GEHEIM1 https://x', 'curl -uadmin:[redacted] https://x'],
        ['curl -E cert.pem:GEHEIM1 https://x', 'curl -E cert.pem:[redacted] https://x'],
        ['curl -su admin:GEHEIM1 https://x', 'curl -su admin:[redacted] https://x'],
        ['curl -fsSLu admin:GEHEIM1 https://x', 'curl -fsSLu admin:[redacted] https://x'],
        ['curl --cert client.pem:GEHEIM1 https://x', 'curl --cert client.pem:[redacted] https://x'],
        ['curl --cert=client.pem:GEHEIM1 https://x', 'curl --cert=client.pem:[redacted] https://x'],
        ['curl --proxy-cert c.pem:GEHEIM1 https://x', 'curl --proxy-cert c.pem:[redacted] https://x'],
        ['curl -u admin:GEHEIM1 -b sid=GEHEIM2 https://x', 'curl -u admin:[redacted] -b [redacted] https://x'],
        ['mysql -u root -pGEHEIM1 db', 'mysql -u root -p[redacted] db'],
        ['/usr/local/bin/mysqldump -pGEHEIM1 db', '/usr/local/bin/mysqldump -p[redacted] db'],
        ['sh -c "mysql -pGEHEIM1 db"', 'sh -c "mysql -p[redacted] db"'],
        ['mysqlimport -pGEHEIM1 db f', 'mysqlimport -p[redacted] db f'],
        ['mariadb-admin -pGEHEIM1 status', 'mariadb-admin -p[redacted] status'],
        ['mysqlbinlog -pGEHEIM1 binlog.000001', 'mysqlbinlog -p[redacted] binlog.000001'],
        ['mysql -p"GEHEIM1" -h db -e "SELECT 1"', 'mysql -p[redacted] -h db -e "SELECT 1"'],
        ['docker login -u me -p GEHEIM1 registry.example.com', 'docker login -u me -p [redacted] registry.example.com'],
        ['docker login -pGEHEIM1 r', 'docker login -p[redacted] r'],
        ['docker login -p=GEHEIM1 r', 'docker login -p=[redacted] r'],
        ['sshpass -p GEHEIM1 ssh -p 2222 host', 'sshpass -p [redacted] ssh -p 2222 host'],
        ['sshpass -pGEHEIM1 ssh host', 'sshpass -p[redacted] ssh host'],
        ['sshpass -vp GEHEIM1 ssh h', 'sshpass -vp [redacted] ssh h'],
        ['sh -c "sshpass -pGEHEIM1"', 'sh -c "sshpass -p[redacted]"'],
        ['redis-cli -h host -a GEHEIM1 ping', 'redis-cli -h host -a [redacted] ping'],
        ['sqlcmd -S srv -U sa -P GEHEIM1', 'sqlcmd -S srv -U sa -P [redacted]'],
        ['sqlcmd -S s -U sa -PGEHEIM1', 'sqlcmd -S s -U sa -P[redacted]'],
        // a value in quotes that are part of the argument (sh -c), up to its closing quote
        [`sh -c "mysql -p'GEH EIM1' db"`, 'sh -c "mysql -p[redacted] db"'],
        [`sh -c 'sshpass -p "GEH EIM1" ssh h'`, "sh -c 'sshpass -p [redacted] ssh h'"],
        // a password flag of a program always takes the next word, even one that looks like a flag
        ['sshpass -p -geheim1 ssh h', 'sshpass -p [redacted] ssh h'],
        ['docker login -u me -p -geheim1 r', 'docker login -u me -p [redacted] r'],
        ['redis-cli -a -geheim1 ping', 'redis-cli -a [redacted] ping'],
        ['sqlcmd -S s -U sa -P -geheim1', 'sqlcmd -S s -U sa -P [redacted]'],
        ['curl -b -v https://x', 'curl -b [redacted] https://x'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });

    it('keeps program rules active through shell wrappers, quotes, escapes, separators and program names as arguments', () => {
      const cases: Array<[string, string]> = [
        // a word that ends a shell command can carry the secret, and ";" inside a quoted argument ends nothing
        ['sh -c "mysql -pGEHEIM1; echo done"', 'sh -c "mysql -p[redacted]; echo done"'],
        ['sh -c "sshpass -pGEHEIM1; echo"', 'sh -c "sshpass -p[redacted]; echo"'],
        ['sh -c "curl -b sid=GEHEIM1; echo"', 'sh -c "curl -b [redacted]; echo"'],
        [
          'curl -H "Content-Type: application/json; charset=utf-8" -u admin:GEHEIM1 https://x',
          'curl -H "Content-Type: application/json; charset=utf-8" -u admin:[redacted] https://x',
        ],
        ['mysql -e "USE db; SELECT 1" -pGEHEIM1', 'mysql -e "USE db; SELECT 1" -p[redacted]'],
        ['sqlcmd -S s -U sa -Q "USE db; SELECT 1" -P GEHEIM1', 'sqlcmd -S s -U sa -Q "USE db; SELECT 1" -P [redacted]'],
        // programs behind $( ( and a backtick
        ['sh -c "x=$(curl -u admin:GEHEIM1 https://x)"', 'sh -c "x=$(curl -u admin:[redacted] https://x)"'],
        ['sh -c "(curl -u admin:GEHEIM1 https://x)"', 'sh -c "(curl -u admin:[redacted] https://x)"'],
        ['sh -c "`mysql -pGEHEIM1 db`"', 'sh -c "`mysql -p[redacted] db`"'],
        // the program's own arguments, as ps prints them without the quotes the shell removed
        [
          'curl -H Content-Type: application/json; charset=utf-8 -u admin:GEHEIM1 https://x',
          'curl -H Content-Type: application/json; charset=utf-8 -u admin:[redacted] https://x',
        ],
        [
          'curl -A Mozilla/5.0 (X11; Linux x86_64) -u admin:GEHEIM1 https://x',
          'curl -A Mozilla/5.0 (X11; Linux x86_64) -u admin:[redacted] https://x',
        ],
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
        // a program name as an argument does not end the rules of the program it is passed to
        ['curl -T /usr/bin/mysql -u admin:GEHEIM1 ftp://x', 'curl -T /usr/bin/mysql -u admin:[redacted] ftp://x'],
        ['curl -o mysql -u admin:GEHEIM1 https://x', 'curl -o mysql -u admin:[redacted] https://x'],
        ['curl https://h.example/dl/htpasswd -u admin:GEHEIM1', 'curl https://h.example/dl/htpasswd -u admin:[redacted]'],
        ['docker login -u docker -p GEHEIM1 r', 'docker login -u docker -p [redacted] r'],
        // a program glued to the separator before it
        ['sh -c "cd /x;mysql -pGEHEIM1 db"', 'sh -c "cd /x;mysql -p[redacted] db"'],
        ['sh -c "true&&mysql -pGEHEIM1 db"', 'sh -c "true&&mysql -p[redacted] db"'],
        ['sh -c "echo|mysql -pGEHEIM1 db"', 'sh -c "echo|mysql -p[redacted] db"'],
        ['sh -c "true||sshpass -p GEHEIM1 ssh h"', 'sh -c "true||sshpass -p [redacted] ssh h"'],
        // what closes the shell line after a value stays, in any order
        ['sh -c "x=$(mysql -pGEHEIM1)"', 'sh -c "x=$(mysql -p[redacted])"'],
        ['sh -c "x=`mysql -pGEHEIM1`"', 'sh -c "x=`mysql -p[redacted]`"'],
        ['sh -c "mysql -pGEHEIM1;"', 'sh -c "mysql -p[redacted];"'],
        // escaped shell quotes and $-quotes
        [
          String.raw`eval 'curl -d '\''{"query": "SELECT 1; SELECT 2"}'\'' -u admin:GEHEIM1 https://x'`,
          String.raw`eval 'curl -d '\''{"query": "SELECT 1; SELECT 2"}'\'' -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`eval 'curl -H '\''X: a; b'\'' -u admin:GEHEIM1 https://x'`,
          String.raw`eval 'curl -H '\''X: a; b'\'' -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`eval 'mysql -e '\''SELECT "a | b"'\'' -pGEHEIM1'`,
          String.raw`eval 'mysql -e '\''SELECT "a | b"'\'' -p[redacted]'`,
        ],
        [
          String.raw`eval 'curl -d don'\''t -H "Accept: a; b" -u admin:GEHEIM1 https://x'`,
          String.raw`eval 'curl -d don'\''t -H "Accept: a; b" -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`bash -lc 'curl -d "{\"q\": \"a; b\"}" -u admin:GEHEIM1 https://x'`,
          String.raw`bash -lc 'curl -d "{\"q\": \"a; b\"}" -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`eval "curl -H \"Accept: a; b\" -u admin:GEHEIM1 https://x"`,
          String.raw`eval "curl -H \"Accept: a; b\" -u admin:[redacted] https://x"`,
        ],
        [
          String.raw`eval "curl -d a\; -u admin:GEHEIM1 https://x"`,
          String.raw`eval "curl -d a\; -u admin:[redacted] https://x"`,
        ],
        [
          String.raw`eval 'curl -d a\ "x; y" -u admin:GEHEIM1 https://x'`,
          String.raw`eval 'curl -d a\ "x; y" -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`sh -c "curl -b 'k=a b'\"c d; e\" -u admin:GEHEIM1 https://x"`,
          String.raw`sh -c "curl -b [redacted] d; e\" -u admin:[redacted] https://x"`,
        ],
        [
          String.raw`eval 'grep -n "don'\''t" f && curl -H "Accept: a; b" -u admin:GEHEIM1 https://x'`,
          String.raw`eval 'grep -n "don'\''t" f && curl -H "Accept: a; b" -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`eval "git commit -m \"don't\" && curl -H 'Content-Type: application/json; charset=utf-8' -u admin:GEHEIM1 https://x"`,
          String.raw`eval "git commit -m \"don't\" && curl -H 'Content-Type: application/json; charset=utf-8' -u admin:[redacted] https://x"`,
        ],
        [
          String.raw`eval "echo \"it's\" && mysql -e 'SELECT 1; SELECT 2' -pGEHEIM1"`,
          String.raw`eval "echo \"it's\" && mysql -e 'SELECT 1; SELECT 2' -p[redacted]"`,
        ],
        [
          String.raw`eval "echo 'a\"b' && curl -H 'X: a; b' -u admin:GEHEIM1 x"`,
          String.raw`eval "echo 'a\"b' && curl -H 'X: a; b' -u admin:[redacted] x"`,
        ],
        [
          String.raw`eval 'curl -H "it'\''s; a" -u admin:GEHEIM1 x'`,
          String.raw`eval 'curl -H "it'\''s; a" -u admin:[redacted] x'`,
        ],
        [
          String.raw`bash -c eval $'curl -H \'X: a; b\' -u admin:GEHEIM1 https://x'`,
          String.raw`bash -c eval $'curl -H \'X: a; b\' -u admin:[redacted] https://x'`,
        ],
        [
          String.raw`eval 'curl -H $'\''X: it\'\''s; b'\'' -u admin:GEHEIM1 x'`,
          String.raw`eval 'curl -H $'\''X: it\'\''s; b'\'' -u admin:[redacted] x'`,
        ],
        [
          `eval 'curl -b "k=a b" -H "X: a; b" -u admin:GEHEIM1 x'`,
          `eval 'curl -b [redacted] -H "X: a; b" -u admin:[redacted] x'`,
        ],
        // one word gives one value: the second program with a -p rule keeps its own
        [
          'bash -lc docker login -u u r && mysql -uroot -pGEHEIM1 db -pGEHEIM2',
          'bash -lc docker login -u u r && mysql -uroot -p[redacted] db -p[redacted]',
        ],
        // Where a command ends could not be told reliably, and every wrong end showed a password: the
        // flag of a later command is redacted instead (maintainer decision, 06.12.2026)
        ['sh -c "curl -b sid=GEHEIM1; ssh -b 10.0.0.1 host"', 'sh -c "curl -b [redacted]; ssh -b [redacted] host"'],
        [
          `sh -c "curl -H 'a; b' -u admin:GEHEIM1; ssh -b 10.0.0.1 h"`,
          `sh -c "curl -H 'a; b' -u admin:[redacted]; ssh -b [redacted] h"`,
        ],
        [
          String.raw`eval 'curl -H '\''X: a'\'' -b sid; ssh -b 10.0.0.1 h'`,
          String.raw`eval 'curl -H '\''X: a'\'' -b [redacted]; ssh -b [redacted] h'`,
        ],
        ['sh -c "curl -s x" ; git checkout -b feat1', 'sh -c "curl -s x" ; git checkout -b [redacted]'],
        ['bash -lc curl -s x && docker run -u 1000:1000 img', 'bash -lc curl -s x && docker run -u 1000:[redacted] img'],
        ['sh -c "mysql db && ssh -p2222 host"', 'sh -c "mysql db && ssh -p[redacted] host"'],
        ['sh -c "mysql db | ssh -p2222 host"', 'sh -c "mysql db | ssh -p[redacted] host"'],
        // a password flag of a program that ran before is still taken once: the one after it stays
        ['sh -c "mysql -pGEHEIM1 db; ssh -p2222 host"', 'sh -c "mysql -p[redacted] db; ssh -p2222 host"'],
        ['sshpass -p GEHEIM1 ssh -p 2222 h', 'sshpass -p [redacted] ssh -p 2222 h'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });

    it('leaves unrelated programs and password-less invocations readable', () => {
      for (const cmd of [
        'mkdir -p some/dir',
        'ssh -p 2222 host',
        'docker run -p 8080:80 img',
        'mysql -p db',
        'docker ps -a',
        'docker login -u me registry.example.com',
        'redis-cli -a',
        'curl -u admin: https://x',
        'curl -u admin https://x',
        'curl --cert-type=ENG:pkcs11 https://x',
        'sh -c "mysql -e \'SELECT 1\' db"',
        'sh -c "cd /x; ssh -b 10.0.0.1 -p2222 host"',
        'bash -lc git checkout -b feat1 && docker run -u 1000:1000 img',
      ]) {
        expect(redactSecrets(cmd), cmd).toBe(cmd);
      }
    });
  });

  describe('htpasswd', () => {
    it('redacts batch passwords across options, quoted arguments, docker entrypoints and pipelines', () => {
      const cases: Array<[string, string]> = [
        ['htpasswd -b .htpasswd user GEHEIM1', 'htpasswd -b .htpasswd user [redacted]'],
        ['htpasswd -cbB .htpasswd user GEHEIM1', 'htpasswd -cbB .htpasswd user [redacted]'],
        ['htpasswd -nb user GEHEIM1', 'htpasswd -nb user [redacted]'],
        // htpasswd options that take a value are not the file, the user or the password
        ['htpasswd -bBC 10 .htpasswd user GEHEIM1', 'htpasswd -bBC 10 .htpasswd user [redacted]'],
        ['htpasswd -b -r 5 f user GEHEIM1', 'htpasswd -b -r 5 f user [redacted]'],
        ['htpasswd -bC10 f user GEHEIM1', 'htpasswd -bC10 f user [redacted]'],
        ['sh -c "htpasswd -nb user GEHEIM1; echo"', 'sh -c "htpasswd -nb user [redacted]; echo"'],
        // htpasswd -2 and -5 take no value, -r does
        ['htpasswd -b -5 f user GEHEIM1', 'htpasswd -b -5 f user [redacted]'],
        ['htpasswd -b -r 5000 -5 f user GEHEIM1', 'htpasswd -b -r 5000 -5 f user [redacted]'],
        ['htpasswd -nb docker GEHEIM1', 'htpasswd -nb docker [redacted]'],
        // a file named htpasswd, and what stands before its options is not its
        ['htpasswd -bc /etc/nginx/htpasswd admin GEHEIM1', 'htpasswd -bc /etc/nginx/htpasswd admin [redacted]'],
        ['htpasswd -bc htpasswd admin GEHEIM1', 'htpasswd -bc htpasswd admin [redacted]'],
        [
          'docker run --rm --entrypoint htpasswd httpd:2 -Bbn testuser GEHEIM1',
          'docker run --rm --entrypoint htpasswd httpd:2 -Bbn testuser [redacted]',
        ],
        // htpasswd sees the words another program's rules took: curl's -b is also htpasswd's
        [
          'bash -lc curl -fsSL https://x/setup.sh | bash; htpasswd -cb /etc/nginx/.htpasswd admin GEHEIM1',
          'bash -lc curl -fsSL https://x/setup.sh | bash; htpasswd -cb [redacted] admin [redacted]',
        ],
        [
          'bash -lc curl -s https://x/u | htpasswd -nb user GEHEIM1',
          'bash -lc curl -s https://x/u | htpasswd -nb [redacted] [redacted]',
        ],
        [
          'bash -lc curl -s https://x && htpasswd -c -b /etc/f admin GEHEIM1',
          'bash -lc curl -s https://x && htpasswd -c -b [redacted] admin [redacted]',
        ],
        // after its file, a word that starts with a dash is the password: htpasswd reads no options there
        ['htpasswd -b /etc/f admin -GEHEIM1x', 'htpasswd -b /etc/f admin [redacted]'],
        ['htpasswd -nb user -GEHEIM1x', 'htpasswd -nb user [redacted]'],
        // a word named htpasswd starts its own count beside the one running: a file, or htpasswd itself
        // (the count the file started takes -bc as its password: hidden too)
        [
          'bash -lc cat /etc/nginx/htpasswd && git checkout -b feat; htpasswd -bc /etc/f admin GEHEIM1',
          'bash -lc cat /etc/nginx/htpasswd && git checkout -b feat; htpasswd [redacted] /etc/f admin [redacted]',
        ],
        // a quoted file with a space is one word for htpasswd, and a quoted password goes to its closing quote
        [`sh -c 'htpasswd -b "/srv/my site/f" admin GEHEIM1'`, `sh -c 'htpasswd -b "/srv/my site/f" admin [redacted]'`],
        [`sh -c 'htpasswd -nb user "GEH EIM1"'`, `sh -c 'htpasswd -nb user [redacted]'`],
        ['htpasswd -b "f" admin GEHEIM1', 'htpasswd -b "f" admin [redacted]'],
      ];
      for (const [cmd, shown] of cases) expect(redactSecrets(cmd), cmd).toBe(shown);
    });

    it('keeps non-batch htpasswd invocations readable', () => {
      for (const cmd of ['htpasswd -D .htpasswd user', 'sh -c "htpasswd -c .htpasswd user && echo done"']) {
        expect(redactSecrets(cmd), cmd).toBe(cmd);
      }
    });
  });

  describe('performance (ReDoS guard)', () => {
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
  });
});
