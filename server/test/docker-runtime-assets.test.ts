import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const dockerfile=readFileSync(new URL('../../server/Dockerfile',import.meta.url),'utf8');
const [build,runtime]=dockerfile.split(/^FROM node:24-bookworm-slim AS runtime\s*$/m);

test('invoice logo used by compiled server is included in the runtime image',()=>{
 assert.ok(existsSync(`${root}/server/assets/invoice-logo.png`));
 assert.match(build,/^COPY server server\s*$/m);
 assert.match(runtime,/^COPY --from=build \/app\/server\/assets server\/assets\s*$/m);
});
test('agent skills are copied into build and runtime at the path the agent loads',()=>{
 assert.ok(existsSync(`${root}/skills/elhelp-agent-core/SKILL.md`));
 assert.match(build,/^COPY skills skills\s*$/m);
 assert.match(runtime,/^COPY --from=build \/app\/skills skills\s*$/m);
});
test('runtime image exposes a health check for the API endpoint',()=>{
 assert.match(runtime,/^HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3/m);
 assert.match(runtime,/http:\/\/127\.0\.0\.1:.*process\.env\.PORT\|\|3000.*\/api\/health/);
});
