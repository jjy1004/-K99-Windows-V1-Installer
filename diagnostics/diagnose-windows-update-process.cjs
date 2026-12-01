'use strict';
// Reads verified existing binaries. Does not build or publish an installer.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawn,spawnSync,execFileSync}=require('node:child_process');
const {pipeline}=require('node:stream/promises'),{Readable}=require('node:stream');
if(process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true'||!process.env.RUNNER_TEMP)
  throw Error('폐기 가능한 GitHub Windows 실행기에서만 진단합니다.');
const root=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'k99-update-process-'));
const output=path.resolve('generated-artifacts/update-process-diagnostics');fs.mkdirSync(output,{recursive:true});
const modulePath=path.resolve('update-test/artifacts/k99-windows/electron/manual-update.cjs');
const worker=path.join(__dirname,'windows-update-process-probe.cjs');
const report={diagnosticOnly:true,installerBuilt:false,installerExecuted:false,releasePublished:false,
  moduleSHA256:crypto.createHash('sha256').update(fs.readFileSync(modulePath)).digest('hex'),hosts:[]};
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const quote=s=>"'"+String(s).replace(/'/g,"''")+"'";
function ps(script){
  const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    {encoding:'utf8',timeout:30000});return {code:r.status,stdout:r.stdout,stderr:r.stderr,error:r.error?.message};
}
async function json(url){const r=await fetch(url,{signal:AbortSignal.timeout(45000)});if(!r.ok)throw Error('진단 자료 조회 실패 '+r.status);return r.json();}
async function download(url,file){
  const r=await fetch(url,{signal:AbortSignal.timeout(180000)});if(!r.ok)throw Error('진단 바이너리 조회 실패 '+r.status);
  await pipeline(Readable.fromWeb(r.body),fs.createWriteStream(file,{flags:'wx'}));
}
function hash(file){return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');}
function extract(args){
  const result=spawnSync('7z',args,{encoding:'utf8',timeout:120000});
  if(result.error||result.status!==0)throw Error('기존 바이너리 압축 해제 실패: '+(result.error?.message||result.stderr));
}
async function runHost(executable,host){
  const directory=path.join(root,host);fs.mkdirSync(directory,{recursive:true});
  const log=fs.openSync(path.join(directory,'parent.log'),'a');
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  let args=[worker,host,directory,modulePath];
  if(host==='electron'){
    const entry=path.join(directory,'entry.cjs');
    fs.writeFileSync(entry,`require(${JSON.stringify(worker)}).runElectron(${JSON.stringify({root:directory,modulePath})}).catch(error=>{console.error(error.stack);process.exit(1)});`);
    args=[entry,'--disable-gpu'];
  }
  const child=spawn(executable,args,{stdio:['ignore',log,log],env});
  fs.closeSync(log);
  let ended=false,code=null;child.on('exit',c=>{code=c;ended=true;});
  child.on('error',error=>{ended=true;report.hosts.push({host,error:error.message});});
  const deadline=Date.now()+190000;
  while(!ended&&Date.now()<deadline)await sleep(250);
  if(!ended){child.kill();throw Error(host+' 부모 진단 시간 초과');}
  const resultFile=path.join(directory,'result.json');
  if(!fs.existsSync(resultFile))throw Error(host+' 결과 없음: '+fs.readFileSync(path.join(directory,'parent.log'),'utf8'));
  const result={...JSON.parse(fs.readFileSync(resultFile,'utf8')),parentExitCode:code};
  await collectSurvival(result,directory);report.hosts.push(result);
}
async function collectSurvival(result,directory){
  const file=path.join(directory,'exit-probe-finished.json'),end=Date.now()+10000;
  while(!fs.existsSync(file)&&Date.now()<end)await sleep(100);
  if(result.survival)result.survival.finishedAfterParentExit=fs.existsSync(file);
  if(fs.existsSync(file))result.survival.completed=JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
}
async function rpc(url){
  const socket=new WebSocket(url),pending=new Map();let sequence=0;
  await new Promise((resolve,reject)=>{socket.onopen=resolve;socket.onerror=reject;});
  socket.onmessage=event=>{const message=JSON.parse(event.data);const item=pending.get(message.id);
    if(item){pending.delete(message.id);message.error?item.reject(Error(message.error.message)):item.resolve(message.result);}};
  return {socket,send(method,params){return new Promise((resolve,reject)=>{
    const id=++sequence;pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});}};
}
async function runExistingK99(){
  const base='https://github.com/jjy1004/-K99-Windows-V1-Installer/releases/download/v2.4.57/';
  const manifest=await json(base+'installer-release.json');
  if(manifest.version!=='2.4.57'||manifest.filename!=='K99-Smart-Laundry-V2-Setup.exe')throw Error('기존 배포본 기준 불일치');
  const setup=path.join(root,'existing-2.4.57.exe');await download(base+manifest.filename,setup);
  if(fs.statSync(setup).size!==manifest.bytes||hash(setup)!==manifest.sha256.toLowerCase())throw Error('기존 배포본 검증 실패');
  const payload=path.join(root,'existing-payload'),runtime=path.join(root,'existing-runtime');
  extract(['x',setup,'-ir!$PLUGINSDIR/app-64.7z','-o'+payload,'-y']);
  extract(['x',path.join(payload,'$PLUGINSDIR/app-64.7z'),'-o'+runtime,'-y']);
  const exe=path.join(runtime,'K99-Laundry-V2.exe'),directory=path.join(root,'k99-v57');
  const profile=path.join(process.env.LOCALAPPDATA,'K99WindowsV1');
  if(fs.existsSync(profile))throw Error('기존 K99 데이터가 있는 실행기는 진단하지 않습니다.');
  fs.mkdirSync(directory,{recursive:true});
  const log=fs.openSync(path.join(directory,'parent.log'),'a');
  const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;
  const child=spawn(exe,['--inspect=9231','--disable-gpu'],{env,stdio:['ignore',log,log]});fs.closeSync(log);
  let connection;
  try{
    let targets;const end=Date.now()+45000;
    while(Date.now()<end){try{targets=await json('http://127.0.0.1:9231/json/list');if(targets?.[0])break;}catch{}await sleep(250);}
    if(!targets?.[0])throw Error('기존 앱 검사 연결 실패');
    connection=await rpc(targets[0].webSocketDebuggerUrl);
    // This only calls an external diagnostic module; the ASAR and all app modules stay unchanged.
    const expression=`(async()=>{
      const require=process.getBuiltinModule('node:module').createRequire(${JSON.stringify(path.join(runtime,'resources/app.asar/package.json'))});
      const {app,BrowserWindow}=require('electron');await app.whenReady();
      let ready=false;const end=Date.now()+60000;
      while(!ready&&Date.now()<end){
        for(const window of BrowserWindow.getAllWindows()){
          if(window.isDestroyed()||window.webContents.isLoading())continue;
          try{ready=await Promise.race([
            window.webContents.executeJavaScript("!!document.querySelector('[data-testid=button-app-update]')"),
            new Promise(resolve=>setTimeout(()=>resolve(false),1000)),
          ]);if(ready)break;}catch{}
        }
        if(!ready)await new Promise(resolve=>setTimeout(resolve,250));
      }
      if(!ready)throw Error('기존 앱의 실제 업데이트 버튼 준비를 확인하지 못했습니다.');
      const probe=require(${JSON.stringify(worker)});
      const result=await probe.runMatrix(${JSON.stringify({root:directory,modulePath,host:'k99-v57'})});
      result.survival=await probe.startExitProbe(${JSON.stringify(directory)});return result;
    })()`;
    const result=await connection.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
    if(result.exceptionDetails)throw Error(JSON.stringify(result.exceptionDetails));
    const observed=result.result.value;
    await connection.send('Runtime.evaluate',{expression:`setTimeout(()=>process.getBuiltinModule('node:module').createRequire(${JSON.stringify(path.join(runtime,'resources/app.asar/package.json'))})('electron').app.quit(),1000);true`,returnByValue:true});
    const socket=connection.socket;socket.close();connection=null;
    const endExit=Date.now()+30000;while(child.exitCode===null&&Date.now()<endExit)await sleep(100);
    observed.parentExitCode=child.exitCode;observed.normalParentExit=child.exitCode===0;
    await collectSurvival(observed,directory);report.hosts.push(observed);
    report.existingApplication={version:'2.4.57',installerSHA256:manifest.sha256,installerExecuted:false,
      asarSHA256:hash(path.join(runtime,'resources/app.asar')),sourceFilesModified:false};
  }finally{
    connection?.socket.close();
    // Only terminate the disposable process that this script started, never by image name.
    if(child.exitCode===null){child.kill();await sleep(300);}
  }
}
async function attempt(host,run){
  try{await run();}catch(error){(report.hostErrors||=[]).push({host,error:error.stack});process.exitCode=1;console.error(host,error.stack);}
}
(async()=>{
  try{
    await attempt('node',()=>runHost(process.execPath,'node'));
    await attempt('electron',async()=>{
    const electronVersion='40.10.6',filename=`electron-v${electronVersion}-win32-x64.zip`;
    const base=`https://github.com/electron/electron/releases/download/v${electronVersion}/`;
    const r=await fetch(base+'SHASUMS256.txt',{signal:AbortSignal.timeout(45000)});if(!r.ok)throw Error('Electron 체크섬 조회 실패');
    const line=(await r.text()).split(/\r?\n/).find(line=>line.trim().split(/\s+/).at(-1).replace(/^\*/,'')===filename);
    if(!line)throw Error('Electron 체크섬 누락');
    const archive=path.join(root,filename);await download(base+filename,archive);
    if(hash(archive)!==line.trim().split(/\s+/)[0])throw Error('Electron 체크섬 불일치');
    const runtime=path.join(root,'electron-runtime');extract(['x',archive,'-o'+runtime,'-y']);
    await runHost(path.join(runtime,'electron.exe'),'electron');
    });
    await attempt('k99-v57',runExistingK99);
  }catch(error){report.error=error.stack;process.exitCode=1;}
  finally{
    report.windowsEvents=ps(`$ErrorActionPreference='SilentlyContinue';$start=(Get-Date).AddMinutes(-15);@(
      Get-WinEvent -FilterHashtable @{LogName='Application';StartTime=$start;Id=1000,1001} -MaxEvents 15
      Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-Windows Defender/Operational';StartTime=$start;Id=1116,1121} -MaxEvents 15
    )|Select-Object TimeCreated,Id,ProviderName,Message|ConvertTo-Json -Depth 4;exit 0`);
    for(const name of ['node','electron','k99-v57']){
      const directory=path.join(root,name);if(fs.existsSync(directory))fs.cpSync(directory,path.join(output,name),{recursive:true,filter:src=>!src.includes('isolated-profile')});
    }
    fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(report,null,2));
    console.log(JSON.stringify({diagnosticOnly:true,hosts:report.hosts.map(host=>({host:host.host,
      cases:host.cases.map(c=>({name:c.name,ready:c.ready,exitCode:c.exitCode,timedOut:c.timedOut,outputBytes:c.outputBytes})),survival:host.survival})),error:report.error,hostErrors:report.hostErrors},null,2));
  }
})();
