import {test} from 'node:test';
import assert from 'node:assert/strict';

async function updater(){return import('../src/update-release.mjs');}

test('parses historical RC tags and compares RC numbers numerically',async()=>{
 const {parseReleaseTag,compareReleaseVersions}=await updater();
 assert.equal(parseReleaseTag('v0.1.0-rc11').prereleaseNumber,11);
 assert.equal(parseReleaseTag('0.1.0-rc.11').prereleaseNumber,11);
 assert.equal(compareReleaseVersions('v0.1.0-rc10','0.1.0-rc.9'),1);
 assert.equal(compareReleaseVersions('0.1.0','v0.1.0-rc11'),1);
 assert.equal(parseReleaseTag('archive/v0.1.0-rc11'),null);
});

test('chooses only latest published stable and ignores prereleases and drafts',async()=>{
 const {selectReleaseCandidates}=await updater();
 const release=(tag_name,prerelease,draft=false)=>({tag_name,prerelease,draft,html_url:'https://github.com/smart-tinker/the_unfinished_shapes/releases/tag/'+tag_name});
 const result=selectReleaseCandidates([
  release('v0.1.0-rc9',true),
  release('v0.1.0-rc11',true),
  release('v0.1.0-rc10',true),
  release('v1.0.0',false),
  release('v9.0.0',false,true),
  release('archive/v8.0.0',false),
  release('v7.0.0-preview.1',true),
  release('v0.2.0-rc.2',false),
  release('v2.0.0',true)
 ]);
 assert.equal(result.stable.tag_name,'v1.0.0');
 assert.deepEqual(Object.keys(result),['stable']);
});

test('reports no candidate when every release is a draft or has an unsupported tag',async()=>{
 const {selectReleaseCandidates}=await updater();
 assert.deepEqual(selectReleaseCandidates([
  {tag_name:'v9.0.0',draft:true,prerelease:false},
  {tag_name:'archive/v8.0.0',draft:false,prerelease:false}
  ]),{stable:null});
});

test('labels older candidates as downgrades and equal versions as current',async()=>{
 const {releaseRelation}=await updater();
 assert.equal(releaseRelation('v0.1.0-rc10','0.1.0-rc.11'),'downgrade');
 assert.equal(releaseRelation('v0.1.0-rc11','0.1.0-rc.11'),'current');
 assert.equal(releaseRelation('v0.1.0','0.1.0-rc.11'),'update');
});


test('reports a release API rate limit from the first request without retrying', async()=>{
 const {listPublishedReleases,safeReleaseCheckErrorCode}=await updater();
 for (const response of [
  new Response('',{status:429}),
  new Response('',{status:403,headers:{'x-ratelimit-remaining':'0'}}),
 ]) {
  let requests=0;
  await assert.rejects(listPublishedReleases(async()=>{ requests++; return response; }),error=>{
   assert.equal(error.releaseCheckErrorCode,'rate_limited');
   assert.equal(safeReleaseCheckErrorCode(error),'rate_limited');
   return true;
  });
  assert.equal(requests,1);
 }
 assert.equal(safeReleaseCheckErrorCode(new Error('private release failure')),'check_failed');
});
test('reports only allowlisted names for missing updater modules', async()=>{
 const {safeUpdaterModuleFailureName}=await updater();
 const classify=error=>safeUpdaterModuleFailureName?.(error);
 const names=[
  classify(Object.assign(new Error("Cannot find package '@sigstore/tuf' imported from C:\\private\\app.asar\\src\\update-package.mjs"),{code:'ERR_MODULE_NOT_FOUND'})),
  classify(Object.assign(new Error('private raw exception'),{code:'ERR_MODULE_NOT_FOUND',url:'file:///C:/private/app.asar/src/update-release.mjs'})),
  classify(Object.assign(new Error("Cannot find package 'private-module' imported from C:\\private\\app.asar"),{code:'ERR_MODULE_NOT_FOUND'})),
  classify(Object.assign(new Error("Cannot find package 'sigstore' imported from C:\\private\\app.asar"),{code:'ERR_RUNTIME'})),
 ];
 assert.deepEqual(names,['@sigstore/tuf','unknown','unknown','unknown']);
 assert.doesNotMatch(JSON.stringify(names),/private|app\\.asar/);
});

test('does not infer a missing module from a nested importer URL', async () => {
 const {safeUpdaterModuleFailureName}=await updater();
 const error=Object.assign(new Error('private raw exception'),{
  code:'ERR_MODULE_NOT_FOUND',
  url:'file:///C:/private/app.asar/node_modules/minipass-pipeline/node_modules/minipass/index.js',
 });
 const moduleName=safeUpdaterModuleFailureName?.(error);
 assert.equal(moduleName,'unknown');
 assert.equal(JSON.stringify(moduleName).includes('private'),false);
});
