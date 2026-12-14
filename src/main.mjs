import { app, BrowserWindow, ipcMain, dialog } from 'electron';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { CodexBridge } from './codex.mjs';
import { executeGameTool } from './game-tools.mjs';
import { createWorldServer } from './server.mjs';
import { DATA_DIRECTORY, loadSettings, saveSettings } from './settings.mjs';
import { findCodex } from './codex-discovery.mjs';
const userData = process.env.TUS_DATA_DIR ? path.resolve(process.env.TUS_DATA_DIR) : path.join(app.getPath('appData'),DATA_DIRECTORY);
mkdirSync(userData,{recursive:true});
app.setPath('userData',userData);
const here = path.dirname(fileURLToPath(import.meta.url));
let win, bridge, localServer, connectedWorld;
if (!app.requestSingleInstanceLock()) app.quit();
const settings = () => loadSettings(app.getPath('userData'));
function assertSender(event) { if(event.sender !== win.webContents) throw new Error('Untrusted sender'); }
function handle(name, fn) { ipcMain.handle(name, (event,...args) => { assertSender(event); return fn(...args); }); }
function serverUrl(value) { const u = new URL(value); if(!['http:','https:'].includes(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Error('Use an HTTP(S) server origin without credentials or paths'); return u.origin; }
app.whenReady().then(async()=>{
  await mkdir(app.getPath('userData'), {recursive:true});
  await settings(); // Validate existing data before starting; never silently reset it.
  // A fresh local token is session-only and never enables LAN access.
  const localToken = randomBytes(32).toString('hex');
  localServer = await createWorldServer({dataPath:path.join(app.getPath('userData'),'world.json'),users:{[localToken]:{id:'local-player',role:'admin'}},host:'127.0.0.1',port:4317});
  await new Promise((resolve,reject)=>localServer.once('error',reject).listen(0,'127.0.0.1',resolve));
  const localUrl = `http://127.0.0.1:${localServer.address().port}`;
  handle('settings:load', async()=>{const current=await settings();return {...current,serverUrl:current.serverUrl||localUrl,token:current.serverUrl?'':localToken};});
  handle('settings:save', async(s)=>{ const clean={workspacePath:String(s.workspacePath||''),codexPath:String(s.codexPath||''),serverUrl:serverUrl(s.serverUrl||localUrl) === localUrl ? '' : serverUrl(s.serverUrl),threadId:String(s.threadId||'')}; await saveSettings(app.getPath('userData'),clean); });
  handle('codex:find',()=>findCodex());
  handle('path:choose',async(kind)=>{if(!['workspace','codex'].includes(kind)) throw new Error('Unsupported path choice');const result=await dialog.showOpenDialog(win,{title:kind==='workspace'?'Choose game repository':'Choose Codex executable',properties:[kind==='workspace'?'openDirectory':'openFile']});return result.canceled?null:result.filePaths[0];});
  handle('world:request', async({serverUrl:url,token,method='GET',path:route,body})=>{
    const allowedMethods = { '/state': ['GET'], '/catalog': ['GET'], '/command': ['POST'], '/schema': ['POST'], '/preview': ['POST'], '/action': ['POST'] };
    if(!allowedMethods[route]?.includes(method)) throw new Error('Unsupported world request');
    const response=await fetch(serverUrl(url)+route,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json'},body:method==='POST'?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000),redirect:'error'});
    const result=await response.json(); if(!response.ok) throw new Error(result.message||result.error||`HTTP ${response.status}`); return result;
  });
  handle('codex:disconnect',async()=>{await bridge?.stop(); bridge=null; connectedWorld=null;});
  handle('codex:connect',async(s)=>{
    if(bridge) await bridge.stop();
    connectedWorld={url:serverUrl(s.serverUrl),token:String(s.token||'')};
    bridge=new CodexBridge();
    const currentBridge = bridge;
    const world = {...connectedWorld};
    bridge.on('event',async event=>{
      if (currentBridge !== bridge) return;
      if(event.type !== 'tool') { win?.webContents.send('codex:event',event); return; }
      const call = {id:event.id,threadId:event.threadId,turnId:event.turnId,name:event.name,arguments:event.arguments};
      win?.webContents.send('codex:event',{type:'tool-start',...call});
      const result = await executeGameTool(event,world);
      if (currentBridge === bridge) win?.webContents.send('codex:event',{type:'tool-result',...call,result});
      try { currentBridge.respond(event.id,result); } catch { /* Turn may have been interrupted. */ }
    });
    bridge.on('error',error=>win?.webContents.send('codex:event',{type:'error',message:error.message}));
    const result=await bridge.start({codexPath:s.codexPath,workspacePath:s.workspacePath,threadId:s.threadId||undefined,newGameThread:!!s.newGameThread});
    return result;
  });
   handle('codex:send',async text=>{if(!bridge) throw new Error('Connect Codex first');if(typeof text !== 'string'||text.length>32000)throw new Error('Prompt too long'); const guide = `You are the player's companion in The Unfinished Shapes. Act only on this request. Use world_state to inspect the world. When available, use world_catalog, then world_schema and world_action with the exact world ID and catalog version. world_action returns a preview only; the server is not changed until the player clicks Apply in the client. If a resumed conversation lacks those tools, use its existing world_build or build variant of world_command; those legacy calls also return a preview only. Never invoke an unavailable tool or write around the Apply button. A preview is not a completed build. Manual Place is a separate action the player can take in the client. Move, update and remove remain world_command actions; the server enforces identity, role, ownership and coordinates. If a catalog action is unsupported, explain the fixed error and do not start repository development or modify files. Never create a new conversation automatically. A resumed conversation retains its original tool definitions and history; the player may explicitly create a new game conversation for updated tools, and the old conversation remains preserved. Do not assume a source change is deployed. Answer in the player's language.\n\nPlayer request: `; return bridge.send(guide+text);});
  handle('codex:interrupt',()=>bridge?.interrupt());
  handle('codex:respond',(id,result)=>bridge?.respond(id,result));
  win=new BrowserWindow({width:1440,height:940,minWidth:1000,minHeight:700,backgroundColor:'#131c24',webPreferences:{preload:path.join(here,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}});
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',(event)=>event.preventDefault());
  await win.loadFile(path.join(here,'index.html'));
}).catch(error=>{dialog.showErrorBox('The Unfinished Shapes could not start',error.message+'\nYour saved settings and world have not been reset.');app.quit();});
app.on('window-all-closed',()=>app.quit());
app.on('before-quit',()=>{bridge?.stop();localServer?.close();});
