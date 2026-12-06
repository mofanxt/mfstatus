// 生产只读。可选的合成数据与配置变更仅在本机临时面板执行。
import assert from "node:assert/strict";
import fs from "node:fs";
import {chromium} from "playwright";
const base=(process.env.MFSTATUS_URL||"http://127.0.0.1:8080").replace(/\/$/,"");
const fixtures=process.env.MFSTATUS_PROCESS_FIXTURES==="1";
if(fixtures)assert(["127.0.0.1","localhost","[::1]"].includes(new URL(base).hostname));
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
const admin=await browser.newContext({viewport:{width:1460,height:1040}}),guest=await browser.newContext();
const errors=[],created=[];let checked=0,nodes=0,privateOnly=0;
const api=async(c,method,path,data,headers)=>{const r=await c.request.fetch(base+path,{method,data,headers});assert(r.ok(),method+" "+path+" HTTP "+r.status());return r.status()===204?null:r.json()};
const pct=v=>Number.isFinite(v)?Number(v.toFixed(2)).toLocaleString("zh-CN")+"%":"—";
const size=v=>{if(!Number.isFinite(v))return "—";for(const [n,u] of [[2**40,"TiB"],[2**30,"GiB"],[2**20,"MiB"],[1024,"KiB"],[1,"B"]])if(v>=n||n===1)return Number((v/n).toFixed(n===1?0:2)).toLocaleString("zh-CN")+" "+u};
async function check(page,node,adminPage=false,screenshot=false){
  const received=new Map(),path="/api/nodes/"+node.id;
  const record=async r=>{if(new URL(r.url()).pathname===path&&r.status()===200){try{const n=await r.json();if(n.latest)received.set(n.latest.at_ms,n)}catch{}}};
  page.on("response",record);
  try{
    await page.goto(base+(adminPage?"/admin#nodes/":"/#node/")+node.id);
    const panel=page.locator('[data-section="processes"]');await panel.getByRole("heading",{name:"Top 5 进程"}).waitFor();await panel.locator("tbody tr").first().waitFor();
    for(const metric of ["cpu","rss"])for(const kind of ["avg","peak"]){
      await panel.locator('[data-choice="metric-'+metric+'"]').click();await panel.locator('[data-choice="kind-'+kind+'"]').click();
      const k=metric+"_"+kind;
      const shown=await panel.evaluate(el=>({at:Date.parse(el.querySelector("time").dateTime),rows:[...el.querySelectorAll("tbody tr")].map(r=>({pid:Number(r.dataset.pid),start:Number(r.dataset.start),cells:[...r.cells].map(c=>c.textContent)}))}));
      for(let i=0;i<20&&!received.has(shown.at);i++)await page.waitForTimeout(35);
      const original=received.get(shown.at);assert(original,"未捕获画面对应的同一批上报");const list=original.latest.processes.rows.filter(r=>r[k]!=null).sort((a,b)=>b[k]-a[k]||a.pid-b.pid||a.start_ticks-b.start_ticks).slice(0,5);
      assert(list.length>0&&list.length<=5);assert.deepEqual(shown.rows.map(x=>[x.pid,x.start]),list.map(r=>[r.pid,r.start_ticks]));
      shown.rows.forEach(({cells},i)=>{const r=list[i];assert.equal(cells[1],r.name);assert.deepEqual(cells.slice(3,8),[pct(r.cpu_peak),pct(r.cpu_avg),size(r.rss_peak),size(r.rss_avg),String(r.threads)]);if(r.gone)assert.equal(cells[8],"未再观测");checked++});
      if(screenshot&&metric==="cpu"&&kind==="peak"&&process.env.MFSTATUS_PROCESS_CAPTURE)await panel.screenshot({path:process.env.MFSTATUS_PROCESS_CAPTURE});
    }
  }finally{page.off("response",record)}
}
try{
  await api(admin,"POST","/api/session",{password:fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim()});
  if(fixtures){
    const n=await api(admin,"POST","/api/nodes",{name:"进程榜验证",enabled:true,public:true});created.push(n);
    const rows=Array.from({length:18},(_,i)=>({pid:40+i,start_ticks:110+i,name:i===3?"测试<进程>":"测试进程-"+i,state:"S",threads:i+1,gone:i===3,cpu_peak:i<5?190:80,cpu_avg:i>=5&&i<10?70:5,rss_peak:i>=10&&i<15?1e8:2e7,rss_avg:i>=15?1.5e7:1e6}));
    await api(admin,"POST","/api/agent/report",{host:{version:"0.4.0",cores:2},applied_version:1,samples:[{at_ms:Date.now(),processes:{visible:20,rows}}],probes:[]},{"X-MF-Node":n.id,Authorization:"Bearer "+n.token});
  }
  const overview=await api(admin,"GET","/api/overview"),front=await api(guest,"GET","/api/status");
  const monitored=fixtures?overview.nodes.filter(n=>created.some(x=>x.id===n.id)):overview.nodes.filter(n=>n.enabled);
  assert(monitored.length);assert(overview.nodes.every(n=>!n.latest?.processes));assert(front.nodes.every(n=>!n.latest?.processes));
  const p=await admin.newPage(),g=await guest.newPage();for(const page of [p,g])page.on("pageerror",e=>errors.push(e.message));
  for(const n of monitored){
    assert.equal((await guest.request.get(base+"/api/nodes/"+n.id)).status(),401);privateOnly++;
    await check(p,n,false,nodes===0);nodes++;
  }
  const first=monitored[0];await check(p,first,true);await p.setViewportSize({width:390,height:844});await check(p,first);
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  if(fixtures){
    await g.goto(base+"/#node/"+first.id);await g.getByRole("heading",{name:first.name,exact:false}).first().waitFor();assert.equal(await g.locator('[data-section="processes"]').count(),0);
    await p.goto(base+"/admin#nodes");const row=p.locator("#node-rows tbody tr").filter({hasText:first.name});await row.getByRole("button",{name:"编辑",exact:true}).click();
    const dialog=p.locator("dialog[open]");await dialog.getByLabel("进程排行采集间隔",{exact:false}).fill("0");await dialog.getByRole("button",{name:"保存",exact:true}).click();await dialog.waitFor({state:"hidden"});
    await p.goto(base+"/#node/"+first.id);await p.getByText("进程排行采集已关闭",{exact:false}).waitFor();assert.equal(await p.locator('[data-section="processes"] tbody tr').count(),0);
  }
  assert.deepEqual(errors,[]);console.log(JSON.stringify({nodes,rankedRowsChecked:checked,guestDenied:privateOnly,adminDetail:true,mobile:true,errors:0}));
}finally{
  for(const n of created)await admin.request.delete(base+"/api/nodes/"+n.id).catch(()=>{});
  await admin.request.delete(base+"/api/session").catch(()=>{});await browser.close();
}
