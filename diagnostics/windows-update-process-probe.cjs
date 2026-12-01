'use strict';
// Diagnostics only. No installer is started and no application module is changed.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function guard(root){
  if(process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true'||!process.env.RUNNER_TEMP)
    throw Error('폐기 가능한 GitHub Windows 실행기에서만 진단합니다.');
  const relative=path.relative(path.resolve(process.env.RUNNER_TEMP),path.resolve(root));
  if(!relative||relative.startsWith('..')||path.isAbsolute(relative))throw Error('진단 폴더 경계 오류');
}
async function runMatrix({root,modulePath,host}){
  guard(root);fs.mkdirSync(root,{recursive:true});
  const {installScript}=require(modulePath);
  const systemPowerShell=path.join(process.env.SystemRoot,'System32/WindowsPowerShell/v1.0/powershell.exe');
  const cases=[
    {name:'production',detached:true,input:'ignore',output:'file'},
    {name:'minimal-script',detached:true,input:'ignore',output:'file',minimal:true},
    {name:'not-detached',detached:false,input:'ignore',output:'file'},
    {name:'stdin-pipe',detached:true,input:'pipe',output:'file'},
    {name:'stdout-pipe',detached:true,input:'ignore',output:'pipe'},
    {name:'absolute-powershell',detached:true,input:'ignore',output:'file',absolute:true},
    {name:'script-file',detached:true,input:'ignore',output:'file',scriptFile:true},
  ];
  const result={host,parentPid:process.pid,exe:process.execPath,cwd:process.cwd(),versions:process.versions,
    environment:{SystemRoot:process.env.SystemRoot,PSModulePath:process.env.PSModulePath,ComSpec:process.env.ComSpec},
    realInstallerExecuted:false,cases:[]};
  for(const mode of cases){
    const directory=path.join(root,mode.name);fs.mkdirSync(directory,{recursive:true});
    const ready=path.join(directory,'helper-ready.confirmed'),journal=path.join(directory,'status.json');
    const output=path.join(directory,'helper.log');
    let script=installScript({file:path.join(directory,'never-install.exe'),exe:process.execPath,sha256:'a'.repeat(64),
      bytes:1234,version:'2.4.58',pid:process.pid,marker:path.join(directory,'never-authorized'),
      journal,windowJournal:path.join(directory,'never-window'),helperReady:ready});
    // Keep the parent alive. The diagnostic must stop BEFORE any installer call.
    if(!script.includes('$old.WaitForExit(900000)'))throw Error('진단 대기 구간을 확인하지 못했습니다.');
    script=script.replace('$old.WaitForExit(900000)','$old.WaitForExit(1)');
    if(mode.minimal)script=`[System.IO.File]::WriteAllText('${ready.replace(/'/g,"''")}','${'a'.repeat(64)}');exit 0`;
    const args=['-NoProfile','-NonInteractive'];
    if(mode.scriptFile){
      const file=path.join(directory,'probe.ps1');fs.writeFileSync(file,'\uFEFF'+script);
      args.push('-ExecutionPolicy','Bypass','-File',file);
    }else args.push('-EncodedCommand',Buffer.from(script,'utf16le').toString('base64'));
    const row={name:mode.name,detached:mode.detached,input:mode.input,output:mode.output,
      commandLength:args.join(' ').length,powerShell:mode.absolute?systemPowerShell:'powershell.exe',
      startedAt:new Date().toISOString(),exitCode:null,signal:null,events:[]};
    let fd,child,ended=false,closed=false;const started=Date.now();
    const close=()=>{if(fd!==undefined&&!closed){closed=true;fs.closeSync(fd);}};
    try{
      if(mode.output==='file')fd=fs.openSync(output,'a');
      child=spawn(row.powerShell,args,{detached:mode.detached,windowsHide:true,
        stdio:[mode.input,mode.output==='file'?fd:'pipe',mode.output==='file'?fd:'pipe']});
      row.childPid=child.pid;
      if(mode.output==='pipe'){
        child.stdout.on('data',b=>fs.appendFileSync(output,b));child.stderr.on('data',b=>fs.appendFileSync(output,b));
      }
      child.once('spawn',()=>{row.events.push({name:'spawn',ms:Date.now()-started});close();child.unref();});
      child.once('error',error=>{row.events.push({name:'error',message:error.message});ended=true;close();});
      child.once('exit',(code,signal)=>{row.exitCode=code;row.signal=signal;row.events.push({name:'exit',ms:Date.now()-started});ended=true;});
      if(mode.input==='pipe')child.stdin.end();
      while(!ended&&Date.now()-started<20000){
        if(row.readyMs===undefined&&fs.existsSync(ready))row.readyMs=Date.now()-started;
        await sleep(50);
      }
      if(!ended){row.timedOut=true;child.kill();await sleep(300);}
    }catch(error){row.error=error.message;child?.kill();}
    finally{close();}
    row.elapsedMs=Date.now()-started;row.ready=fs.existsSync(ready);
    row.readyValueMatches=row.ready&&fs.readFileSync(ready,'utf8').replace(/^\uFEFF/,'').trim()==='a'.repeat(64);
    if(fs.existsSync(journal)){
      try{row.journal=JSON.parse(fs.readFileSync(journal,'utf8').replace(/^\uFEFF/,''));}catch(error){row.journalError=error.message;}
    }
    row.outputBytes=fs.existsSync(output)?fs.statSync(output).size:0;
    row.outputText=row.outputBytes?fs.readFileSync(output,'utf8').slice(0,12000):'';
    result.cases.push(row);
    fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(result,null,2));
    console.log(JSON.stringify({host,...row}));
  }
  return result;
}
async function startExitProbe(root){
  guard(root);
  const ready=path.join(root,'exit-probe-ready.json'),finished=path.join(root,'exit-probe-finished.json');
  const script=`$ErrorActionPreference='Stop'
$old=Get-Process -Id ${process.pid};$null=$old.Handle
@{phase='ready';parent=${process.pid};helper=$PID}|ConvertTo-Json|Set-Content -LiteralPath '${ready.replace(/'/g,"''")}' -Encoding UTF8
if(!$old.WaitForExit(60000)){exit 2}
@{phase='parent-exited';parent=${process.pid};helper=$PID}|ConvertTo-Json|Set-Content -LiteralPath '${finished.replace(/'/g,"''")}' -Encoding UTF8
`;
  const fd=fs.openSync(path.join(root,'exit-probe.log'),'a');
  const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(script,'utf16le').toString('base64')],
    {detached:false,windowsHide:true,stdio:['ignore',fd,fd]});
  let closed=false,error;
  const close=()=>{if(!closed){closed=true;fs.closeSync(fd);}};
  child.on('error',e=>{error=e;close();});
  child.once('spawn',()=>{close();child.unref();});
  const end=Date.now()+10000;
  while(!fs.existsSync(ready)&&!error&&Date.now()<end)await sleep(50);
  if(error||!fs.existsSync(ready)){child.kill();throw error||Error('부모 종료 이후 생존 진단 준비 실패');}
  return {detached:false,helperPid:child.pid,prepared:true,finishedFile:finished,installerExecuted:false};
}
async function runElectron({root,modulePath}){
  guard(root);
  const {app,BrowserWindow}=require('electron');
  app.disableHardwareAcceleration();app.setPath('userData',path.join(root,'isolated-profile'));
  await app.whenReady();
  const window=new BrowserWindow({show:false,webPreferences:{sandbox:true}});
  await window.loadURL('data:text/html;charset=utf-8,diagnostic-only');
  const result=await runMatrix({root,modulePath,host:'electron'});
  result.survival=await startExitProbe(root);
  fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(result,null,2));
  window.destroy();app.exit(0);
}
module.exports={runMatrix,startExitProbe,runElectron};
if(require.main===module){
  const [host,root,modulePath]=process.argv.slice(2);guard(root);
  (async()=>{
    if(host==='electron'){
      await runElectron({root,modulePath});
    }else{
      const result=await runMatrix({root,modulePath,host});
      result.survival=await startExitProbe(root);
      fs.writeFileSync(path.join(root,'result.json'),JSON.stringify(result,null,2));
      process.exit(0);
    }
  })().catch(error=>{console.error(error.stack);process.exitCode=1;});
}
