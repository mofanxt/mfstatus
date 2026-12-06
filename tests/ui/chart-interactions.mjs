// 用浏览器鼠标读取实际绘出的历史点，再将提示框的时间、指标、值和单位与该页的响应逐项核对。
import assert from "node:assert/strict";
import fs from "node:fs";
import {join} from "node:path";
import {chromium} from "playwright";

const base=new URL(process.env.MFSTATUS_URL||"http://127.0.0.1:8080").origin;
const local=["127.0.0.1","localhost","[::1]"].includes(new URL(base).hostname);
assert(local||base.startsWith("https://"));
const all=process.env.MFSTATUS_ALL_CHARTS==="1";
const password=fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim();
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
const context=await browser.newContext({viewport:{width:1637,height:945},deviceScaleFactor:2,ignoreHTTPSErrors:local});
const errors=[],results={resource:0,emptyResource:0,network:0,compare:0,admin:0,mobile:0,checkedValues:0};
const auth=await context.request.post(base+"/api/session",{data:{password}});assert.equal(auth.status(),200);
const status=await(await context.request.get(base+"/api/status")).json();
const node=status.nodes.find(n=>n.name===process.env.MFSTATUS_VERIFY_NODE)||status.nodes.find(n=>status.targets.some(t=>t.node_ids.includes(n.id)));
assert(node,"验收需要已上报且分配线路的节点");
const owned=status.targets.filter(t=>t.node_ids.includes(node.id));
const target=owned.find(t=>t.name===process.env.MFSTATUS_VERIFY_TARGET)||owned[0];assert(target);
const zone=status.timezone,chartKeys=["cpu","mem","storage","net","io","load","tcp","temp"];
const objectText=/\[object (?:HTML|SVG|Object)|\b(?:NaN|undefined)\b/;
async function openPage(ctx=context){
  const p=await ctx.newPage();p.setDefaultTimeout(12000);
  p.on("pageerror",e=>errors.push(e.message));
  const captured=new Map();
  p.on("response",r=>{
    const {pathname,search}=new URL(r.url());if(r.status()!==200||!pathname.endsWith("/history"))return;
    const key=pathname+search,list=captured.get(key)||[];list.push(r.json().catch(()=>null));if(list.length>5)list.shift();captured.set(key,list);
  });return {p,captured};
}
const historyNode=(n,h=1,admin=false)=>(admin?"/api/nodes/":"/api/status/nodes/")+n.id+"/history?hours="+h;
const historyNet=(t,n,h=1,admin=false)=>(admin?"/api/targets/":"/api/status/targets/")+t.id+"/history?node="+n.id+"&hours="+h;
async function payload(state,url){
  for(let i=0;i<60;i++){const list=state.captured.get(url);if(list?.length){const ds=await list.at(-1);if(ds)return ds}await new Promise(r=>setTimeout(r,40))}
  assert.fail("没有捕获该图表实际使用的历史响应");
}
async function center(canvas){await canvas.evaluate(e=>e.scrollIntoView({block:"center",behavior:"instant"}));return canvas.boundingBox()}
async function view(panel){return panel.locator(".chart-tip:not([hidden])").evaluate(t=>({
  kind:t.dataset.kind,at:Date.parse(t.querySelector("time").dateTime),clock:t.querySelector("time").textContent,
  values:[...t.querySelectorAll(".chart-tip-row")].map(row=>[row.dataset.key,row.querySelector("dt").textContent,row.querySelector("dd").textContent]),text:t.innerText
}))}
async function point(p,panel,mode="mouse",fractions=[.90,.82,.71,.96,.60,.46,.32,.17,.08]){
  const canvas=panel.locator("canvas");await canvas.waitFor();const b=await center(canvas);
  for(const frac of fractions){
    const x=b.x+frac*b.width,y=b.y+.54*b.height;
    if(mode==="touch")await p.touchscreen.tap(x,y);else await p.mouse.move(x,y);
    const tip=panel.locator(".chart-tip:not([hidden])");
    if(!await tip.count())continue;
    const reading=await view(panel);if(reading.kind==="sample"&&reading.values.some(([, ,v])=>v!=="—"))return reading;
  }
  assert.fail("在有采样的曲线上未读取到有效提示 "+(await canvas.getAttribute("aria-label")));
}
function verifyNumber(key,display,v){
  if(!Number.isFinite(v)){assert.equal(display,"—",key+" 缺测");return}
  const match=display.replaceAll(",","").match(/^(-?\d+(?:\.\d+)?)\s*(.*)$/);
  assert(match,key+" 应当给出数字和单位");const [,digits,unit]=match;
  let expected=v,places=1;
  if(["cpu_peak","cpu_avg","mem","swap","disk_percent","root_percent","loss"].includes(key))assert.equal(unit,"%");
  else if(["min_ms","mean_ms","max_ms","jitter_ms"].includes(key))assert.equal(unit,"ms");
  else if(key==="temp_c")assert.equal(unit,"°C");
  else if(["rx_bps","tx_bps"].includes(key)){
    const scale={"Kbps":1e3,"Mbps":1e6,"Gbps":1e9}[unit];assert(scale,"带宽缺少正确单位");expected=v*8/scale;places=unit==="Kbps"?1:2;
  }else if(["disk_read_bps","disk_write_bps"].includes(key)){
    const scale={"KiB/s":1024,"MiB/s":1024**2}[unit];assert(scale,"磁盘速率缺少正确单位");expected=v/scale;
  }else assert.equal(unit,"");
  assert.equal(Number(digits),Number(expected.toFixed(places)),key+" 数值与采样时间不匹配");
}
async function verify(panel,reading,ds,transform=x=>x){
  assert(!objectText.test(reading.text));const row=ds.points.find(p=>p.at_ms===reading.at);assert(row,"提示框选中的时间不在该图的原始响应中");
  const clock=new Intl.DateTimeFormat("zh-CN",{timeZone:zone,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false}).format(reading.at);
  assert.equal(reading.clock,clock);
  const legend=await panel.locator(".chart-legend li").allTextContents();assert.deepEqual(reading.values.map(([k,label])=>label),legend);
  const keys=(await panel.locator("canvas").getAttribute("data-series")).split(",");
  assert.deepEqual(reading.values.map(x=>x[0]),keys);
  for(const [key,,v] of reading.values){const m=!["cpu_peak","cpu_avg"].includes(key)&&key.match(/^(.*)_(peak|avg)$/);const field=m?m[1]:key,raw=m?row.stats?.[field]?.[m[2]==="avg"?"average":"peak"]:row.stats_version===1&&["mem","swap","disk_percent","root_percent","rx_bps","tx_bps","disk_read_bps","disk_write_bps","load1","load5","load15","tcp","tcp_established","temp_c"].includes(key)?null:row[key];verifyNumber(transform(field),v,raw);results.checkedValues++}
  const tip=await panel.locator(".chart-tip:not([hidden])").boundingBox(),bounds=await panel.boundingBox();
  assert(tip.x>=bounds.x-1&&tip.x+tip.width<=bounds.x+bounds.width+1&&tip.y>=bounds.y-1&&tip.y+tip.height<=bounds.y+bounds.height+1,"读数提示超出卡片");
}
const byMetric=(p,k)=>p.locator('[data-metric="'+k+'"]');
async function checkPanels(state,ds,keys,group){
  const {p}=state;
  for(const k of keys){const panel=byMetric(p,k),c=panel.locator(".chart[data-samples]");await c.waitFor();
    if(Number(await c.getAttribute("data-samples"))===0){
      await panel.locator(".chart-empty").waitFor();await panel.locator("canvas").hover();assert.equal(await panel.locator(".chart-tip:not([hidden])").count(),0);
      if(group==="resource")results.emptyResource++;continue;
    }
    await verify(panel,await point(p,panel),ds);
    // 鼠标选中的旧历史与最新窗口分别核对，避免滚动升级期间只验到了旧单值。
    if(group==="resource" && ds.points.at(-1)?.stats_version===1){
      const canvas=panel.locator("canvas");await canvas.focus();await canvas.press("End");
      const last=await view(panel);assert.equal(last.at,ds.points.at(-1).at_ms);await verify(panel,last,ds);await canvas.press("Escape");
    }
    results[group]++;
  }
}
function combine(inputs,participants,interval){
  const from=Math.min(...inputs.map(ds=>ds.from_ms)),step=Math.max(interval*1000,...inputs.map(ds=>ds.step_ms));
  const buckets=new Map();
  inputs.forEach((ds,i)=>{const grouped=new Map();for(const p of ds.points){
    const at=Math.max(from,Math.floor(p.at_ms/step)*step),g=grouped.get(at)||[0,0,0,0];
    g[0]+=p.sent;g[1]+=p.ok;if(Number.isFinite(p.mean_ms)){g[2]+=p.mean_ms*p.ok;g[3]+=p.ok}grouped.set(at,g)
  }
  for(const [at,[sent,ok,sum,weight]] of grouped){const row=buckets.get(at)||{at_ms:at};row["n"+i]=weight?sum/weight:null;row["n"+i+"loss"]=sent?100*(sent-ok)/sent:null;buckets.set(at,row)}
  });assert.equal(inputs.length,participants.length);return {points:[...buckets.values()]};
}
const screenshot=async(p,name)=>{const dir=process.env.MFSTATUS_SCREENSHOTS;if(!dir)return;fs.mkdirSync(dir,{mode:0o700,recursive:true});const file=join(dir,name+".png");await p.screenshot({path:file});fs.chmodSync(file,0o600)};
const assertPage=async p=>assert(!objectText.test(await p.locator("main").innerText()),"页面出现未渲染的对象或非法数值");
try{
  const state=await openPage(),{p}=state;
  for(const n of all?status.nodes:[node]){
    await p.goto(base+"/#node/"+n.id);await p.waitForFunction(()=>document.querySelectorAll(".resource-grid .metric-panel .chart[data-samples]").length===8);
    const ds=await payload(state,historyNode(n));await checkPanels(state,ds,chartKeys,"resource");await assertPage(p);
  }
  for(const n of all?status.nodes:[node]){
    const assigned=status.targets.filter(t=>t.node_ids.includes(n.id));if(!assigned.length)continue;
    await p.goto(base+"/#node/"+n.id+"/network");
    await p.getByRole("button",{name:"1h",exact:true}).click();const choose=p.getByLabel("探测目标");
    for(const t of all?assigned:[target]){
      await choose.waitFor();if(await choose.inputValue()!==t.id)await choose.selectOption(t.id);
      await p.waitForFunction(()=>document.querySelectorAll(".metric-panel .chart[data-samples]").length===2);
      const ds=await payload(state,historyNet(t,n));await checkPanels(state,ds,["probe","loss"],"network");
      if(n.id===node.id&&t.id===target.id){
        const panel=byMetric(p,"probe"),sample=await point(p,panel);await verify(panel,sample,ds);await screenshot(p,"latency-hover");
        results.example={time:sample.clock,readings:Object.fromEntries(sample.values.map(([,label,v])=>[label,v]))};
        // 在指针没有移动的情况下重建当前视图，读数仍须对应同一张图。
        await p.evaluate(()=>window.dispatchEvent(new Event("mf-theme")));
        await panel.locator('.chart-tip[data-kind="sample"]:not([hidden])').waitFor();
        await verify(panel,await view(panel),await payload(state,historyNet(t,n)));
        if(process.env.MFSTATUS_VERIFY_REFRESH==="1"){
          const previous=await panel.locator("canvas").elementHandle();
          await p.waitForFunction(el=>!el.isConnected,previous,{timeout:50000});await previous.dispose();
          await panel.locator('.chart-tip[data-kind="sample"]:not([hidden])').waitFor();
          await verify(panel,await view(panel),await payload(state,historyNet(t,n)));results.liveRefresh=true;
        }
        const canvas=panel.locator("canvas");await canvas.focus();await canvas.press("End");const last=await view(panel);await verify(panel,last,await payload(state,historyNet(t,n)));
        await canvas.press("ArrowLeft");const prev=await view(panel);assert(prev.at<last.at);await canvas.press("ArrowRight");assert.equal((await view(panel)).at,last.at);
        await canvas.press("Escape");assert.equal(await panel.locator(".chart-tip:not([hidden])").count(),0);await p.mouse.move(3,3);
        await p.getByRole("button",{name:"6h",exact:true}).click();await panel.locator(".chart[data-samples]").waitFor();
        const expanded=await payload(state,historyNet(t,n,6));assert(expanded.to_ms-expanded.from_ms>=6*3600000-1000);
        await verify(panel,await point(p,panel,"mouse",[.95,.97,.94,.89,.8,.65,.5,.3]),expanded);await p.getByRole("button",{name:"1h",exact:true}).click();await panel.locator(".chart[data-samples]").waitFor();
        const alt=assigned.find(a=>a.id!==t.id);if(alt){await p.locator("tbody").getByRole("button",{name:alt.name,exact:true}).click();assert.equal(await choose.inputValue(),alt.id);await byMetric(p,"probe").locator(".chart[data-samples]").waitFor();
          await verify(panel,await point(p,panel),await payload(state,historyNet(alt,n)))}
      }
    }
  }
  await p.close();
  const compare=await openPage();
  for(const t of all?status.targets:[target]){
    const pp=compare.p,ns=status.nodes.filter(n=>t.node_ids.includes(n.id));await pp.goto(base+"/#network/"+t.id);
    await pp.waitForFunction(()=>document.querySelectorAll("[data-metric^=compare-] .chart[data-samples]").length===2);
    const input=await Promise.all(ns.map(n=>payload(compare,historyNet(t,n)))),ds=combine(input,ns,t.interval_seconds);
    for(const k of ["compare-latency","compare-loss"]){
      const panel=byMetric(pp,k),r=await point(pp,panel);assert.deepEqual(r.values.map(x=>x[1]),ns.map(n=>n.name));
      await verify(panel,r,ds,()=>k==="compare-loss"?"loss":"mean_ms");results.compare++;
    }
    await assertPage(pp);
  }
  await compare.p.close();
  const back=await openPage();await back.p.goto(base+"/admin#nodes/"+node.id);await back.p.waitForFunction(()=>document.querySelectorAll(".chart-grid .chart[data-samples]").length===8);
  await checkPanels(back,await payload(back,historyNode(node,1,true)),chartKeys,"admin");
  await back.p.goto(base+"/admin#overview");const picker=back.p.getByLabel("资源趋势节点");await picker.selectOption(node.id);
  for(const k of chartKeys){await back.p.getByLabel("资源趋势指标").selectOption(k);const panel=back.p.locator(".dashboard-grid .chart-panel").first();
    await panel.locator(".chart[data-samples]").waitFor();if(Number(await panel.locator(".chart").getAttribute("data-samples"))){await verify(panel,await point(back.p,panel),await payload(back,historyNode(node,1,true)));results.admin++}}
  await back.p.goto(base+"/admin#network/"+target.id);await back.p.getByLabel("探测来源节点").selectOption(node.id);
  for(const label of ["延迟与抖动","连接失败率"]){const canvas=back.p.locator('canvas[aria-label="'+label+'"]');await canvas.waitFor();const panel=canvas.locator("xpath=ancestor::section[1]");
    await verify(panel,await point(back.p,panel),await payload(back,historyNet(target,node,1,true)));results.admin++}
  await assertPage(back.p);await back.p.close();
  const phone=await browser.newContext({viewport:{width:390,height:844},deviceScaleFactor:2,isMobile:true,hasTouch:true,ignoreHTTPSErrors:local,storageState:await context.storageState()});
  const mobile=await openPage(phone),mp=mobile.p;await mp.goto(base+"/#network/"+target.id+"/"+node.id);
  await mp.waitForFunction(()=>document.querySelectorAll(".metric-panel .chart[data-samples]").length===2);
  for(const k of ["probe","loss"]){
    const panel=byMetric(mp,k),r=await point(mp,panel,"touch");await verify(panel,r,await payload(mobile,historyNet(target,node)));results.mobile++;
    await mp.evaluate(()=>window.dispatchEvent(new Event("mf-theme")));await panel.locator('.chart-tip:not([hidden])').waitFor();assert.equal((await view(panel)).at,r.at);
    if(k==="probe")await screenshot(mp,"mobile-tap");
    await mp.locator("header .wordmark").scrollIntoViewIfNeeded();await mp.touchscreen.tap(2,2);assert.equal(await panel.locator(".chart-tip:not([hidden])").count(),0);
  }
  assert(await mp.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2));
  assert.deepEqual(errors,[]);console.log(JSON.stringify({...results,pageErrors:errors.length}));
}finally{await browser.close()}
