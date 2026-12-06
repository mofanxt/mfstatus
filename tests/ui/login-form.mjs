// 使用回环测试账号验收原生导航和两种会话，避免向生产站提交测试密码。
import assert from "node:assert/strict";
import fs from "node:fs";
import {chromium} from "playwright";
const base=new URL(process.env.MFSTATUS_URL);
assert(["localhost","127.0.0.1","[::1]"].includes(base.hostname));
const password=fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim();
const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
try {
 for(const [remember,javaScriptEnabled] of [[false,true],[true,true],[true,false]]){
  const ctx=await browser.newContext({javaScriptEnabled});
  try{
   const p=await ctx.newPage(),submissions=[];
   p.on("request",r=>{if(new URL(r.url()).pathname==="/login"&&r.method()==="POST")submissions.push(r.isNavigationRequest())});
   await p.goto(new URL("/login?next=%2F%23network",base).href);
   const user=p.getByLabel("用户名",{exact:true}),pw=p.getByLabel("管理员密码"),choice=p.getByRole("checkbox",{name:"30 天内保持登录"});
   assert.equal(await user.getAttribute("autocomplete"),"username");assert.equal(await pw.getAttribute("autocomplete"),"current-password");
   assert.equal(await choice.isChecked(),false);assert.equal(await p.getByRole("checkbox").count(),1);
   if(remember)await choice.check();
   await pw.fill("incorrect synthetic password");await pw.press("Enter");
   await p.getByRole("alert").waitFor();assert.equal(await choice.isChecked(),remember);
   assert.equal(await pw.inputValue(),"");assert(!(await ctx.cookies()).some(c=>c.name==="mfstatus_session"));
   if(javaScriptEnabled)await p.getByRole("button",{name:"显示密码"}).click();
   await pw.fill(password);
   if(javaScriptEnabled)await p.getByRole("button",{name:"登录",exact:true}).click();else await pw.press("Enter");
   await p.waitForURL(u=>u.pathname==="/"&&u.hash==="#network");
   assert.deepEqual(submissions,[true,true]);
   const cookie=(await ctx.cookies()).find(c=>c.name==="mfstatus_session");assert(cookie?.httpOnly&&cookie.sameSite==="Strict");
   if(remember)assert(Math.abs(cookie.expires-Date.now()/1000-30*86400)<10);else assert.equal(cookie.expires,-1);
   assert.equal((await (await ctx.request.get(new URL("/api/session",base).href)).json()).logged_in,true);
   await ctx.request.delete(new URL("/api/session",base).href);
   assert.equal((await (await ctx.request.get(new URL("/api/session",base).href)).json()).logged_in,false);
  }finally{await ctx.close()}
 }
 console.log("已核对原生表单提交、错误重试、登录返回、两种 Cookie 期限、退出及禁用 JavaScript 的登录。");
}finally{await browser.close()}
