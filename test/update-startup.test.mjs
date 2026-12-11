import {test} from 'node:test';
import assert from 'node:assert/strict';
import {startupUpdateOptions} from '../src/update-release.mjs';

const release=(tag_name,prerelease)=>({tag_name,prerelease,draft:false});

test('startup exposes only a newer stable candidate when legacy data includes prereleases',()=>{
 const result=startupUpdateOptions({
  stable:release('v1.0.0',false),
  prerelease:release('v1.1.0-rc.2',true),
 },'0.9.0');
 assert.deepEqual(result,{stable:{release:{tag_name:'v1.0.0'},relation:'update'}});
});

test('startup labels stable downgrade and ignores prerelease candidates',()=>{
 const result=startupUpdateOptions({
  stable:release('v0.9.0',false),
  prerelease:release('v1.8.0-rc.10',true),
 },'1.0.0');
 assert.deepEqual(result,{stable:{release:{tag_name:'v0.9.0'},relation:'downgrade'}});
});

test('startup rejects prerelease SemVer even when legacy release data marks it stable',()=>{
 const result=startupUpdateOptions({stable:release('v1.0.1-rc.2',false)},'1.0.0');
 assert.deepEqual(result,{stable:null});
});

test('startup reports no stable and does not offer prereleases',()=>{
 const result=startupUpdateOptions({
  stable:null,
  prerelease:release('v0.1.0-rc.11',true),
 },'0.1.0-rc.10');
 assert.deepEqual(result,{stable:null});
});

import {readFileSync} from 'node:fs';

test('startup update discovery is non-blocking and has an accessible entry point',()=>{
 const main=readFileSync(new URL('../src/main.mjs',import.meta.url),'utf8');
 const preload=readFileSync(new URL('../src/preload.cjs',import.meta.url),'utf8');
 const renderer=readFileSync(new URL('../src/renderer.mjs',import.meta.url),'utf8');
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 const smoke=readFileSync(new URL('../scripts/updater-release-smoke.mjs',import.meta.url),'utf8');
 assert.match(main,/handle\('updates:startup-check'/);
 assert.match(main,/safeReleaseCheckErrorCode\(error\)/);
 assert.match(smoke,/getAttribute\('data-error-code'\)/);
 assert.doesNotMatch(smoke,/window\.tus\.checkUpdates\(distribution\)/);
 assert.match(preload,/checkStartupUpdates:.*updates:startup-check/);
 assert.match(renderer,/void bridge\.checkStartupUpdates\(\)/);
 assert.match(html,/id="updates-notice"[^>]*hidden/);
});

test('stable-only update status includes bounded release notes',()=>{
 const main=readFileSync(new URL('../src/main.mjs',import.meta.url),'utf8');
 const renderer=readFileSync(new URL('../src/renderer.mjs',import.meta.url),'utf8');
 const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 const smoke=readFileSync(new URL('../scripts/updater-release-smoke.mjs',import.meta.url),'utf8');
 const start=renderer.indexOf("$('updates-check').addEventListener('click'");
 const end=renderer.indexOf("$('update-distribution').addEventListener('change'",start);
 assert.ok(start>=0 && end>start,'update check handler boundaries are present');
 const check=renderer.slice(start,end);
 assert.match(check,/checkedUpdate\.notes/);
 assert.match(check,/Release notes/);
 assert.match(check,/slice\(0, 1200\)/);
 assert.doesNotMatch(check,/channel|prerelease/i);
 assert.doesNotMatch(main,/updateChannel/);
 assert.doesNotMatch(renderer,/update-channel|updateChannel|prerelease/i);
 assert.doesNotMatch(html,/update-channel|Release channel|Prerelease/);
 assert.match(smoke,/TUS_PUBLIC_STABLE_INSTALL status=not-run reason=/);
 assert.match(smoke,/TUS_PUBLIC_STABLE_INSTALL status=passed distribution=/);
 assert.doesNotMatch(smoke,/prerelease|Prerelease/);
});

test('verified updater download receives the selected release tag',()=>{
 const main=readFileSync(new URL('../src/main.mjs',import.meta.url),'utf8');
 const start=main.indexOf("handle('updates:download'");
 const end=main.indexOf("handle('updates:cancel'",start);
 assert.ok(start>=0 && end>start,'download handler boundaries are present');
 const download=main.slice(start,end);
 assert.match(download,/downloadVerifiedAsset\(\{\s*\.\.\.availableUpdate,\s*tag:\s*availableUpdate\.release\.tag_name/);
});
