import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {cleanSettings,loadSettings,saveSettings} from '../src/settings.mjs';

test('legacy update channel values are ignored and removed on save',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'tus-legacy-update-channel-'));
 try{
  await writeFile(path.join(dir,'settings.json'),JSON.stringify({schemaVersion:1,updateChannel:{legacy:'prerelease'},workspacePath:'/saved-workspace'}));
  const loaded=await loadSettings(dir);
  assert.equal(loaded.workspacePath,'/saved-workspace');
  assert.equal(Object.hasOwn(loaded,'updateChannel'),false);
  await saveSettings(dir,loaded);
  assert.equal(Object.hasOwn(await loadSettings(dir),'updateChannel'),false);
  assert.equal(Object.hasOwn(cleanSettings({updateChannel:'preview'}),'updateChannel'),false);
 }finally{await rm(dir,{recursive:true,force:true});}
});
