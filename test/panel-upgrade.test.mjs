import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {randomUUID} from "node:crypto";
import {gitAt,install,preflight,updateDir} from "../panel/upgrade.mjs";

async function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"winmcp-upgrade-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
  const git=gitAt(root);
  const put=(name,value)=>fs.writeFileSync(path.join(root,name),value);
  const read=name=>fs.readFileSync(path.join(root,name),"utf8").trim();
  await git("init","-b","main");
  await git("config","user.name","Panel Tester");
  await git("config","user.email","panel@example.invalid");
  await git("config","commit.gpgsign","false");
  put("code","old");
  put(".gitignore",".env\nnode_modules/\ndist/\n");
  await git("add",".");
  await git("commit","-m","old");
  const local=await git("rev-parse","HEAD");
  await git("switch","-c","candidate");
  put("code","new");
  put("added","new");
  await git("add",".");
  await git("commit","-m","candidate");
  const target=await git("rev-parse","HEAD");
  await git("switch","main");
  put(".env","local-only");
  put("other","untouched");
  const artifacts=(where,version)=>{
    for(const name of ["dist","node_modules"]){
      fs.mkdirSync(path.join(where,name));
      fs.writeFileSync(path.join(where,name,"version"),version);
    }
  };
  artifacts(root,"old");
  const plan={id:randomUUID(),local,target};
  const actions={report(){},guard:async()=>{},restart:async()=>{},build:async(stage)=>{
    assert.equal(fs.readFileSync(path.join(stage,"code"),"utf8"),"new");
    assert.equal(fs.existsSync(path.join(stage,".env")),false);
    artifacts(stage,"new");
  }};
  return {root,git,plan,put,read,actions};
}

test("fast forward preserves local data and stores a recoverable previous build",async t=>{
  const {root,git,plan,read,actions}=await fixture(t);
  const result=await install(root,plan,actions);
  assert.equal(result.phase,"done");
  assert.equal(await git("rev-parse","HEAD"),plan.target);
  assert.equal(await git("rev-parse",result.backup),plan.local);
  assert.equal(read("dist/version"),"new");
  assert.equal(read("node_modules/version"),"new");
  assert.equal(fs.readFileSync(path.join(updateDir(root),plan.id,"dist/version"),"utf8"),"old");
  assert.equal(read(".env"),"local-only");
  assert.equal(read("other"),"untouched");
  assert.equal(await git("status","--porcelain","-uno"),"");
});
test("conflicts, stale heads, dirty files and non-main branches stop before checkout",async t=>{
  const {root,git,plan,put,read}=await fixture(t);
  const check=()=>preflight(root,plan.local,plan.target);
  await assert.rejects(preflight(root,plan.target,plan.local),/本地版本/);
  await git("switch","-c","feature");
  await assert.rejects(check(),/main/);
  await git("switch","main");
  put("added","mine");
  await assert.rejects(check(),/同名/);
  assert.equal(read("added"),"mine");
  put("code","my edits");
  await assert.rejects(check(),/本地改动/);
});
test("failed build leaves checkout and running files intact",async t=>{
  const {root,git,plan,actions,read}=await fixture(t);
  actions.build=async()=>{throw Error("compiler error")};
  await assert.rejects(install(root,plan,actions),/compiler error/);
  assert.equal(await git("rev-parse","HEAD"),plan.local);
  assert.equal(read("code"),"old");
  assert.equal(read("node_modules/version"),"old");
});
test("late edits during build are preserved",async t=>{
  const {root,plan,actions,put,read}=await fixture(t);
  actions.guard=async()=>put("code","late edits");
  await assert.rejects(install(root,plan,actions),/本地改动/);
  assert.equal(read("code"),"late edits");
  assert.equal(read("dist/version"),"old");
});
test("unhealthy release rolls code and both artifact directories back before restarting",async t=>{
  const {root,git,plan,actions,read}=await fixture(t);
  const attempts=[];
  actions.restart=async rollback=>{
    attempts.push(rollback);
    if(!rollback)throw Error("health failure");
    for(const file of ["code","dist/version","node_modules/version"])assert.equal(read(file),"old");
  };
  assert.equal((await install(root,plan,actions)).phase,"rolledBack");
  assert.deepEqual(attempts,[false,true]);
  assert.equal(await git("rev-parse","HEAD"),plan.local);
  assert.equal(read(".env"),"local-only");
  assert.equal(read("other"),"untouched");
});
