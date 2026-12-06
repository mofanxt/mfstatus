// 只连接空的本机测试库。经真实 HTTP 上报构造异常并在浏览器读取结果，无需停止正式节点。
import assert from "node:assert/strict";
import fs from "node:fs";
import {chromium} from "playwright";

const base=new URL(process.env.MFSTATUS_URL).origin;
assert(["127.0.0.1","localhost","[::1]"].includes(new URL(base).hostname));
const b=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
const c=await b.newContext({ignoreHTTPSErrors:true}),p=await c.newPage(),errors=[];
p.on("pageerror",e=>errors.push(e.message));p.setDefaultTimeout(8000);
const http=async(method,path,data,headers)=>{const r=await c.request.fetch(base+path,{method,data,headers});assert.equal(r.status(),200,path);return r.json()};
const go=async(path)=>{await p.goto(base+path);await p.locator("#main").waitFor()};
const tag="异常验收",now=Date.now(),ms=now-65000,btn=(s)=>p.getByRole("button",{name:s,exact:true});
let ids=[],targets=[];
try{
 await http("POST","/api/session",{password:fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim()});
 assert.equal((await http("GET","/api/overview")).nodes.length,0,"故障验收仅可在空的测试库执行");
 async function create(name){const {id,token}=await http("POST","/api/nodes",{name,enabled:true,public:true});ids.push(id);return {id,token}}
 const core=await create(tag),stale=await create("延后补传"),pending=await create("待接入来源");
 async function target(name,sources){const {id}=await http("POST","/api/targets",{name,enabled:true,host:"127.0.0.1",port:443,attempts:4,timeout_ms:1000,interval_seconds:60,node_ids:sources.map(x=>x.id)});targets.push(id);return id}
 const high=await target("慢线路",[core]),part=await target("部分失败线路",[core]),down=await target("断线路",[core,stale]),late=await target("过期线路",[core]),wait=await target("未测线路",[core]),idle=await target("新来源线路",[pending]);
 const round=(id,ok,v,at=ms)=>({target_id:id,revision:1,at_ms:at,sent:4,ok,mean_ms:v,min_ms:v,max_ms:v,jitter_ms:ok>1?0:null});
 async function report(n,at,probes,cpu=14){
  const node=await http("GET","/api/nodes/"+n.id);
  return http("POST","/api/agent/report",{host:{version:"fixture"},applied_version:node.config_version,samples:[{at_ms:at,cpu_peak:cpu,cpu_avg:cpu,cpu_covered_ms:30000,stats_version:1,stats:{mem:{peak:55,average:50,covered_ms:30000}}}],probes}, {"X-MF-Node":n.id,Authorization:"Bearer "+n.token});
 }
 await report(core,now-2000,[round(high,4,450),round(part,2,38),round(down,0,null),round(late,4,17,ms-7*60000)]);
 await report(stale,now-9*60000,[round(down,0,null,ms-7*60000)],97);
 const data=await http("GET","/api/status");
 assert(data.nodes.find(x=>x.id===core.id).sample_fresh);assert(data.nodes.find(x=>x.id===stale.id).online&&!data.nodes.find(x=>x.id===stale.id).sample_fresh);
 await go("/");const card=p.locator('.monitor-card[data-node="'+core.id+'"]'),old=p.locator('.monitor-card[data-node="'+stale.id+'"]');
 await card.waitFor();assert.match(await card.locator("header .probe-status").innerText(),/高延迟|不可用/);assert.match(await old.innerText(),/采样过期/);assert.equal(await old.locator('[data-field="cpu"] [data-stat="peak"] strong').innerText(),"—");
 assert(!/97/.test(await p.locator(".monitor-summary").first().innerText()));
 for(const [id,lat,loss] of [[high,"450 ms","0%"],[part,"38 ms","50%"],[down,"不可用","100%"],[late,"数据过期","数据过期"],[wait,"待采样","待采样"]]){
   await card.locator("summary").click();await card.getByLabel("卡片探测目标").selectOption(id);
   assert.equal(await card.locator('[data-field="latency"] strong').innerText(),lat);
   assert.equal(await card.locator('[data-field="loss"] strong').innerText(),loss);
 }
 await go("/#network/"+down+"/"+core.id);
 const expected=new Map([[high,["慢线路","高延迟","450 ms","0%"]],[part,["部分失败线路","部分失败","38 ms","50%"]],[down,["断线路","不可用","—","100%"]],[late,["过期线路","数据过期","—","—"]],[wait,["未测线路","待采样","—","—"]]]);
 for(const [name,state,lat,loss] of expected.values()){
  const cells=p.locator("tr").filter({has:p.getByRole("button",{name,exact:true})}).locator("td");assert.deepEqual((await cells.allTextContents()).slice(2,5),[state,lat,loss]);
 }
 assert.match(await p.locator(".network-summary").innerText(),/不可用/);
 const latPanel=p.locator('[data-metric="probe"]'),lossPanel=p.locator('[data-metric="loss"]');
 await latPanel.locator(".chart-empty").waitFor();assert.match(await latPanel.innerText(),/均失败/);await latPanel.locator("canvas").press("End");assert.match(await latPanel.getByRole("tooltip").innerText(),/本轮连接全部失败/);
 await lossPanel.locator("canvas").press("End");assert.match(await lossPanel.getByRole("tooltip").innerText(),/100%/);
 await go("/#node/"+core.id+"/network");await p.locator(".trend-targets").waitFor();
 assert.match(await p.locator(".trend-targets tr").filter({hasText:"慢线路"}).innerText(),/高延迟/);
 await btn("按问题排序").click();assert.match(await p.locator(".trend-targets tbody tr").first().innerText(),/断线路/);
 await go("/#network");const quality=p.locator('.q-table tr[data-node="'+core.id+'"]');await quality.waitFor();assert.match(await quality.locator(".probe-status").innerText(),/不可用|高延迟/);
 await go("/admin#overview");await p.locator(".watch-list").getByText("慢线路 · 高延迟",{exact:true}).waitFor();await p.locator(".watch-list").getByText("断线路 · 不可用",{exact:true}).waitFor();
 await go("/admin#network");const records=p.locator(".target-panel tbody");
 for(const [name,st] of [["慢线路","高延迟"],["部分失败线路","部分失败"],["过期线路","数据过期"],["未测线路","待采样"],["新来源线路","待接入"],["断线路","不可用"]]){
    assert.equal(await records.locator("tr").filter({hasText:name}).locator("td").nth(6).innerText(),st);
 }
 await p.getByLabel("全部状态").selectOption("高延迟");assert.equal(await records.locator("tr").count(),1);
 await go("/admin#network/"+down);const row=p.locator("tbody tr").filter({hasText:tag});assert.deepEqual((await row.locator("td").allTextContents()).slice(1,5),["不可用","—","—","100%"]);
 await go("/#node/"+stale.id);assert.match(await p.locator(".offline-note").innerText(),/过期.*最后采样/);
 // 真实等待超过在线阈值，验证最后上报、历史保留和再次上线。
 const last=(await http("GET","/api/nodes/"+core.id)).last_seen_ms;
 await new Promise(r=>setTimeout(r,Math.max(0,last+91500-Date.now())));
 await go("/");await p.locator(".net-summary .speed-head strong").first().waitFor();assert.deepEqual(await p.locator(".net-summary .speed-head strong").allTextContents(),["—","—"]);
 await go("/#node/"+core.id);assert.match(await p.locator(".offline-note").innerText(),/节点离线.*最后采样/);
 await go("/#network/"+down+"/"+core.id);assert.match(await p.locator(".network-summary").innerText(),/节点离线/);assert.doesNotMatch(await p.locator(".network-summary").innerText(),/100%/);
 const restored=Date.now()-100;await report(core,restored,[round(high,4,37,restored),round(down,4,35,restored)]);
 await p.reload();await p.getByText("35 ms",{exact:true}).first().waitFor();assert.match(await p.locator(".network-summary").innerText(),/正常/);
 const history=await http("GET",'/api/status/targets/'+down+'/history?node='+core.id+'&hours=1');assert.deepEqual(history.points.map(s=>[s.mean_ms,s.loss]),[[null,100],[35,0]]);
 await go("/admin#overview");await p.getByRole("heading",{name:"监控总览"}).waitFor();await p.route("**/api/overview",r=>r.fulfill({status:503,body:"{}"}));await btn("刷新").click();await p.locator("#admin-connection:not([hidden])").waitFor();assert.match(await p.locator("#admin-connection").innerText(),/上次成功读取/);
 await p.unroute("**/api/overview");await btn("刷新").click();await p.locator("#admin-connection[hidden]").waitFor({state:"attached"});
 assert.deepEqual(errors,[]);console.log("浏览器已核对高延迟、部分失败、全失败、过期、待采样、待接入、资源补传过期、节点真实离线后恢复和管控读取失败恢复。");
}finally{
 for(const id of targets.reverse())await c.request.delete(base+"/api/targets/"+id).catch(()=>{});
 for(const id of ids.reverse())await c.request.delete(base+"/api/nodes/"+id).catch(()=>{});
 await b.close();
}
