import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

const system='C:\\Windows\\System32';
const profile=/^C:\\TUS-Lab-[0-9a-f]{12}\\profile$/;
export function newLabProfile(directory) {
  if (process.platform!=='win32' || process.arch!=='x64' || !profile.test(directory)) return false;
  try { mkdirSync(directory); return true; } catch { return false; }
}

// Only a fresh directory directly under C:\ is supported. Check the actual OS
// drive and the 64-bit policy view even with a sanitized child environment.
const inspect=String.raw`
$ErrorActionPreference='Stop'
if (![Environment]::Is64BitProcess -or [Environment]::SystemDirectory -ine 'C:\Windows\System32') { throw 'OS' }
$machine=[Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine','Registry64')
$policies=$machine.OpenSubKey('SOFTWARE\Policies')
if ($null -eq $policies -or ($policies.GetSubKeyNames() -contains 'opencode')) { throw 'Policy' }
$policies.Dispose()
$machine.Dispose()
$root=$env:TUS_ROOT
$work=$env:TUS_WORK
$archive="$root\opencode-windows-x64.zip"
foreach ($p in @('C:\','C:\ProgramData',$root,"$root\profile",$work,"$work\scene",$archive)) {
  $item=Get-Item -LiteralPath $p -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirect' }
}
if ([IO.Directory]::GetFileSystemEntries('C:\ProgramData','opencode').Length -ne 0) { throw 'System config' }
foreach ($p in @('C:\',$root,$work,"$work\scene")) {
  foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($p)) {
    if ([IO.Path]::GetFileName($entry).TrimEnd([char[]]' .') -match '^(\.git|\.agents|\.claude|\.opencode|opencode\.jsonc?|AGENTS\.md|CLAUDE\.md|CONTEXT\.md)$') { throw 'Ancestor' }
  }
}
`;
const extract=String.raw`
Add-Type -AssemblyName System.IO.Compression
$file=[IO.File]::OpenRead($archive)
try {
  $digest=[BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($file)).Replace('-','')
  if ($digest -ine 'f0714eb89b2dc8390b75f1a739f7ac6bd1a873b046db6673672dd9d8d939f1c2') { throw 'Archive' }
  $file.Position=0
  $zip=[IO.Compression.ZipArchive]::new($file)
  $exe=$zip.GetEntry('opencode.exe').Open()
  $out=[IO.File]::Open("$work\opencode.exe",'CreateNew','Write','None')
  try { $exe.CopyTo($out) } finally { $out.Dispose(); $exe.Dispose(); $zip.Dispose() }
} finally { $file.Dispose() }
`;

export function environment(work,config) {
  const home=work+'\\home';
  return {
    SystemRoot:'C:\\Windows',windir:'C:\\Windows',PATH:system,
    HOME:home,USERPROFILE:home,APPDATA:home+'\\roaming',LOCALAPPDATA:home+'\\local',
    TEMP:work,TMP:work,TMPDIR:work,XDG_DATA_HOME:home+'\\data',XDG_STATE_HOME:home+'\\state',
    XDG_CONFIG_HOME:home+'\\config',XDG_CACHE_HOME:home+'\\cache',
    OPENCODE_CONFIG_PROJECT_DISABLE:'1',OPENCODE_DISABLE_CLAUDE_CODE:'1',
    OPENCODE_DISABLE_MODELS_FETCH:'1',OPENCODE_CONFIG_CONTENT:JSON.stringify(config)
  };
}

export async function launchWindows(directory,config,signal) {
  if (process.platform!=='win32' || process.arch!=='x64' || !profile.test(directory)) throw new Error('Lab only');
  const root=path.dirname(directory);
  const work=await mkdtemp(path.join(root,'run-'));
  const cwd=path.join(work,'scene');
  const cleanup=()=>rm(work,{recursive:true,force:true,maxRetries:10,retryDelay:200});
  try {
    await mkdir(cwd);
    await mkdir(path.join(work,'home'));
    const env=environment(work,config);
    const {stdout,stderr}=await promisify(execFile)(system+'\\WindowsPowerShell\\v1.0\\powershell.exe',
      ['-NoLogo','-NoProfile','-NonInteractive','-Command',inspect+extract+inspect+"'clean'"],
      {cwd,windowsHide:true,signal,timeout:30000,env:{...environment(work,{}),TUS_ROOT:root,TUS_WORK:work}});
    if (stderr || stdout.trim()!=='clean') throw new Error('Lab inspection failed');
    signal.throwIfAborted();
    const child=spawn(path.join(work,'opencode.exe'),['acp'],{cwd,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
    return {child,cwd,cleanup};
  } catch {
    await cleanup();
    throw new Error('OpenCode lab unavailable.');
  }
}
