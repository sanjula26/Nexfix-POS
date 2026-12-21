const { app, BrowserWindow, session, ipcMain, clipboard, shell, safeStorage, dialog } = require('electron');
const { writeBufferFully } = require('./write-buffer.cjs');
const { parseStoredUpdaterDeviceCredential, buildUpdaterRequestHeaders, saveEncryptedUpdaterCredential, loadEncryptedUpdaterCredential, clearEncryptedUpdaterCredential } = require('./updater-credentials.cjs');
const path = require('path');
const { createNavigationGuard } = require('./navigation-security.cjs');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { createExitGuard } = require('./exitGuard.cjs');
const { saveVerifiedFile } = require('./verifiedBackupFile.cjs');

// Supabase/Cloudflare can negotiate HTTP/3/QUIC on Windows. This POS has
// repeatedly observed Chromium ERR_QUIC_PROTOCOL_ERROR on the updater path.
// Force the updater and renderer onto the reliable TCP-based HTTP path so a
// broken UDP/443/QUIC route cannot strand the update check or download.
app.commandLine.appendSwitch('disable-quic');

const isDev = !app.isPackaged;
const DEV_URL = process.env.NEXFIX_DEV_URL || 'http://localhost:5173/';
let autoUpdater = null;
let pendingUpdateInfo = null;
let updateDownloadActive = false;
let updateInstallScheduled = false;
let updateAuthToken = '';
let updateDeviceId = '';
let updateAuthMode = 'bearer';
let updateCheckPromise = null;
const UPDATE_CHECK_TIMEOUT_MS = 30 * 1000;
const UPDATE_FEED_URL = 'https://ocmzgamnehwbkuwkjdrr.supabase.co/functions/v1/desktop-updates';
const AUTH_PROTOCOL = 'nexfix';
let pendingAuthCallback = null;
const singleInstanceLock = app.requestSingleInstanceLock();
const exitGuard = createExitGuard({ initialQuitAllowed: !singleInstanceLock });

function emitAuthCallback(url){
  try{
    const parsed = new URL(url);
    if(parsed.protocol !== AUTH_PROTOCOL + ':' || parsed.hostname !== 'auth' || parsed.pathname !== '/callback') return;
    const code = parsed.searchParams.get('code')?.trim() || '';
    if(!code || code.length > 4096) return;
    const flowId = parsed.searchParams.get('sb_flow_id')?.trim() || '';
    pendingAuthCallback = { code, flowId: flowId || undefined };
    const win = getMainWindow();
    if(win && !win.isDestroyed()) win.webContents.send('auth:callback', pendingAuthCallback);
  }catch{}
}

if(!singleInstanceLock){
  app.quit();
}else{
  app.on('second-instance',(_event,commandLine)=>{
    const url = [...commandLine].reverse().find(value => typeof value === 'string' && value.toLowerCase().startsWith(AUTH_PROTOCOL + '://'));
    if(url) emitAuthCallback(url);
    const win = getMainWindow();
    if(win && !win.isDestroyed()){ if(win.isMinimized()) win.restore(); win.focus(); }
  });
}

function getMainWindow(){ return BrowserWindow.getAllWindows()[0] || null; }

function isTrustedRenderer(event){
  const frame=event?.senderFrame;
  if(!frame || frame!==event.sender.mainFrame) return false;
  return isAllowedNavigation(frame.url);
}

function getSecureRecoveryFile(){ return path.join(app.getPath('userData'),'nexfix-secure','cloud-updater-recovery.json'); }

function readSecureRecoveryFile(){
  try{
    if(!fs.existsSync(getSecureRecoveryFile())) return {};
    const raw=fs.readFileSync(getSecureRecoveryFile(),'utf8');
    const parsed=JSON.parse(raw);
    return parsed && typeof parsed==='object' ? parsed : {};
  }catch{return {};}
}

function writeSecureRecoveryFile(value){
  const dir=path.dirname(getSecureRecoveryFile());
  fs.mkdirSync(dir,{recursive:true});
  const tmp=getSecureRecoveryFile()+'.tmp';
  fs.writeFileSync(tmp,JSON.stringify(value),'utf8');
  fs.renameSync(tmp,getSecureRecoveryFile());
}
function sendUpdateEvent(type,payload={}){ const win=getMainWindow(); if(win&&!win.isDestroyed()) win.webContents.send('update:event',{type,...payload}); }

function restoreStoredUpdaterCredentials(){
  if(!safeStorage.isEncryptionAvailable()) return false;
  try{
    const encrypted=readSecureRecoveryFile().cloudUpdaterDeviceToken;
    if(typeof encrypted!=='string'||!encrypted) return false;
    const credential=parseStoredUpdaterDeviceCredential(safeStorage.decryptString(Buffer.from(encrypted,'base64')));
    if(!credential || !credential.deviceId) return false;
    updateAuthToken=credential.token;
    updateDeviceId=credential.deviceId;
    updateAuthMode='device';
    return true;
  }catch{
    return false;
  }
}

function configureUpdaterCredentials(){
  if (!autoUpdater) return false;
  const authorized = Boolean(updateAuthToken && updateDeviceId);

  // electron-updater reads requestHeaders from the updater instance. Passing
  // requestHeaders only to setFeedURL() does not reliably carry them into
  // manifest/download requests on installed clients.
  autoUpdater.requestHeaders = authorized
    ? buildUpdaterRequestHeaders(updateAuthToken, updateDeviceId, updateAuthMode)
    : null;

  autoUpdater.setFeedURL({
    provider: 'generic',
    url: `${UPDATE_FEED_URL}/`,
    useMultipleRangeRequest: false,
    // A metadata check must fail fast. A hung network request must never leave
    // the Settings UI stuck on "Checking..." indefinitely.
    timeout: UPDATE_CHECK_TIMEOUT_MS,
    publishAutoUpdate: false,
  });
  return authorized;
}

async function downloadDirectPrivateUpdate() {
  if (!updateAuthToken || !updateDeviceId) throw new Error('Update authorization is not ready.');
  const headers = buildUpdaterRequestHeaders(updateAuthToken, updateDeviceId, updateAuthMode);

  const manifestResponse = await fetch(`${UPDATE_FEED_URL}?download=1`, { headers });
  const manifestText = await manifestResponse.text();
  let manifest;
  try { manifest = JSON.parse(manifestText); } catch { manifest = null; }
  if (!manifestResponse.ok || !manifest?.ok || typeof manifest.url !== 'string' || !manifest.url) {
    throw new Error(manifest?.error || 'Could not authorize the direct private update download.');
  }

  const expectedSize = Number(manifest.size);
  const expectedHash = String(manifest.sha512 || '').trim();
  if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) throw new Error('Invalid installer size from the private update gateway.');
  if (!/^[a-f0-9]{128}$/i.test(expectedHash) && !/^[A-Za-z0-9+/]{86}==$/.test(expectedHash)) {
    throw new Error('Invalid installer SHA-512 from the private update gateway.');
  }

  const safeName = path.basename(String(manifest.name || 'Nexfix-POS-update.exe')).replace(/[^A-Za-z0-9._-]/g, '_');
  const tempDir = path.join(app.getPath('temp'), 'Nexfix-POS-Updater');
  fs.mkdirSync(tempDir, { recursive: true });
  const tempPath = path.join(tempDir, safeName + '.download');
  const installerPath = path.join(tempDir, safeName);
  try { fs.rmSync(tempPath, { force: true }); } catch {}
  try { fs.rmSync(installerPath, { force: true }); } catch {}

  const response = await fetch(manifest.url);
  if (!response.ok || !response.body) {
    throw new Error(`Private installer download failed (HTTP ${response.status}).`);
  }

  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength && contentLength !== expectedSize) {
    throw new Error(`Installer Content-Length mismatch. Expected ${expectedSize} bytes, received ${contentLength}.`);
  }

  const handle = await fs.promises.open(tempPath, 'w');
  const hash = crypto.createHash('sha512');
  const reader = response.body.getReader();
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buffer = Buffer.from(value);
      if (!buffer.length) continue;
      await writeBufferFully(handle, buffer, total);
      hash.update(buffer);
      total += buffer.length;
      sendUpdateEvent('progress', { percent: Math.min(99, (total / expectedSize) * 100) });
    }
  } finally {
    try { reader.releaseLock(); } catch {}
    await handle.close();
  }

  const digest = hash.digest();
  const actualHex = digest.toString('hex');
  const actualBase64 = digest.toString('base64');
  if (total !== expectedSize) throw new Error(`Installer size verification failed. Expected ${expectedSize} bytes, received ${total}.`);
  if (actualHex.toLowerCase() !== expectedHash.toLowerCase() && actualBase64 !== expectedHash) {
    throw new Error('Installer SHA-512 verification failed. The update was NOT installed.');
  }

  fs.renameSync(tempPath, installerPath);
  sendUpdateEvent('progress', { percent: 100 });
  return { version: String(manifest.version || ''), installerPath, installerName: safeName };
}

async function downloadPrivateCandidate(commitSha){
  if(!/^[a-f0-9]{40}$/i.test(String(commitSha||''))) throw new Error('Enter a full 40-character Git commit SHA.');
  if(!updateAuthToken||!updateDeviceId) throw new Error('Windows updater authorization is not ready.');
  const endpoint='https://ocmzgamnehwbkuwkjdrr.supabase.co/functions/v1/desktop-candidate-download?sha='+encodeURIComponent(commitSha.toLowerCase());
  const authHeaders=buildUpdaterRequestHeaders(updateAuthToken,updateDeviceId,updateAuthMode);
  const manifestResponse=await fetch(endpoint,{headers:authHeaders});
  const manifestText=await manifestResponse.text();
  let manifest;
  try{manifest=JSON.parse(manifestText);}catch{manifest=null;}
  if(!manifestResponse.ok||!manifest?.ok||manifest.sourceSha!==commitSha.toLowerCase()||typeof manifest.url!=='string'||!manifest.url){
    throw new Error(manifest?.error||'Private candidate could not be authorized for this commit.');
  }
  const expectedSize=Number(manifest.size);
  const expectedHash=String(manifest.sha512||'').trim();
  if(!Number.isSafeInteger(expectedSize)||expectedSize<=0)throw new Error('Candidate installer size is invalid.');
  if(!/^[a-f0-9]{128}$/i.test(expectedHash)&&!/^[A-Za-z0-9+/]{86}==$/.test(expectedHash))throw new Error('Candidate SHA-512 metadata is invalid.');
  let downloadUrl;
  try{downloadUrl=new URL(manifest.url);}catch{throw new Error('Private candidate download URL is invalid.');}
  if(downloadUrl.protocol!=='https:'||!/^[a-f0-9]{32}\.r2\.cloudflarestorage\.com$/i.test(downloadUrl.hostname)||downloadUrl.username||downloadUrl.password){
    throw new Error('Private candidate download URL is not an approved Cloudflare R2 address.');
  }
  const safeName=path.basename(String(manifest.name||'Nexfix-POS-candidate.exe')).replace(/[^A-Za-z0-9._-]/g,'_');
  const win=getMainWindow();
  const chosen=await dialog.showSaveDialog(win||undefined,{title:'Save private Nexfix candidate installer',defaultPath:safeName,buttonLabel:'Save candidate EXE',filters:[{name:'Windows installer',extensions:['exe']}]});
  if(chosen.canceled||!chosen.filePath)return {ok:false,canceled:true};
  const targetPath=path.resolve(chosen.filePath);
  const tempPath=targetPath+'.partial-'+process.pid+'-'+crypto.randomUUID();
  const backupPath=targetPath+'.previous-'+process.pid+'-'+crypto.randomUUID();
  const response=await fetch(downloadUrl.toString(),{redirect:'error'});
  if(!response.ok||!response.body)throw new Error('Private candidate download failed (HTTP '+response.status+').');
  const contentLength=Number(response.headers.get('content-length')||0);
  if(contentLength&&contentLength!==expectedSize)throw new Error('Candidate Content-Length mismatch.');
  const handle=await fs.promises.open(tempPath,'wx');
  const hash=crypto.createHash('sha512');
  const reader=response.body.getReader();
  let total=0;
  try{
    while(true){
      const {done,value}=await reader.read();
      if(done)break;
      const buffer=Buffer.from(value);
      if(!buffer.length)continue;
      await writeBufferFully(handle,buffer,total);
      hash.update(buffer);
      total+=buffer.length;
    }
    await handle.sync();
  }catch(error){
    try{await handle.close();}catch{}
    try{await fs.promises.rm(tempPath,{force:true});}catch{}
    try{reader.releaseLock();}catch{}
    throw error;
  }
  try{reader.releaseLock();}catch{}
  await handle.close();
  const digest=hash.digest();
  if(total!==expectedSize){await fs.promises.rm(tempPath,{force:true});throw new Error('Candidate size verification failed. Expected '+expectedSize+' bytes, received '+total+'.');}
  if(digest.toString('hex').toLowerCase()!==expectedHash.toLowerCase()&&digest.toString('base64')!==expectedHash){
    await fs.promises.rm(tempPath,{force:true});
    throw new Error('Candidate SHA-512 verification failed. The EXE was not saved as a verified candidate.');
  }
  let movedExisting=false;
  try{
    if(fs.existsSync(targetPath)){await fs.promises.rename(targetPath,backupPath);movedExisting=true;}
    await fs.promises.rename(tempPath,targetPath);
    if(movedExisting){try{await fs.promises.rm(backupPath,{force:true});}catch{}}
  }catch(error){
    try{if(movedExisting&&!fs.existsSync(targetPath))await fs.promises.rename(backupPath,targetPath);}catch{}
    try{await fs.promises.rm(tempPath,{force:true});}catch{}
    throw new Error('Verified candidate could not be saved to the selected folder: '+(error?.message||String(error)));
  }
  return {ok:true,path:targetPath,name:safeName,version:String(manifest.version||''),sourceSha:commitSha.toLowerCase(),size:total,sha512:digest.toString('hex')};
}

function setupAutoUpdater(){
  if(!app.isPackaged || process.platform!=='win32') return;
  try{
    ({autoUpdater}=require('electron-updater'));
    // Restore the encrypted per-device updater credential before the renderer
    // starts. The device token is the persistent authorization source of truth;
    // normal cloud login/session state must not be required on every restart or update.
    restoreStoredUpdaterCredentials();
    // Always point the updater at the private Supabase gateway. Never fall back
    // to the build-time GitHub provider before a signed-in session supplies
    // authorization headers.
    configureUpdaterCredentials();
    autoUpdater.autoDownload=false;
    // The private gateway resolves the active release to a short-lived private Cloudflare R2 URL.
    // Do not let electron-updater request a blockmap/differential payload that the
    // gateway does not publish.
    autoUpdater.disableDifferentialDownload=true;
    autoUpdater.autoInstallOnAppQuit=false;
    // Keep the Windows NSIS installer visible during this explicit update handoff.
    // Silent NSIS launches can be blocked by Windows process/security policy without
    // giving the user a visible installer, which looks exactly like "POS closed and
    // never reopened". Force the installed app to launch again after setup finishes.
    autoUpdater.autoRunAppAfterInstall=true;
    autoUpdater.on('checking-for-update',()=>sendUpdateEvent('checking'));
    autoUpdater.on('update-available',info=>{pendingUpdateInfo=info;sendUpdateEvent('available',{version:info.version});});
    autoUpdater.on('update-not-available',info=>{pendingUpdateInfo=null;sendUpdateEvent('not-available',{version:info?.version||app.getVersion()});});
    autoUpdater.on('download-progress',info=>sendUpdateEvent('progress',{percent:Number(info.percent||0)}));
    autoUpdater.on('before-quit-for-update',()=>sendUpdateEvent('installing',{version:pendingUpdateInfo?.version||''}));
    const updaterInstallLogFile=()=>path.join(app.getPath('userData'),'nexfix-secure','update-install.log');
    const logUpdaterInstall=(message)=>{
      try{
        const file=updaterInstallLogFile();
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.appendFileSync(file,'['+new Date().toISOString()+'] '+message+'\n','utf8');
      }catch{}
    };
    const spawnInstallerAndWaitForSpawn=({command,args,label})=>new Promise((resolve,reject)=>{
      logUpdaterInstall('Launching '+label+': '+command+' '+args.join(' '));
      let settled=false;
      let child;
      try{
        child=spawn(command,args,{detached:true,stdio:'ignore',windowsHide:true});
        child.once('spawn',()=>{
          if(settled)return;
          settled=true;
          child.unref();
          logUpdaterInstall(label+' process spawned successfully (pid='+child.pid+').');
          resolve(true);
        });
        child.once('error',error=>{
          if(settled)return;
          settled=true;
          logUpdaterInstall(label+' spawn failed: '+(error?.code||'')+' '+(error?.message||String(error)));
          reject(error);
        });
      }catch(error){
        if(!settled){
          settled=true;
          logUpdaterInstall(label+' synchronous spawn failed: '+(error?.message||String(error)));
          reject(error);
        }
      }
    });
    const handoffDownloadedInstaller=async()=>{
      if(!autoUpdater)throw new Error('Windows updater is unavailable.');
      const installerPath=typeof autoUpdater.installerPath==='string'?autoUpdater.installerPath:'';
      if(!installerPath)throw new Error('Downloaded update installer path is unavailable.');
      if(!fs.existsSync(installerPath))throw new Error('Downloaded update installer is missing: '+installerPath);
      const stat=fs.statSync(installerPath);
      if(!stat.isFile()||stat.size<=0)throw new Error('Downloaded update installer is empty or invalid.');
      const args=['--updated','/S','--force-run'];
      logUpdaterInstall('Verified downloaded installer: '+installerPath+' ('+stat.size+' bytes).');
      try{
        await spawnInstallerAndWaitForSpawn({command:installerPath,args,label:'NSIS updater'});
      }catch(firstError){
        // electron-updater itself falls back to elevate.exe for EACCES/UNKNOWN,
        // but its normal detached spawn resolves before a later async spawn error.
        // Do that fallback here while the POS is still alive, so a failed handoff
        // can never silently close the POS.
        const elevatePath=path.join(process.resourcesPath,'elevate.exe');
        if(!fs.existsSync(elevatePath))throw new Error('Windows installer launch failed: '+(firstError?.message||String(firstError)));
        try{
          await spawnInstallerAndWaitForSpawn({command:elevatePath,args:[installerPath,...args],label:'NSIS elevated fallback'});
        }catch(secondError){
          throw new Error('Windows installer launch failed. Direct launch: '+(firstError?.message||String(firstError))+'. Elevated fallback: '+(secondError?.message||String(secondError))+'.');
        }
      }
      sendUpdateEvent('installing',{version:pendingUpdateInfo?.version||''});
      logUpdaterInstall('Installer handoff confirmed. Quitting POS so NSIS can replace the installed files and relaunch the new version.');
      setImmediate(()=>app.quit());
    };
    autoUpdater.on('update-downloaded',info=>{
      pendingUpdateInfo=info; updateDownloadActive=false;
      sendUpdateEvent('downloaded',{version:info?.version||''});
      if(!updateInstallScheduled){
        updateInstallScheduled=true;
        setTimeout(()=>{
          void handoffDownloadedInstaller().catch(error=>{
            updateInstallScheduled=false;
            const message=error?.message||String(error);
            logUpdaterInstall('INSTALL HANDOFF FAILED: '+message);
            sendUpdateEvent('error',{message});
          });
        },600);
      }
    });
    autoUpdater.on('error',error=>{updateDownloadActive=false;updateInstallScheduled=false;sendUpdateEvent('error',{message:error?.message||String(error)});});
    ipcMain.handle('cloud-recovery:save',(event,payload)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      if(!safeStorage.isEncryptionAvailable()) return {ok:false,error:'OS secure storage is unavailable'};
      const email=typeof payload?.email==='string'?payload.email.trim().toLowerCase():'';
      const userId=typeof payload?.userId==='string'?payload.userId.trim():'';
      const refreshToken=typeof payload?.refreshToken==='string'?payload.refreshToken.trim():'';
      // Supabase refresh tokens are opaque credentials. Keep a generous
      // upper bound for future token formats while rejecting empty/absurd payloads.
      // Supabase refresh tokens are opaque credentials and their exact length is not a stable API contract.
      // Only reject missing or absurdly large values; never assume a minimum token length.
      if(!email || !userId || !refreshToken || refreshToken.length>16384) return {ok:false,error:'Invalid cloud recovery credential'};
      try{
        const encrypted=safeStorage.encryptString(JSON.stringify({email,userId,refreshToken,updatedAt:new Date().toISOString()})).toString('base64');
        // Merge into the existing secure record. The per-device updater token
        // lives beside the cloud recovery credential and must never be erased
        // merely because Supabase refresh-token state is refreshed.
        const current=readSecureRecoveryFile();
        writeSecureRecoveryFile({...current,version:2,cloudUpdaterRecovery:encrypted});
        return {ok:true};
      }catch(error){ return {ok:false,error:error?.message||String(error)}; }
    });
    ipcMain.handle('cloud-recovery:load',(event,email)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      if(!safeStorage.isEncryptionAvailable()) return {ok:false,error:'OS secure storage is unavailable'};
      const wanted=typeof email==='string'?email.trim().toLowerCase():'';
      if(!wanted) return {ok:false,error:'Cloud account email is required'};
      try{
        const encrypted=readSecureRecoveryFile().cloudUpdaterRecovery;
        if(typeof encrypted!=='string'||!encrypted) return {ok:true,found:false};
        const parsed=JSON.parse(safeStorage.decryptString(Buffer.from(encrypted,'base64')));
        if(!parsed || typeof parsed!=='object' || parsed.email!==wanted || typeof parsed.userId!=='string' || typeof parsed.refreshToken!=='string') return {ok:true,found:false};
        return {ok:true,found:true,userId:parsed.userId,refreshToken:parsed.refreshToken};
      }catch{return {ok:false,error:'Stored cloud recovery credential could not be opened'};}
    });
    ipcMain.handle('cloud-updater-token:save',(event,payload)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      if(!safeStorage.isEncryptionAvailable()) return {ok:false,error:'OS secure storage is unavailable'};
      const result=saveEncryptedUpdaterCredential(payload,safeStorage,readSecureRecoveryFile());
      if(!result.ok) return result;
      try{
        writeSecureRecoveryFile(result.record);
        return {ok:true};
      }catch(error){return {ok:false,error:error?.message||String(error)};}
    });
    ipcMain.handle('cloud-updater-token:load',(event)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      return loadEncryptedUpdaterCredential(readSecureRecoveryFile(),safeStorage);
    });
    ipcMain.handle('cloud-updater-token:clear',(event)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      try{
        const current=clearEncryptedUpdaterCredential(readSecureRecoveryFile());
        if(Object.keys(current).length===0){try{fs.rmSync(getSecureRecoveryFile(),{force:true});}catch{}}
        else writeSecureRecoveryFile(current);
        return {ok:true};
      }catch(error){return {ok:false,error:error?.message||String(error)};}
    });
    ipcMain.handle('cloud-recovery:clear',(event)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      try{
        const value=readSecureRecoveryFile();
        delete value.cloudUpdaterRecovery;
        if(Object.keys(value).length===0){try{fs.rmSync(getSecureRecoveryFile(),{force:true});}catch{}}
        else writeSecureRecoveryFile(value);
        return {ok:true};
      }catch(error){return {ok:false,error:error?.message||String(error)};}
    });
    ipcMain.handle('update:set-credentials',(event,payload)=>{
      if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
      const token=typeof payload?.token==='string'?payload.token.trim():'';
      const deviceId=typeof payload?.deviceId==='string'?payload.deviceId.trim():'';
      const mode=payload?.mode==='device'?'device':'bearer';
      // Supabase access tokens are opaque credentials; device updater tokens are
      // high-entropy 32-byte values encoded as 64 hex characters. Never assume
      // a JWT minimum length for the legacy bearer path.
      updateAuthToken=token && token.length<=16384?token:'';
      updateDeviceId=deviceId.length>=1&&deviceId.length<=200?deviceId:'';
      updateAuthMode=mode;
      pendingUpdateInfo=null;
      const ok=configureUpdaterCredentials();
      if(ok) setTimeout(checkNow,250);
      return {ok};
    });
    ipcMain.handle('update:clear-credentials',(event)=>{ if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'}; updateAuthToken=''; updateDeviceId=''; updateAuthMode='bearer'; pendingUpdateInfo=null; updateDownloadActive=false; updateInstallScheduled=false; configureUpdaterCredentials(); return {ok:true}; });
    ipcMain.handle('update:status',(event)=>{
      if(!isTrustedRenderer(event)) return {supported:true,authorized:false,available:false,error:'Untrusted renderer'};
      const authorized=Boolean(updateAuthToken&&updateDeviceId);
      return {
        supported:true,
        authorized,
        authorizationMode:authorized?updateAuthMode:'none',
        available:Boolean(pendingUpdateInfo),
        version:pendingUpdateInfo?.version||null,
        downloading:updateDownloadActive,
      };
    });
    const checkForUpdatesWithTimeout = async()=>{
      if(updateCheckPromise)return updateCheckPromise;
      updateCheckPromise=(async()=>{
        try{
          return await Promise.race([
            autoUpdater.checkForUpdates(),
            new Promise((_,reject)=>setTimeout(()=>reject(new Error(`Update check timed out after ${UPDATE_CHECK_TIMEOUT_MS/1000} seconds. Please check your internet connection and try again.`)),UPDATE_CHECK_TIMEOUT_MS)),
          ]);
        }finally{
          updateCheckPromise=null;
        }
      })();
      return updateCheckPromise;
    };
    ipcMain.handle('update:check',async(event)=>{
      if(!isTrustedRenderer(event)) return{supported:true,available:false,error:'Untrusted renderer'};
      if(!app.isPackaged||!autoUpdater)return{supported:false,available:false};
      if(!configureUpdaterCredentials())return{supported:true,available:false,error:'Update authorization is not ready.'};
      try{
        const result=await checkForUpdatesWithTimeout();
        return{supported:true,available:Boolean(result?.isUpdateAvailable),version:result?.updateInfo?.version||null};
      }catch(error){
        const message=error?.message||String(error);
        sendUpdateEvent('error',{message});
        return{supported:true,available:false,error:message};
      }
    });
    ipcMain.handle('update:downloadCandidate',async(event,commitSha)=>{
      if(!isTrustedRenderer(event))return{ok:false,error:'Untrusted renderer'};
      if(!app.isPackaged||process.platform!=='win32')return{ok:false,error:'Private candidate download is available only in the installed Windows POS.'};
      if(!configureUpdaterCredentials())return{ok:false,error:'Windows updater authorization is not ready.'};
      try{return await downloadPrivateCandidate(commitSha);}
      catch(error){return{ok:false,error:error?.message||'Private candidate download failed.'};}
    });
    ipcMain.handle('update:downloadAndInstall',async(event)=>{
      if(!isTrustedRenderer(event)) return{supported:true,started:false,error:'Untrusted renderer'};
      if(!app.isPackaged||process.platform!=='win32')return{supported:false,started:false};
      if(!configureUpdaterCredentials())return{supported:true,started:false,error:'Update authorization is not ready.'};
      if(updateDownloadActive||updateInstallScheduled)return{supported:true,started:false};
      try{
        if(!pendingUpdateInfo){
          const result=await checkForUpdatesWithTimeout();
          if(!result?.isUpdateAvailable)return{supported:true,started:false};
          pendingUpdateInfo=result.updateInfo;
        }

        // IMPORTANT: use electron-updater for the actual install handoff.
        // The private gateway already returns standard electron-updater YAML whose
        // installer URL is a short-lived, authorized Cloudflare R2 presigned URL.
        // This lets electron-updater own the Windows NSIS lifecycle and relaunch
        // instead of manually spawning a second PowerShell installer process.
        updateDownloadActive=true;
        sendUpdateEvent('progress',{percent:0});
        await autoUpdater.downloadUpdate();
        return{supported:true,started:true};
      }catch(error){
        updateDownloadActive=false;
        updateInstallScheduled=false;
        const message=error?.message||String(error);
        sendUpdateEvent('error',{message});
        return{supported:true,started:false,error:message};
      }
    });

    const AUTO_UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;
    let lastAutomaticUpdateCheckAt = 0;
    const checkNow=()=>{
      if(!configureUpdaterCredentials()) return;
      const now = Date.now();
      if (now - lastAutomaticUpdateCheckAt < AUTO_UPDATE_CHECK_INTERVAL_MS) return;
      lastAutomaticUpdateCheckAt = now;
      void checkForUpdatesWithTimeout().catch(()=>{});
    };
    // Share one hourly throttle across startup, credential refresh, timer and focus events.
    // The explicit Settings "Check for updates" action remains available on demand.
    setTimeout(checkNow,5000);
    setInterval(checkNow,AUTO_UPDATE_CHECK_INTERVAL_MS);
    app.on('browser-window-focus',checkNow);
  }catch(error){console.warn('[Nexfix updater] unavailable:',error?.message||error);}
}

const isAllowedNavigation = createNavigationGuard({
  isDev,
  devUrl: DEV_URL,
  rendererPath: path.join(__dirname, '..', 'dist', 'index.html'),
});

const CRYSTAL_HELPER_TIMEOUT_MS = 90 * 1000;
const CRYSTAL_MAX_REQUEST_BYTES = 12 * 1024 * 1024;
let crystalRenderActive = false;

function getCrystalHelperPath(){
  return app.isPackaged
    ? path.join(process.resourcesPath, 'crystal-helper', 'Nexfix.CrystalBridge.exe')
    : path.join(__dirname, '..', 'crystal-helper', 'out', 'Nexfix.CrystalBridge.exe');
}

function getCrystalTemplatesDirectory(){
  return app.isPackaged
    ? path.join(process.resourcesPath, 'crystal-reports', 'templates')
    : path.join(__dirname, '..', 'crystal-reports', 'templates');
}

function runCrystalBridge(request, timeoutMs = CRYSTAL_HELPER_TIMEOUT_MS){
  const helperPath = getCrystalHelperPath();
  if(process.platform !== 'win32') return Promise.reject(new Error('Crystal Reports is available only in the Windows desktop app.'));
  if(!fs.existsSync(helperPath)) return Promise.reject(new Error('Crystal bridge is not included in this build. Rebuild the Windows desktop app.'));
  const input = JSON.stringify(request);
  if(Buffer.byteLength(input, 'utf8') > CRYSTAL_MAX_REQUEST_BYTES) return Promise.reject(new Error('Crystal report data exceeds the 12 MB safety limit.'));
  return new Promise((resolve, reject)=>{
    let child;
    let stdout = '';
    let settled = false;
    let timer;
    const finish = (callback, value)=>{
      if(settled) return;
      settled = true;
      if(timer) clearTimeout(timer);
      callback(value);
    };
    try{
      child = spawn(helperPath, [], {
        cwd: app.getPath('userData'),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: {
          SystemRoot: process.env.SystemRoot || '',
          WINDIR: process.env.WINDIR || '',
          TEMP: app.getPath('temp'),
          TMP: app.getPath('temp'),
          PATH: process.env.PATH || '',
        },
      });
      timer = setTimeout(()=>{
        try{ child.kill(); }catch{}
        finish(reject, new Error('Crystal Reports timed out. No report was confirmed as exported.'));
      }, timeoutMs);
      child.stdout.on('data', chunk=>{
        stdout += chunk.toString('utf8');
        if(Buffer.byteLength(stdout, 'utf8') > 1024 * 1024){
          try{ child.kill(); }catch{}
          finish(reject, new Error('Crystal bridge returned an oversized response.'));
        }
      });
      child.once('error', error=>finish(reject, new Error('Crystal bridge could not start: ' + (error?.message || 'unknown error'))));
      child.once('close', code=>{
        if(settled) return;
        let response;
        try{ response = JSON.parse(stdout); }catch{
          finish(reject, new Error('Crystal bridge returned an invalid response (exit code ' + code + ').'));
          return;
        }
        if(code !== 0 || response?.ok !== true){
          finish(reject, new Error(response?.error || 'Crystal report operation failed.'));
          return;
        }
        finish(resolve, response);
      });
      child.stdin.on('error', ()=>{});
      child.stdin.end(input, 'utf8');
    }catch(error){
      finish(reject, new Error('Crystal bridge could not be launched: ' + (error?.message || 'unknown error')));
    }
  });
}

ipcMain.handle('crystal:status', async(event)=>{
  if(!isTrustedRenderer(event)) return { supported: true, helperAvailable: false, runtimeAvailable: false, availableReportIds: [], error: 'Untrusted renderer' };
  if(process.platform !== 'win32') return { supported: false, helperAvailable: false, runtimeAvailable: false, availableReportIds: [], error: 'Crystal Reports requires Windows x64.' };
  if(!fs.existsSync(getCrystalHelperPath())) return { supported: true, helperAvailable: false, runtimeAvailable: false, availableReportIds: [], error: 'Crystal bridge is not included in this build.' };
  try{
    const result = await runCrystalBridge({ action: 'health', templatesDirectory: getCrystalTemplatesDirectory() }, 15000);
    return {
      supported: true,
      helperAvailable: true,
      runtimeAvailable: result.runtimeAvailable === true,
      engineAssemblyVersion: result.engineAssemblyVersion || null,
      engineFileVersion: result.engineFileVersion || null,
      architecture: result.architecture || 'x64',
      availableReportIds: Array.isArray(result.availableReportIds) ? result.availableReportIds : [],
      error: result.runtimeAvailable === true ? '' : 'SAP Crystal Reports x64 .NET runtime was not detected.',
    };
  }catch(error){
    return { supported: true, helperAvailable: true, runtimeAvailable: false, availableReportIds: [], error: error?.message || 'Crystal runtime check failed.' };
  }
});

ipcMain.handle('crystal:export', async(event, payload)=>{
  if(!isTrustedRenderer(event)) return { ok: false, error: 'Untrusted renderer' };
  if(process.platform !== 'win32') return { ok: false, error: 'Crystal Reports requires Windows x64.' };
  if(crystalRenderActive) return { ok: false, error: 'A Crystal report is already being generated. Please wait.' };
  const reportId = typeof payload?.reportId === 'string' ? payload.reportId.trim() : '';
  const tables = payload?.tables;
  const format = typeof payload?.format === 'string' ? payload.format : 'pdf';
  const formats = {
    pdf: { extension: 'pdf', label: 'PDF document' },
    xls: { extension: 'xls', label: 'Excel 97-2003 workbook' },
    rtf: { extension: 'rtf', label: 'Rich Text Format' },
    doc: { extension: 'doc', label: 'Word 97-2003 document' },
  };
  const selectedFormat = Object.prototype.hasOwnProperty.call(formats, format) ? formats[format] : null;
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(reportId) || !selectedFormat || !Array.isArray(tables) || tables.length < 1 || tables.length > 8){
    return { ok: false, error: 'Invalid Crystal report request or export format.' };
  }
  let requestText;
  try{ requestText = JSON.stringify(tables); }catch{return { ok: false, error: 'Invalid Crystal report data.' };}
  if(Buffer.byteLength(requestText, 'utf8') > CRYSTAL_MAX_REQUEST_BYTES) return { ok: false, error: 'Crystal report data exceeds the 12 MB safety limit.' };

  crystalRenderActive = true;
  let tempOutputPath = '';
  try{
    const templatesDirectory = getCrystalTemplatesDirectory();
    const health = await runCrystalBridge({ action: 'health', templatesDirectory }, 15000);
    if(health.runtimeAvailable !== true) return { ok: false, error: 'SAP Crystal Reports x64 .NET runtime was not detected on this PC.' };
    if(!Array.isArray(health.availableReportIds) || (!health.availableReportIds.includes(reportId) && !health.availableReportIds.includes('*'))){
      return { ok: false, error: 'A reviewed Crystal .rpt template is not installed for this report yet.' };
    }
    const suggestedName = 'NexFix-' + reportId + '-' + new Date().toISOString().slice(0, 10) + '.' + selectedFormat.extension;
    const save = await dialog.showSaveDialog(getMainWindow(), {
      title: 'Save Crystal Reports ' + selectedFormat.label,
      defaultPath: path.join(app.getPath('documents'), suggestedName),
      filters: [{ name: selectedFormat.label, extensions: [selectedFormat.extension] }],
    });
    if(save.canceled || !save.filePath) return { ok: false, cancelled: true };
    const outputPath = path.resolve(save.filePath);
    if(path.extname(outputPath).toLowerCase() !== '.' + selectedFormat.extension) return { ok: false, error: 'Please choose a .' + selectedFormat.extension + ' file name.' };
    tempOutputPath = path.join(app.getPath('temp'), 'NexFix-Crystal-' + crypto.randomBytes(16).toString('hex') + '.' + selectedFormat.extension);
    const result = await runCrystalBridge({
      action: 'render',
      reportId,
      format,
      templatesDirectory,
      outputPath: tempOutputPath,
      tables,
    });
    if(!fs.existsSync(tempOutputPath) || fs.statSync(tempOutputPath).size <= 0) return { ok: false, error: 'Crystal Reports did not create a valid ' + selectedFormat.label + ' file.' };
    fs.copyFileSync(tempOutputPath, outputPath);
    return { ok: true, fileName: path.basename(outputPath), outputPath, outputBytes: result.outputBytes || fs.statSync(outputPath).size };
  }catch(error){
    return { ok: false, error: error?.message || ('Crystal ' + selectedFormat.label + ' export failed.') };
  }finally{
    if(tempOutputPath){ try{ fs.rmSync(tempOutputPath, { force: true }); }catch{} }
    crystalRenderActive = false;
  }
});
function createWindow(){
  const win=new BrowserWindow({width:1440,height:900,minWidth:1100,minHeight:700,backgroundColor:'#f5f6fb',icon:path.join(__dirname,'..','build','icon.ico'),show:false,frame:false,fullscreen:true,kiosk:true,autoHideMenuBar:true,webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,webSecurity:true}});
  // Intercept the native window close before Chromium destroys the renderer;
  // the renderer must confirm both Cloud sync and the daily Drive snapshot.
  win.on('close',(event)=>{if(exitGuard.shouldPreventQuit()){event.preventDefault();requestExitWithBackup();}});
  win.webContents.setWindowOpenHandler(({url})=>{
    if(isAllowedNavigation(url)) return {action:'allow'};
    try{
      const parsed=new URL(url);
      if(parsed.protocol==='https:' && parsed.hostname==='wa.me'){
        void shell.openExternal(url);
      }
    }catch{}
    return {action:'deny'};
  });
  win.webContents.on('will-navigate',(event,url)=>{if(!isAllowedNavigation(url))event.preventDefault();});
  win.webContents.on('will-redirect',(event,url)=>{if(!isAllowedNavigation(url))event.preventDefault();});
  const debugPackaged=app.isPackaged && process.env.NEXFIX_DEBUG==='1';
  win.webContents.on('did-fail-load',(_event,errorCode,errorDescription,validatedURL)=>{
    console.error(`[Nexfix renderer load failed] ${errorCode}: ${errorDescription} ${validatedURL}`);
    if(debugPackaged && !win.isDestroyed()) win.webContents.openDevTools({mode:'detach'});
  });
  if(debugPackaged){
    win.webContents.on('console-message',(_event,level,message,line,sourceId)=>{
      console.error(`[Nexfix renderer console] level=${level} ${message} (${sourceId}:${line})`);
    });
    win.webContents.on('dom-ready',()=>{if(!win.isDestroyed())win.webContents.openDevTools({mode:'detach'});});
  }
  win.once('ready-to-show',()=>{ win.setFullScreen(true); win.setKiosk(true); win.show(); });
  if(isDev){
    win.loadURL(DEV_URL).catch(error=>console.error('[Nexfix] Failed to load development URL:',error));
  }else{
    const indexPath=path.join(__dirname,'..','dist','index.html');
    const fs=require('fs');
    if(!fs.existsSync(indexPath)){
      console.error(`[Nexfix] Packaged renderer entry is missing: ${indexPath}`);
      win.show();
      return;
    }
    console.log(`[Nexfix] Loading packaged renderer: ${indexPath}`);
    win.loadFile(indexPath).catch(error=>console.error('[Nexfix] Failed to load packaged renderer:',error));
  }
}
ipcMain.handle('app:version',()=>app.getVersion());
ipcMain.handle('app:exit-cancel',(event)=>{ if(!isTrustedRenderer(event)) return false; return exitGuard.cancel(); });
ipcMain.handle('app:copy-text',(event,text)=>{if(!isTrustedRenderer(event))return false;if(typeof text!=='string'||!text.trim()||text.length>10000)return false;try{clipboard.writeText(text);return true;}catch{return false;}});
ipcMain.handle('app:open-external',async(event,url)=>{if(!isTrustedRenderer(event))return false;try{const parsed=new URL(url);if(parsed.protocol!=='https:')return false;await shell.openExternal(parsed.toString());return true;}catch{return false;}});
const requestExitWithBackup=()=>exitGuard.request(()=>BrowserWindow.getAllWindows()[0]);
ipcMain.handle('app:exit',(event)=>{ if(!isTrustedRenderer(event)) return false; requestExitWithBackup(); return true; });
ipcMain.handle('backup:save-verified',async(event,payload)=>{
  if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
  const kind=payload?.kind;
  const fileName=payload?.fileName;
  const content=payload?.content;
  if(kind!=='backup'&&kind!=='recovery-key') return {ok:false,error:'Invalid backup file type'};
  if(typeof fileName!=='string'||path.basename(fileName)!==fileName||fileName.length>120) return {ok:false,error:'Invalid backup file name'};
  if(kind==='recovery-key'&&fileName!=='RECOVERY_KEY.txt') return {ok:false,error:'Invalid Recovery Key file name'};
  if(kind==='backup'&&!/^[A-Za-z0-9._-]+\.json$/i.test(fileName)) return {ok:false,error:'Invalid backup file name'};
  if(typeof content!=='string'||!content.length||Buffer.byteLength(content,'utf8')>250*1024*1024) return {ok:false,error:'Backup content is empty or exceeds the 250 MB safety limit'};
  const win=getMainWindow();
  const filters=kind==='recovery-key'?[{name:'Text file',extensions:['txt']}]:[{name:'Nexfix encrypted backup',extensions:['json']}];
  const chosen=await dialog.showSaveDialog(win||undefined,{title:kind==='recovery-key'?'Export Nexfix Recovery Key':'Save verified Nexfix backup',defaultPath:fileName,buttonLabel:'Save verified file',filters});
  if(chosen.canceled||!chosen.filePath) return {ok:false,canceled:true};
  try{
    const saved=saveVerifiedFile({targetPath:chosen.filePath,content});
    return {ok:true,name:path.basename(chosen.filePath),size:saved.size,sha256:saved.sha256};
  }catch(error){
    return {ok:false,error:error?.message||'Backup file could not be saved and verified'};
  }
});

function safeExitBackupFolderConfigPath() {
  return path.join(app.getPath('userData'), 'safe-exit-backup-folder.json');
}

function readConfiguredSafeExitBackupFolder() {
  try {
    const parsed = JSON.parse(fs.readFileSync(safeExitBackupFolderConfigPath(), 'utf8'));
    return typeof parsed.folderPath === 'string' && parsed.folderPath.trim()
      ? path.resolve(parsed.folderPath)
      : null;
  } catch {
    return null;
  }
}

function safeExitFolderInfo(folderPath) {
  let available = false;
  try {
    available = Boolean(folderPath && fs.existsSync(folderPath) && fs.statSync(folderPath).isDirectory());
  } catch {
    available = false;
  }
  const appDataRoot = path.parse(path.resolve(app.getPath('userData'))).root.toLowerCase();
  const folderRoot = folderPath ? path.parse(path.resolve(folderPath)).root.toLowerCase() : '';
  return { folderPath: folderPath || null, available, sameVolume: available ? folderRoot === appDataRoot : null };
}

ipcMain.handle('safe-exit:get-folder', (event) => {
  if (!isTrustedRenderer(event)) return { ok: false, error: 'Untrusted renderer' };
  return { ok: true, ...safeExitFolderInfo(readConfiguredSafeExitBackupFolder()) };
});

ipcMain.handle('safe-exit:choose-folder', async (event) => {
  if (!isTrustedRenderer(event)) return { ok: false, error: 'Untrusted renderer' };
  const result = await dialog.showOpenDialog(getMainWindow() || undefined, {
    title: 'Choose a local recovery backup folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths?.[0]) return { ok: false, canceled: true };
  const folderPath = path.resolve(result.filePaths[0]);
  try {
    if (!fs.statSync(folderPath).isDirectory()) return { ok: false, error: 'The selected location is not a folder.' };
    fs.writeFileSync(safeExitBackupFolderConfigPath(), JSON.stringify({ version: 1, folderPath }, null, 2), { encoding: 'utf8', mode: 0o600 });
    return { ok: true, ...safeExitFolderInfo(folderPath) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Could not save the recovery folder setting.' };
  }
});

ipcMain.handle('safe-exit:save-verified', (event, payload) => {
  if (!isTrustedRenderer(event)) return { ok: false, error: 'Untrusted renderer' };
  const fileName = typeof payload?.fileName === 'string' ? payload.fileName : '';
  const content = typeof payload?.content === 'string' ? payload.content : '';
  if (!/^[A-Za-z0-9._-]{1,120}\.json$/i.test(fileName) || fileName.includes('..')) {
    return { ok: false, error: 'Invalid recovery file name.' };
  }
  if (!content || Buffer.byteLength(content, 'utf8') > 256 * 1024 * 1024) {
    return { ok: false, error: 'Recovery file content is empty or exceeds the safe size limit.' };
  }

  const configuredFolder = readConfiguredSafeExitBackupFolder();
  let warning = '';
  if (configuredFolder && safeExitFolderInfo(configuredFolder).available) {
    try {
      const targetPath = path.join(configuredFolder, fileName);
      const saved = saveVerifiedFile({ targetPath, content });
      const info = safeExitFolderInfo(configuredFolder);
      return {
        ok: true, verified: true, name: fileName, size: saved.size, sha256: saved.sha256,
        filePath: targetPath, folderPath: configuredFolder, locationKind: 'selected-folder',
        sameVolume: info.sameVolume,
        warning: info.sameVolume ? 'The selected folder is on the same drive as the POS app. An external drive is safer.' : '',
      };
    } catch (error) {
      warning = 'The selected recovery folder could not be verified; a same-drive AppData fallback was attempted. ' +
        (error instanceof Error ? error.message : '');
    }
  } else {
    warning = configuredFolder
      ? 'The configured recovery folder is unavailable; a same-drive AppData fallback was attempted.'
      : 'No separate recovery folder is configured; a same-drive AppData fallback was attempted.';
  }

  try {
    const fallbackFolder = path.join(app.getPath('userData'), 'recovery-backups');
    fs.mkdirSync(fallbackFolder, { recursive: true });
    const targetPath = path.join(fallbackFolder, fileName);
    const saved = saveVerifiedFile({ targetPath, content });
    return {
      ok: true, verified: true, name: fileName, size: saved.size, sha256: saved.sha256,
      filePath: targetPath, folderPath: fallbackFolder, locationKind: 'app-data-fallback',
      sameVolume: true, warning,
    };
  } catch (error) {
    return { ok: false, error: (warning ? warning + ' ' : '') + (error instanceof Error ? error.message : 'Local recovery file could not be saved and verified.') };
  }
});

ipcMain.handle('app:exit-ready',(event,backupConfirmed)=>{
  if(!isTrustedRenderer(event)) return false;
  const confirmation=exitGuard.confirm(backupConfirmed);
  if(!confirmation.accepted)return false;
  if(confirmation.quit)app.quit();
  return true;
});
app.on('before-quit',(event)=>{
  if(!exitGuard.shouldPreventQuit())return;
  event.preventDefault();
  requestExitWithBackup();
});

function isCloudAuthStorageKey(key){
  return typeof key==='string' && key.length<=120 && /^sb-[a-z0-9-]+-auth-token(?:-code-verifier)?$/.test(key);
}
ipcMain.handle('cloud-auth-storage:get',(event,key)=>{
  if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
  if(!isCloudAuthStorageKey(key)) return {ok:false,error:'Invalid cloud session storage key'};
  if(!safeStorage.isEncryptionAvailable()) return {ok:false,error:'OS secure storage is unavailable'};
  try{
    const records=readSecureRecoveryFile().cloudAuthStorage;
    const encrypted=records && typeof records==='object' ? records[key] : null;
    if(typeof encrypted!=='string'||!encrypted) return {ok:true,found:false};
    return {ok:true,found:true,value:safeStorage.decryptString(Buffer.from(encrypted,'base64'))};
  }catch(error){return {ok:false,error:error?.message||'Stored cloud session could not be opened'};}
});
ipcMain.handle('cloud-auth-storage:set',(event,payload)=>{
  if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
  const key=payload?.key;
  const value=payload?.value;
  if(!isCloudAuthStorageKey(key)||typeof value!=='string'||value.length>200000) return {ok:false,error:'Invalid cloud session storage payload'};
  if(!safeStorage.isEncryptionAvailable()) return {ok:false,error:'OS secure storage is unavailable'};
  try{
    const current=readSecureRecoveryFile();
    const records=current.cloudAuthStorage&&typeof current.cloudAuthStorage==='object'?{...current.cloudAuthStorage}:{};
    records[key]=safeStorage.encryptString(value).toString('base64');
    writeSecureRecoveryFile({...current,version:2,cloudAuthStorage:records});
    return {ok:true};
  }catch(error){return {ok:false,error:error?.message||'Cloud session could not be stored securely'};}
});
ipcMain.handle('cloud-auth-storage:remove',(event,key)=>{
  if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
  if(!isCloudAuthStorageKey(key)) return {ok:false,error:'Invalid cloud session storage key'};
  try{
    const current=readSecureRecoveryFile();
    const records=current.cloudAuthStorage&&typeof current.cloudAuthStorage==='object'?{...current.cloudAuthStorage}:{};
    delete records[key];
    if(Object.keys(records).length) current.cloudAuthStorage=records;
    else delete current.cloudAuthStorage;
    if(Object.keys(current).length===0){try{fs.rmSync(getSecureRecoveryFile(),{force:true});}catch{}}
    else writeSecureRecoveryFile(current);
    return {ok:true};
  }catch(error){return {ok:false,error:error?.message||'Cloud session could not be cleared'};}
});


ipcMain.handle('cloud-auth-signout:get',(event)=>{
  if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
  try { return {ok:true,signedOut:readSecureRecoveryFile().cloudAuthSignedOut===true}; }
  catch(error){ return {ok:false,error:error?.message||'Cloud sign-out status could not be read'}; }
});
ipcMain.handle('cloud-auth-signout:set',(event,signedOut)=>{
  if(!isTrustedRenderer(event)) return {ok:false,error:'Untrusted renderer'};
  if(typeof signedOut!=='boolean') return {ok:false,error:'Invalid cloud sign-out status'};
  try {
    const current=readSecureRecoveryFile();
    if(signedOut) current.cloudAuthSignedOut=true;
    else delete current.cloudAuthSignedOut;
    if(Object.keys(current).length===0){try{fs.rmSync(getSecureRecoveryFile(),{force:true});}catch{}}
    else writeSecureRecoveryFile(current);
    return {ok:true};
  } catch(error){return {ok:false,error:error?.message||'Cloud sign-out status could not be saved'};}
});


ipcMain.handle('crystal:preview', async(event, payload)=>{
  if(!isTrustedRenderer(event)) return { ok: false, error: 'Untrusted renderer' };
  if(process.platform !== 'win32') return { ok: false, error: 'Crystal Reports requires Windows x64.' };
  if(crystalRenderActive) return { ok: false, error: 'A Crystal report is already being generated or previewed. Please wait.' };
  const reportId = typeof payload?.reportId === 'string' ? payload.reportId.trim() : '';
  const tables = payload?.tables;
  const title = typeof payload?.title === 'string' ? payload.title.slice(0, 180) : 'NexFix Crystal Reports';
  if(!/^[A-Za-z0-9_-]{1,80}$/.test(reportId) || !Array.isArray(tables) || tables.length < 1 || tables.length > 8){
    return { ok: false, error: 'Invalid Crystal preview request.' };
  }
  let requestText;
  try{ requestText = JSON.stringify(tables); }catch{return { ok: false, error: 'Invalid Crystal report data.' };}
  if(Buffer.byteLength(requestText, 'utf8') > CRYSTAL_MAX_REQUEST_BYTES) return { ok: false, error: 'Crystal report data exceeds the 12 MB safety limit.' };

  crystalRenderActive = true;
  try{
    const templatesDirectory = getCrystalTemplatesDirectory();
    const health = await runCrystalBridge({ action: 'health', templatesDirectory }, 15000);
    if(health.runtimeAvailable !== true) return { ok: false, error: 'SAP Crystal Reports x64 .NET runtime was not detected on this PC.' };
    if(!Array.isArray(health.availableReportIds) || (!health.availableReportIds.includes(reportId) && !health.availableReportIds.includes('*'))){
      return { ok: false, error: 'A reviewed Crystal .rpt template is not installed for this report yet.' };
    }
    const result = await runCrystalBridge({
      action: 'preview',
      reportId,
      title,
      templatesDirectory,
      tables,
    }, 4 * 60 * 60 * 1000);
    return { ok: true, closed: result.closed === true };
  }catch(error){
    return { ok: false, error: error?.message || 'Crystal preview failed.' };
  }finally{
    crystalRenderActive = false;
  }
});

app.whenReady().then(()=>{
  if(process.platform==='win32' && app.isPackaged){
    try{ app.setAsDefaultProtocolClient(AUTH_PROTOCOL); }catch{}
  }
  const startupAuthUrl = process.argv.find(value => typeof value === 'string' && value.toLowerCase().startsWith(AUTH_PROTOCOL + '://'));
  if(startupAuthUrl) emitAuthCallback(startupAuthUrl);
  session.defaultSession.setPermissionRequestHandler((webContents,permission,callback)=>callback(permission==='camera'&&isAllowedNavigation(webContents.getURL())));
  setupAutoUpdater(); createWindow();
  app.on('activate',()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});
});
app.on('window-all-closed',()=>{if(process.platform!=='darwin')app.quit();});
