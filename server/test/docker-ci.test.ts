import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
test('CI builds the runtime image and runs smoke inside an isolated container',()=>{
 const workflow=readFileSync(`${root}/.github/workflows/ci.yml`,'utf8');
 assert.match(workflow,/docker build -f server\/Dockerfile/);
 assert.match(workflow,/docker run -d --name/);
 assert.match(workflow,/docker exec -i -e CI_DOCKER_SMOKE=1/);
 assert.match(workflow,/docker rm -fv/);
 assert.match(workflow,/scripts\/docker-runtime-smoke\.mjs/);
 assert.match(workflow,/for setting in default custom/);
 assert.match(workflow,/-e PORT="\$port"/);
 assert.match(workflow,/docker inspect --format '\{\{\.State.Health.Status\}\}'/);
});
test('Docker smoke refuses to run without explicit disposable-container opt-in',()=>{
 const env={...process.env,CI_DOCKER_SMOKE:'',ADMIN_EMAIL:'ci@example.test',ADMIN_PASSWORD:'irrelevant'};
 const result=spawnSync(process.execPath,[`${root}/scripts/docker-runtime-smoke.mjs`],{env,encoding:'utf8',timeout:10000});
 assert.notEqual(result.status,0);assert.match(result.stderr,/Refusing to run/);
});
