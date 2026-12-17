import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const yaml=readFileSync(new URL('../.github/workflows/deploy-cloudflare.yml',import.meta.url),'utf8');
const verify=readFileSync(new URL('./verify-release.mjs',import.meta.url),'utf8');
const stamp=readFileSync(new URL('./stamp-release.mjs',import.meta.url),'utf8');
assert.match(yaml,/workflow_run:\s*\n\s*workflows:\s*\["DORM OS CI"\]/,
 'Pages release must be triggered by complete main CI, not simultaneous pushes');
assert.match(yaml,/types:\s*\[completed\]/);
assert.match(yaml,/github\.event\.workflow_run\.conclusion == 'success'/);
assert.match(yaml,/github\.event\.workflow_run\.event == 'push'/);
assert.match(yaml,/github\.event\.workflow_run\.head_branch == 'main'/);
assert.match(yaml,/github\.event\.workflow_run\.head_repository\.full_name == github\.repository/,
 'untrusted same-name fork branches must not acquire deployment secrets');
assert.match(yaml,/github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main'/,
 'manual dispatch must only publish main');
assert.match(yaml,/RELEASE_SHA: \$\{\{ github\.event\.workflow_run\.head_sha \|\| github\.sha \}\}/);
assert.equal((yaml.match(/ref:\s*\$\{\{ env\.RELEASE_SHA \}\}/g)||[]).length,2,
 'verification and deployment must checkout the exact CI-passed commit');
assert.match(yaml,/node scripts\/stamp-release\.mjs/,
 'Publishing must stamp the same SHA into HTML, worker and revision');
assert.match(stamp,/process\.env\.RELEASE_SHA/);
assert.match(stamp,/public\/index\.html/);
assert.match(stamp,/public\/sw\.js/);
assert.match(stamp,/public\/revision\.json/);
assert.match(verify,/Canonical bookmark verified/);
assert.match(verify,/name="xiaoxu-release"/);
assert.match(verify,/process\.env\.RELEASE_SHA\|\|process\.env\.GITHUB_SHA/);
assert.match(yaml,/if \[ "\$GITHUB_EVENT_NAME" = "workflow_dispatch" \]; then\s*\n\s*npm run test:e2e/,
 'manual dispatch still needs full E2E before deploying');
assert.ok(yaml.indexOf('needs: verify')>yaml.indexOf('jobs:\n  verify:'));
assert.ok(!/^on:\s*\n\s*push:/m.test(yaml),'must not run duplicate E2E suite directly on push');
assert.doesNotMatch(yaml,
 /ensure-school-session-key|ensure-second-class-session-schema|ensure-wechat-device-control-schema|deploy-chaoxing-hourly-cron/,
 'routine Pages deployment must not mutate frozen campus/legacy WeChat D1 schemas or deploy the old hourly Worker');
const legacyCronConfig=readFileSync(new URL('../workers/academic-cron/wrangler.jsonc',import.meta.url),'utf8');
assert.match(legacyCronConfig,/"crons":\s*\[\s*\]/,
 'the frozen legacy Worker config must clear all Cron Triggers on its next explicit deployment');
const legacyCronDeploy=readFileSync(new URL('./deploy-chaoxing-hourly-cron.mjs',import.meta.url),'utf8');
assert.match(legacyCronDeploy,/XIAOXU_ENABLE_LEGACY_CHAOXING_CRON_DEPLOY/,
 'direct legacy Worker deployment must require explicit opt-in');
assert.doesNotMatch(yaml,/ensure-wechat-candidates-schema|academic_wechat_candidates/,
 'routine deployment must not provision the retired D1 task inbox');
for(const [script,guard] of [
 ['ensure-school-session-key.mjs','XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SECRET_PROVISION'],
 ['ensure-second-class-session-schema.mjs','XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION'],
 ['ensure-wechat-device-control-schema.mjs','XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION']
]){
 const source=readFileSync(new URL('./'+script,import.meta.url),'utf8');
 assert.ok(source.includes(guard),script+' must require explicit opt-in outside the Pages release');
}

// The campus-notice collector is frozen: no source-push or scheduled runs.
// Manual dispatch defaults to a preview artifact; publishing requires an explicit
// boolean confirmation and only changed verified data may trigger Pages deploy.
const notices=readFileSync(new URL('../.github/workflows/collect-ncwu-notices.yml',import.meta.url),'utf8');
assert.match(notices,/^on:\s*\n\s{2}workflow_dispatch:/m,
 'the frozen notice collector must remain manually invokable');
assert.doesNotMatch(notices,/^\s{2}(?:push|schedule):/m,
 'the frozen notice collector must not run automatically');
assert.match(notices,/publish:\s*\n\s*description:[^\n]+\n\s*required: true\n\s*type: boolean\n\s*default: false/,
 'manual publishing must be an explicit opt-in and default to dry-run');
assert.match(notices,/if: inputs\.publish != true/,
 'a dry-run must upload a preview without publishing');
assert.match(notices,/if: inputs\.publish == true/,
 'the commit step must require explicit publish confirmation');
assert.match(notices,/git push origin HEAD:main/,
 'explicit publishing must commit the verified archive to main');
assert.match(notices,/gh workflow run deploy-cloudflare\.yml --ref main/,
 'explicit publishing must dispatch the Pages release');
assert.match(notices,/if: inputs\.publish == true && steps\.archive\.outputs\.changed == 'true'/,
 'only explicit publish runs with actual data changes may trigger a Pages deploy');
assert.match(notices,/actions:\s*write/,
 'the publish path needs Actions write to dispatch the Pages workflow');
for(const [name,path] of [
 ['one-time D1 bootstrap','../.github/workflows/bootstrap-academic-d1.yml'],
 ['legacy owner auth upgrade','../.github/workflows/upgrade-owner-auth-d1.yml']
]){
 const job=readFileSync(new URL(path,import.meta.url),'utf8');
 assert.match(job,/workflow_dispatch:/,name+' must retain manual recovery');
 assert.ok(!/^on:\s*\n\s*push:/m.test(job),name+' must never deploy on source edits');
 assert.ok(job.includes("github.ref == 'refs/heads/main'"),
  name+' must remain limited to main');
}

// APK packaging is never triggered by routine source pushes. A reviewed,
// intentionally committed request marker is equivalent to an explicit manual
// build request and cannot be induced by unrelated source or web releases.
const androidBuild=readFileSync(new URL('../.github/workflows/build-xiaoxu-android.yml',import.meta.url),'utf8');
const regularCI=readFileSync(new URL('../.github/workflows/check.yml',import.meta.url),'utf8');
assert.match(androidBuild,/on:\s*\n\s*workflow_dispatch:/);
assert.doesNotMatch(androidBuild,/^\s{2}schedule:/m,
 'APK packaging must never run on a schedule');
assert.match(androidBuild, /^\s{2}pull_request:\n\s{4}branches: \[main\]\n\s{4}paths:\n\s{6}- '[.]github\/xiaoxu-apk-build-requests\/pending\/\*\.txt'/m,
 'PR compilation must require an explicit pending request marker');
assert.match(androidBuild, /^\s{2}push:\n\s{4}branches: \[main\]\n\s{4}paths:\n\s{6}- '[.]github\/xiaoxu-apk-build-requests\/pending\/\*\.txt'/m,
 'Main APK build must also be triggered only by a reviewed request marker');
assert.match(androidBuild, /if: github[.]event_name != 'pull_request' \|\| github[.]event[.]pull_request[.]head[.]repo[.]full_name == github[.]repository/,
 'Fork PRs may not opt into Android compilation by adding markers');
assert.match(androidBuild, /permissions:\n  contents: read/,
 'User-requested PR build must remain read-only');
assert.doesNotMatch(androidBuild,/xiaoxu-apk-build-requests\/\*\*/,
 'Build requests must match pending files only, never the whole archive directory');
assert.match(androidBuild,/xiaoxu-apk-build-requests\/pending\/\*\.txt/,
 'Reviewed pending markers must remain an allowed APK build trigger');
// #351 was superseded by #410. Current changes target main and retain
// the same read-only validation; the retired integration branch is not a target.
for(const name of ['check.yml','xiaoxu-campus-run-jvm.yml','xiaoxu-secondclass-webview.yml']){
 const workflow=readFileSync(new URL('../.github/workflows/'+name,import.meta.url),'utf8');
 assert.match(workflow,/pull_request:\n\s{4}branches: \[main\]/,
  name+' must validate PRs targeting main');
}
// Deleting/archiving a pending marker still starts the workflow, but must not
// reach expensive compilation or signing. The event range guard is tested with Git.
assert.match(androidBuild,/request-gate:[\s\S]*?fetch-depth: 0/,
 'Request direction needs the complete PR/push Git range');
assert.match(androidBuild,/id: request\n\s*run: node scripts\/xiaoxu-apk-build-request[.]mjs/);
assert.match(androidBuild,/requested: \$\{\{ steps[.]request[.]outputs[.]requested \}\}/);
assert.match(androidBuild,/release_requested: \$\{\{ steps[.]request[.]outputs[.]release_requested \}\}/,
 'the request gate must expose an explicit formal-release decision');
assert.match(androidBuild,/build-android:\n\s*needs: request-gate\n\s*if: needs[.]request-gate[.]outputs[.]requested == 'true'/,
 'No APK compilation without an explicit request or manual recovery');
assert.match(androidBuild,/publish-release:\n\s*needs: \[request-gate, build-android\]\n\s*if: github[.]event_name == 'push' && github[.]ref == 'refs\/heads\/main' && needs[.]request-gate[.]outputs[.]release_requested == 'true'/,
 'QA marker merges must never enter formal signing/publication');
assert.match(androidBuild,/assembleDebug/,'Manual build remains available');
assert.match(androidBuild,/assembleDebug :app:testDebugUnitTest/,
 'Explicit Android builds must also run JVM unit tests, not just compile');
assert.match(androidBuild,/unzip -t "\$out\/app-debug\.apk"/,
 'APK archive must be verified before upload');
assert.match(androidBuild,/sha256sum app-debug\.apk > app-debug\.apk\.sha256/,
 'APK checksum must be emitted alongside its artifact');
const dexCommand = "grep -Eq '^classes[0-9]*[.]dex$'";
assert.ok(androidBuild.includes(dexCommand),
 'APK DEX integrity expression must be a complete, quoted shell command');

assert.match(regularCI,/node scripts\/xiaoxu-android-bootstrap-tests\.mjs/,
 'Every PR still validates Android security and contract boundaries');

// Repository hygiene rules must protect local runtime secrets and databases
// without excluding the tracked public release certificates.
const ignore=readFileSync(new URL('../.gitignore',import.meta.url),'utf8');
for(const pattern of [
 '__pycache__/', '*.py[cod]', '.venv/', '.pytest_cache/',
 '*.sqlite', '*.db', '**/all_keys.json', '**/active_account.json',
 '.dev.vars', '*.p12', '*.pfx', '*.mobileprovision'
]){
 assert.ok(ignore.includes(pattern), 'missing .gitignore rule: '+pattern);
}
assert.doesNotMatch(ignore,/^\\*\\.pem$/m,
 'public X.509 certificate files must not be blanket-ignored');

console.log('Deploy workflow: trusted main CI success, exact SHA, manual fallback E2E and fail-closed gating passed');
