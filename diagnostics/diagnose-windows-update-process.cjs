'use strict';
// Isolated verification fixture. It is never included in the application ZIP.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),crypto=require('node:crypto');
const {spawn,spawnSync}=require('node:child_process');
if(process.platform!=='win32'||process.env.GITHUB_ACTIONS!=='true'||!process.env.RUNNER_TEMP)throw Error('폐기용 Windows 실행기 전용입니다.');
const modulePath=path.resolve('update-test/artifacts/k99-windows/electron/manual-update.cjs');
const {createManualUpdate,FILENAME}=require(modulePath);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn,label,ms=45000){const end=Date.now()+ms;while(Date.now()<end){const r=await fn();if(r)return r;await sleep(100);}throw Error(label+' 시간 초과');}
function fixture(root,exe,quit){
  fs.mkdirSync(root,{recursive:true});
  const bytes=fs.readFileSync(exe),hash=crypto.createHash('sha256').update(bytes).digest('hex');
  const prefix='https://github.com/jjy1004/-K99-Windows-V1-Installer/releases/download/v2.4.58/';
  const assets=[FILENAME,'installer-release.json'].map(name=>({name,state:'uploaded',size:bytes.length,browser_download_url:prefix+name}));
  return createManualUpdate({version:'2.4.57',temp:root,exe,canInstall:()=>true,prepare:async()=>({verified:true}),quit,
    fetch:async url=>url.endsWith('/latest')?{ok:true,json:async()=>({tag_name:'v2.4.58',assets})}:
      url.endsWith('.json')?{ok:true,json:async()=>({version:'2.4.58',filename:FILENAME,bytes:bytes.length,sha256:hash})}:
      {ok:true,body:fs.createReadStream(exe)},
    onState:state=>fs.writeFileSync(path.join(root,'parent-state.json'),JSON.stringify(state))});
}
if(process.argv[2]==='--parent'){
  const [root,exe,mode]=process.argv.slice(3);
  let update;update=fixture(root,exe,()=>{
    if(mode!=='missing-marker'&&!update.commitExit())throw Error('안전 종료 승인 실패');
    fs.writeFileSync(path.join(root,'parent-quitting.json'),JSON.stringify({pid:process.pid,at:Date.now(),mode}));
    process.exit(0);
  });
  update.check();
  const timer=setInterval(()=>{if(update.status().phase==='error'){console.error(update.status());clearInterval(timer);process.exit(1);}},100);
  setTimeout(()=>{console.error('부모 종료 대기 초과');process.exit(2);},30000);
}else{
  const root=fs.mkdtempSync(path.join(process.env.RUNNER_TEMP,'k99-relay-preflight-'));
  const output=path.resolve('generated-artifacts/update-process-diagnostics');fs.mkdirSync(output,{recursive:true});
  const session=path.join(root,'session'),exe=path.join(root,'K99HelperFixture.exe');
  const invoked=path.join(root,'installer-invoked.txt'),ready=path.join(session,'k99-update-window-ready.json');
  const report={diagnosticOnly:true,mockInstaller:true,mockApplication:true,businessChecksMocked:true,
    moduleSHA256:crypto.createHash('sha256').update(fs.readFileSync(modulePath)).digest('hex'),tests:[]};
  const literal=s=>'@"'+s.replace(/"/g,'""')+'"';
  const quote=s=>"'"+s.replace(/'/g,"''")+"'";
  function ps(source){const r=spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(source,'utf16le').toString('base64')],{encoding:'utf8',timeout:60000});if(r.status!==0)throw Error(r.stderr||'시험 도구 생성 실패');return r.stdout;}
  async function runParent(directory,mode){
    const fd=fs.openSync(path.join(root,mode+'-parent.log'),'a');
    const child=spawn(process.execPath,[__filename,'--parent',directory,exe,mode],{stdio:['ignore',fd,fd]});fs.closeSync(fd);
    await until(()=>child.exitCode!==null,'시험 부모 종료');
    if(child.exitCode!==0)throw Error('시험 부모 종료 코드 '+child.exitCode);
    return child.pid;
  }
  function status(directory){try{return JSON.parse(fs.readFileSync(path.join(directory,'k99-update-status.json'),'utf8').replace(/^\uFEFF/,''));}catch{return null;}}
  (async()=>{
    try{
      const source=String.raw`using System;using System.IO;using System.Reflection;using System.Diagnostics;using System.Windows.Forms;
[assembly:AssemblyVersion("2.4.58.0")][assembly:AssemblyFileVersion("2.4.58.0")][assembly:AssemblyInformationalVersion("2.4.58")]
public class Probe{[STAThread]public static void Main(string[] args){
 if(args.Length>0){System.Threading.Thread.Sleep(1000);File.AppendAllText(${literal(invoked)},DateTime.UtcNow.ToString("o")+Environment.NewLine);return;}
 var form=new Form();form.Text="Update helper fixture";
 form.Shown+=(s,e)=>File.WriteAllText(${literal(ready)},"{\"version\":\"2.4.58\",\"processId\":"+Process.GetCurrentProcess().Id+"}");
 var timer=new Timer();timer.Interval=90000;timer.Tick+=(s,e)=>form.Close();timer.Start();Application.Run(form);
}}`;
      const cs=path.join(root,'probe.cs');fs.writeFileSync(cs,source);
      ps(`$ErrorActionPreference='Stop';Add-Type -Path ${quote(cs)} -OutputAssembly ${quote(exe)} -OutputType WindowsApplication -ReferencedAssemblies System.Windows.Forms,System.Drawing`);
      const parentPid=await runParent(session,'normal');
      const installed=await until(()=>{const s=status(session);if(s?.phase==='error')throw Error(s.error);return s?.phase==='installed'?s:null;},'부모 종료 뒤 시험 설치와 창 준비',90000);
      if(!fs.existsSync(invoked)||!installed.windowPid)throw Error('설치·창 준비 증빙 누락');
      report.tests.push({name:'parent-exit-then-installer-and-window',passed:true,parentPid,installer:installed,
        safeMarkerRequired:true,installerInvoked:true,actualK99Installer:false});
      try{process.kill(installed.windowPid);}catch{}
      const countBefore=fs.readFileSync(invoked,'utf8');
      const cancelRoot=path.join(root,'cancel-session'),controller=fixture(cancelRoot,exe,()=>{});
      controller.check();await until(()=>{const s=controller.status();if(s.phase==='error')throw Error(s.error);return s.phase==='installing';},'취소 시험 준비');
      if(controller.cancel()!==true)throw Error('설치 대기 취소 실패');
      await sleep(1000);
      if(fs.readFileSync(invoked,'utf8')!==countBefore)throw Error('취소 뒤 설치 호출이 발생했습니다.');
      const log=status(cancelRoot)?.helperLog;
      const dirs=fs.readdirSync(cancelRoot).filter(n=>n.startsWith('K99-Update-'));
      const helperLog=log||path.join(cancelRoot,dirs[0],'update-helper.log');
      const pid=Number(fs.readFileSync(helperLog,'utf8').match(/K99_INSTALL_HELPER\s+(\d+)/)?.[1]);
      if(!pid)throw Error('취소 시험 실행기 PID 누락');
      await until(()=>{try{process.kill(pid,0);return false;}catch{return true;}},'취소한 실행기 종료',10000);
      report.tests.push({name:'cancel-stops-independent-worker',passed:true,helperPid:pid,noAdditionalInstaller:true});
      const deny=path.join(root,'denied-session');
      await runParent(deny,'missing-marker');
      const refused=await until(()=>{const s=status(deny);return s?.phase==='error'?s:null;},'안전 종료 표식 누락 거절');
      if(!/안전 종료/.test(refused.error)||fs.readFileSync(invoked,'utf8')!==countBefore)throw Error('안전 종료 승인 없는 설치 차단 실패');
      report.tests.push({name:'missing-safe-marker-blocks-installer',passed:true,error:refused.error});
      report.passed=true;
    }catch(error){report.error=error.stack;process.exitCode=1;}
    finally{
      fs.cpSync(root,path.join(output,'evidence'),{recursive:true,filter:src=>!src.endsWith('.exe')});
      fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(report,null,2));
      console.log(JSON.stringify(report,null,2));
    }
  })();
}
