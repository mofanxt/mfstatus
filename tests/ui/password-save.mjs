// 用一次性本地账号验证显式保存时序，不读取生产或浏览器的凭据数据库。
import assert from "node:assert/strict";
import fs from "node:fs";
import {chromium} from "playwright";
const base=new URL(process.env.MFSTATUS_URL);
assert(["localhost","127.0.0.1","[::1]"].includes(base.hostname),"凭据 API 测试仅使用本地测试账号");
const password=fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim();
const b=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
try{
  for(const mode of ["accept","decline","unsupported"]){
    const c=await b.newContext({ignoreHTTPSErrors:true}),p=await c.newPage(),seen=[];
    await p.exposeFunction("recordSave",id=>{seen.push(id)});
    await p.addInitScript(mode=>{
      if(mode==="unsupported"){Object.defineProperty(window,"PasswordCredential",{value:undefined});return}
      Object.defineProperty(navigator.credentials,"store",{value:async cred=>{
        await window.recordSave(cred.id);
        if(mode==="decline")throw new DOMException("disabled","NotAllowedError");
      }});
    },mode);
    await p.goto(new URL("/login?next=%2F%23network",base).href);
    const checkbox=p.getByLabel("在此浏览器保存密码"),pw=p.getByLabel("管理员密码");
    assert.equal(await checkbox.isVisible(),mode!=="unsupported");
    if(mode!=="unsupported"){
      await checkbox.check();await pw.fill("synthetic incorrect password");
      await p.getByRole("button",{name:"登录",exact:true}).click();
      await p.getByRole("alert").waitFor();assert.deepEqual(seen,[]);
    }
    await pw.fill(password);await p.getByRole("button",{name:"登录",exact:true}).click();
    await p.waitForURL(u=>u.pathname==="/"&&u.hash==="#network");
    assert.deepEqual(seen,mode==="unsupported"?[]:["admin"]);
    assert.equal((await (await c.request.get(new URL("/api/status",base).href)).json()).logged_in,true);
    await c.close();
  }
  console.log("已验证认证成功才请求保存、拒绝保存仍可登录、无凭据 API 时原生登录与返回。");
}finally{await b.close()}
