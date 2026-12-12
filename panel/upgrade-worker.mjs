import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { checkUpstream } from "./updates.mjs";
import { healthy, install, reloadServices, saveStatus, supervised, UpgradeError } from "./upgrade.mjs";

const root = path.resolve(import.meta.dirname, "..");
process.once("message", async ({plan, daemon, panel, port, ports}) => {
  const {id,local,target}=plan;
  let phase="prepare";
  const write=data=>saveStatus(root,{id,local,target,pid:process.pid,...data});
  const report=(next,message)=>{
    phase=next;
    write({running:true,phase,message});
  };
  const guard=async()=>{
    if(!supervised(root,daemon) || !process.connected) throw new UpgradeError("守护进程或面板已重启，请重试。");
    if(fs.existsSync(path.join(root,"logs","panel-reload.request"))) throw new UpgradeError("已有服务重启请求。");
    const check=await checkUpstream(root);
    if(!check.ok || check.localCommit!==local || check.upstreamCommit!==target) throw new UpgradeError("无法确认版本，或上游已变化。请重新检查。");
    if(!(await Promise.all(ports.map(p=>healthy(p)))).every(Boolean)) throw new UpgradeError("当前服务健康检查未通过，请先查看诊断日志。");
  };
  async function restart(rollback) {
    await reloadServices(root,ports,rollback?()=>{}:report);
    if(!rollback){
      report("panel","正在重载管理面板");
      process.send({restart:id});
    } else if(process.connected) return;
    for(let i=0;i<45;i++){
      await sleep(1000);
      try {
        const res=await fetch("http://127.0.0.1:"+port+"/health",{signal:AbortSignal.timeout(1000),redirect:"error"});
        const health=await res.json();
        if(res.ok && health.service==="winmcp-panel" && health.pid && health.pid!==panel) return;
      } catch { /* supervisor is replacing the panel */ }
    }
    throw new UpgradeError("面板重载超时。");
  }
  try {
    const result=await install(root,plan,{report,restart,guard});
    write({...result,running:false});
  } catch(err) {
    const message=err instanceof UpgradeError?err.message:
      ({install:"依赖安装失败，请检查 npm 网络和磁盘空间。",build:"新版构建或语法检查失败，原版本未变。",switch:"切换失败，请检查工作区和文件占用。"}[phase]||"无法准备更新，请检查 Git 和目录权限。");
    write({running:false,phase:"failed",message});
  } finally {
    if(process.connected) process.disconnect();
  }
});
