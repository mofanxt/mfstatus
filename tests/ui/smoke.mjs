// 只读验收真实页面。截图路径和密码文件由运行人提供，不输出身份凭据和节点标识。
import assert from "node:assert/strict";
import fs from "node:fs";
import {join} from "node:path";
import {chromium} from "playwright";

const base=new URL(process.env.MFSTATUS_URL||"http://127.0.0.1:8080").origin;
const loopback=["127.0.0.1","localhost","[::1]"].includes(new URL(base).hostname);
const secret=fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim();
if(!loopback&&!base.startsWith("https://"))throw Error("远端验收需要 HTTPS");
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
const context=await browser.newContext({viewport:{width:1920,height:936},ignoreHTTPSErrors:loopback});
const page=await context.newPage();page.setDefaultTimeout(8500);
const errors=[],hits=[];
page.on("pageerror",e=>errors.push(e.message));
page.on("request",r=>{if(r.url().includes("/history?"))hits.push(r.url())});
const snap=async name=>{if(process.env.MFSTATUS_SCREENSHOTS){fs.mkdirSync(process.env.MFSTATUS_SCREENSHOTS,{recursive:true,mode:0o700});const path=join(process.env.MFSTATUS_SCREENSHOTS,name+".png");await page.screenshot({path});fs.chmodSync(path,0o600)}};
const go=x=>page.goto(base+x);
const heading=x=>page.getByRole("heading",{name:x,exact:true}).first().waitFor();
const press=x=>page.getByRole("button",{name:x,exact:true}).click();
const read=async p=>{const r=await page.request.get(base+p);assert.equal(r.status(),200);return r.json()};
const number=(n,d=1)=>Number.isFinite(n)?Number(n.toFixed(d)).toLocaleString("zh-CN"):"—";
const pct=n=>Number.isFinite(n)?number(n)+"%":"—";
const speed=n=>{if(!Number.isFinite(n))return "—";const [d,u]=[[1e9,"Gbps"],[1e6,"Mbps"],[1e3,"Kbps"],[1,"bps"]].find(([d])=>d===1||n*8>=d);return (n*8/d).toFixed(d===1?0:2)+" "+u};
const ratio=(n,d)=>Number.isFinite(n)?n.toFixed(d)+"%":"—";
const io=n=>Number.isFinite(n)?n>=2**20?number(n/2**20)+" MiB/s":number(n/1024)+" KiB/s":"—";
const dataset=()=>page.locator(".metric-panel").evaluateAll(els=>Object.fromEntries(els.map(el=>[el.dataset.metric,Number(el.querySelector(".chart").dataset.samples)])));
const noOverflow=()=>page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2);
const ready=()=>page.waitForFunction(()=>document.querySelectorAll(".metric-panel .chart[data-samples]").length===8);
const resourceKeys=["cpu","mem","storage","net","io","load","tcp","temp"];
try{
  // 同一快照中的节点、策略、公开边界和每张卡片的读数须一致。
  const anonymous=await read("/api/status");assert.equal(anonymous.logged_in,false);
  await go("/#network");await page.locator(".quality-overview").waitFor();assert(await page.locator("#front-login").isVisible());assert(await page.locator("#front-admin").isHidden());
  await page.locator("#front-login").click();assert.equal(new URL(page.url()).pathname,"/login");assert.equal(await page.locator('[name=next]').inputValue(),"/#network");
  assert.equal(await page.getByLabel("用户名",{exact:true}).getAttribute("autocomplete"),"username");assert.equal(await page.getByLabel("管理员密码").getAttribute("autocomplete"),"current-password");await snap("00-login");
  await go("/admin#nodes");await page.getByLabel("管理员密码").fill(secret);await press("登录");await heading("节点列表");
  const overview=await read("/api/overview"),targets=await read("/api/targets");
  const nodeCount=overview.nodes.length;assert(nodeCount>0);
  const exposed=overview.nodes.filter(n=>n.enabled&&n.public);
  assert.deepEqual(anonymous.nodes.map(n=>n.id).sort(),exposed.map(n=>n.id).sort());
  const waitFront=page.waitForResponse(r=>r.url()===base+"/api/status"&&r.status()===200);
  await go("/");const status=await (await waitFront).json();await page.waitForSelector(".monitor-card");
  assert.equal(await page.locator(".monitor-card").count(),nodeCount);
  const cards=await page.locator(".monitor-card").evaluateAll(rows=>rows.map(el=>({id:el.dataset.node,fields:Object.fromEntries([...el.querySelectorAll("[data-field]")].map(x=>[x.dataset.field,x.querySelector(".window-readings")?Object.fromEntries([...x.querySelectorAll("[data-stat]")].map(y=>[y.dataset.stat,y.querySelector("strong").textContent.trim().replace(/\s+/g," ")])):x.querySelector("strong").textContent.trim()])),strips:[...el.querySelectorAll(".quality-strip")].map(x=>x.children.length)})));
  for(const card of cards){
    const n=status.nodes.find(n=>n.id===card.id),s=n.sample_fresh?n.latest:null;
    for(const [name,key,group,fmt] of [["cpu","cpu","cpu",v=>ratio(v,2)],["mem","mem","memory",v=>ratio(v,2)],["disk","disk_percent","storage",v=>ratio(v,1)],["swap","swap","swap",pct],["down","rx_bps","bandwidth",speed],["up","tx_bps","bandwidth",speed],["read","disk_read_bps","disk_io",io],["write","disk_write_bps","disk_io",io]]){
      const flags=n.aggregations[group],observed=key==="cpu"?{peak:s?.cpu_peak,average:s?.cpu_avg}:s?.stats?.[key],expected={};
      if(flags.peak)expected.peak=fmt(key==="cpu"||s?.stats_version===1?observed?.peak:null);
      assert.deepEqual(card.fields[name],expected,name);
    }
    const ts=status.targets.filter(t=>t.node_ids.includes(n.id));
    const recent=status.probes.filter(p=>p.node_id===n.id&&ts.some(t=>t.id===p.target_id));
    const samples=recent.filter(p=>n.online&&status.now_ms-p.at_ms<=p.fresh_for_ms);
    const missing=!ts.length?"暂无":!n.enabled?"停用":!n.last_seen_ms?"待接入":!n.online?"节点离线":recent.length===ts.length?"数据过期":recent.length?"无当前数据":"待采样";
    let sent=0,ok=0,weighted=0;for(const r of samples){sent+=r.sent;ok+=r.ok;if(r.ok)weighted+=r.ok*r.mean_ms}
    assert.equal(card.fields.latency,ok?number(weighted/ok,0)+" ms":sent?"不可用":missing);assert.equal(card.fields.loss,sent?pct((sent-ok)*100/sent):missing);assert.deepEqual(card.strips,[24,24]);
  }
  assert.equal(await page.locator('.monitor-card [data-stat="average"],.monitor-summary [data-stat="average"],.monitor-card [data-stat="legacy"]').count(),0);
  for(const [i,key] of ["rx_bps","tx_bps"].entries()){
    const peaks=status.nodes.filter(n=>n.online&&n.sample_fresh&&n.aggregations.bandwidth.peak&&n.latest?.stats_version===1).map(n=>n.latest.stats?.[key]?.peak).filter(Number.isFinite);
    const box=page.locator(".net-summary .speed-head").nth(i);
    if(status.nodes.some(n=>n.aggregations.bandwidth.peak))assert.equal((await box.locator('[data-stat="peak"] strong').textContent()).trim().replace(/\s+/g," "),speed(peaks.length?peaks.reduce((a,b)=>a+b,0):null));
    else assert.match(await box.innerText(),/峰值未启用/);
  }
  const first=page.locator(".monitor-card").first(),cardRect=await first.boundingBox();
  const chosen=status.nodes.find(n=>n.name===process.env.MFSTATUS_VERIFY_NODE)||status.nodes[0];
  await snap("01-home");
  await first.locator("summary").click();await first.getByText("监控详情",{exact:true}).waitFor();await first.locator("summary").click();
  const monitored=status.nodes.find(n=>status.targets.some(t=>t.node_ids.includes(n.id)));
  if(monitored){
    const t=status.targets.find(t=>t.node_ids.includes(monitored.id)),card=page.locator('.monitor-card[data-node="'+monitored.id+'"]');
    await card.locator("summary").click();await card.getByLabel("卡片探测目标").selectOption(t.id);
    const previous=status.probes.find(p=>p.node_id===monitored.id&&p.target_id===t.id);
    const probe=previous&&monitored.online&&status.now_ms-previous.at_ms<=previous.fresh_for_ms?previous:null;
    const missing=!monitored.enabled?"停用":!monitored.last_seen_ms?"待接入":!monitored.online?"节点离线":previous?"数据过期":"待采样";
    assert.equal(await card.locator('[data-field="latency"] .reading-label small').textContent(),t.name);
    assert.equal(await card.locator('[data-field="latency"] strong').textContent(),probe?.ok?number(probe.mean_ms,0)+" ms":probe?"不可用":missing);
    assert.equal(await card.locator('[data-field="loss"] strong').textContent(),probe?.sent?pct(100*(probe.sent-probe.ok)/probe.sent):missing);
    const caps=await card.locator(".quality-strip span").evaluateAll(els=>els.map(e=>e.title));
    assert.equal(caps.length,48);assert(caps.every(s=>/^\d{2}:\d{2} · .+/.test(s)),"每小时色条应有时间和读数或缺测说明");
    await card.locator("summary").click();await card.getByLabel("卡片探测目标").selectOption("");
  }
  await press("列表视图");assert.equal(await page.locator(".node-list tbody tr").count(),nodeCount);await press("卡片视图");
  await press("三网");assert.equal(await first.locator(".carrier-cell").count(),3);await press("综合");
  await press("名称");await press("切换排序方向");await page.getByRole("switch").check();await page.getByRole("switch").uncheck();
  await press("收起排序");await press("展开排序");
  const tags=page.locator(".region-chips button");if(await tags.count()){const expected=Number(await tags.first().locator("small").getAttribute("data-total"));await tags.first().click();assert.equal(await page.locator(".monitor-card").count(),expected);await tags.first().click()}
  if(chosen.group){await page.getByLabel("分组",{exact:true}).selectOption(chosen.group);assert.equal(await page.locator(".monitor-card").count(),status.nodes.filter(n=>n.group===chosen.group).length);await page.getByLabel("分组",{exact:true}).selectOption("")}
  await page.getByLabel("节点状态",{exact:true}).selectOption("offline");assert.equal(await page.locator(".monitor-card").count(),status.nodes.filter(n=>!n.online).length);await page.getByLabel("节点状态",{exact:true}).selectOption("");
  const before=hits.length;await page.locator('.monitor-card[data-node="'+chosen.id+'"] .card-name').click();await ready();
  assert.equal(hits.length-before,1,"八组资源图共用一次历史请求");
  assert.equal(await page.locator(".resource-instrument").count(),4);await press("1 小时");await ready();const drawn=await dataset();assert.deepEqual(Object.keys(drawn).sort(),[...resourceKeys].sort());
  const raw=await read("/api/status/nodes/"+chosen.id+"/history?hours=1");
  for(const [i,keys] of Object.entries({cpu:["cpu_peak","cpu_avg"],mem:["mem","swap"],storage:["disk_percent","root_percent"],net:["rx_bps","tx_bps"],io:["disk_read_bps","disk_write_bps"],load:["load1","load5","load15"],tcp:["tcp","tcp_established"],temp:["temp_c"]})){
    assert.equal(drawn[i]>0,raw.points.some(p=>keys.some(k=>Number.isFinite(p[k]))),i+" 图上样本与历史不符");
  }
  assert(drawn.cpu>0&&drawn.mem>0&&drawn.net>0&&drawn.io>0&&drawn.tcp>0,"需使用有历史记录的验收节点");
  if(!drawn.temp)await page.getByText("所选时段没有温度读数").waitFor();await snap("02-resources");
  for(const title of ["硬盘使用详情","网络设备"]){const panel=page.locator(".device-panel").filter({hasText:title});await panel.locator("summary").click();await page.waitForFunction(t=>[...document.querySelectorAll(".device-panel[open]")].some(el=>el.textContent.includes(t)&&(el.querySelector("tbody")||el.textContent.includes("暂无设备上报"))),title);await panel.locator("summary").click()}
  await press("6 小时");await ready();assert(hits.at(-1).includes("hours=6"));
  if(nodeCount>1){await page.getByLabel("节点选择器").click();await page.getByLabel("切换节点").selectOption(status.nodes.find(n=>n.id!==chosen.id).id);await ready();await page.getByLabel("节点选择器").click();await page.getByLabel("切换节点").selectOption(chosen.id);await ready()}
  const ownTargets=status.targets.filter(t=>t.node_ids.includes(chosen.id));await page.locator(".route-tabs").getByText("网络质量",{exact:true}).click();
  if(ownTargets.length){await page.waitForSelector('[data-metric="loss"] .chart[data-samples]');assert.equal(await page.locator("tbody tr").count(),ownTargets.length);await page.getByLabel("探测目标").selectOption(ownTargets.at(-1).id);await page.waitForSelector('[data-metric="probe"] canvas')}
  const empty=status.nodes.find(n=>!status.targets.some(t=>t.node_ids.includes(n.id)));
  if(empty){await page.getByLabel("节点选择器").click();await page.getByLabel("切换节点").selectOption(empty.id);await page.getByText("此节点尚未分配 TCPing 目标").waitFor()}
  if(status.targets.length){
    await go("/#network");await page.waitForSelector(".q-table tbody tr[data-node]");await snap("03-network-matrix");await press("搜索节点或线路");await page.getByRole("searchbox",{name:"搜索节点或线路"}).fill("no-matching-monitor");await page.getByText("没有匹配的节点或线路").waitFor();await page.getByRole("searchbox",{name:"搜索节点或线路"}).fill("");
    await page.getByRole("link",{name:"跨节点对比",exact:true}).click();const multi=status.targets.find(t=>t.node_ids.length>1)||status.targets[0];await page.locator(".network-index").getByRole("button",{name:multi.name,exact:true}).click();
    await page.waitForSelector('[data-metric="compare-loss"] .chart[data-samples]');assert.equal(await page.locator('[data-metric="compare-latency"] .chart-legend li').count(),multi.node_ids.length);
    await snap("03-network");await go("/#network/"+multi.id+"/"+multi.node_ids[0]);await page.waitForSelector('[data-metric="probe"] canvas');assert.equal(await page.getByLabel("探测目标").inputValue(),multi.id);
  }
  await go("/admin#overview");await heading("资源趋势");await page.getByLabel("资源趋势指标").selectOption("net");await page.waitForSelector('canvas[aria-label="网络带宽"]');
  await go("/admin#nodes");await heading("节点列表");await page.getByLabel("搜索节点",{exact:true}).fill(chosen.name);await page.locator("#node-rows tbody tr").first().getByRole("button",{name:"编辑",exact:true}).click();
  for(const label of ["监控上报（秒）","任务轮询（秒）","CPU 峰值","CPU 平均值","网络带宽 峰值","网络带宽 平均值","CPU 采集间隔（秒）","每批最多派发的探测任务","国家或地区代码"])await page.getByLabel(label,{exact:true}).waitFor();await press("取消");
  await go("/admin#nodes/"+chosen.id);await heading("资源历史");await page.waitForFunction(()=>document.querySelectorAll(".chart-grid canvas").length===8);await heading("磁盘与挂载点");await heading("网络接口");
  await go("/admin#groups");await heading("节点分组");assert.equal(await page.locator("tbody tr").count(),overview.groups.length);
  await go("/admin#sources");await heading("来源节点");assert.equal(await page.locator("tbody tr").count(),nodeCount);
  await go("/admin#network");if(targets.length){
    await heading("监控目标列表");assert.equal(await page.locator("tbody tr").count(),Math.min(20,targets.length));
    await page.getByRole("link",{name:"查看状态页"}).waitFor();
    if(targets.length>5){await page.getByLabel("每页目标数").selectOption("5");assert.equal(await page.locator("tbody tr").count(),5);await press("下一页");assert(await page.locator("tbody tr").count()>0);await press("上一页");await page.getByLabel("每页目标数").selectOption("20")}
    await press("按成功率排序");await page.getByLabel("搜索目标").fill("no-matching-target");await page.getByText("没有符合筛选条件的目标").waitFor();await page.getByLabel("搜索目标").fill("");
    if(await page.getByLabel("全部运营商").locator("option").count()>1){await page.getByLabel("全部运营商").selectOption({index:1});assert(await page.locator("tbody tr").count()>0);await page.getByLabel("全部运营商").selectOption("")}
    await snap("04-admin-targets");await page.locator("tbody tr").first().getByRole("link",{name:"查看"}).click();await heading("各来源最近一次探测");
    await press("编辑目标");for(const label of ["运营商","地址族","每轮尝试次数","轮内尝试间隔（毫秒）","单次超时（毫秒）"])await page.getByLabel(label,{exact:true}).waitFor();await press("取消");
  }
  await page.getByLabel("界面主题").click();await press("日间模式");assert.equal(await page.locator("html").getAttribute("data-theme"),"light");
  await go("/#node/"+chosen.id);await ready();assert.equal(await page.locator("html").getAttribute("data-theme"),"light");await page.getByLabel("界面主题").click();await press("夜间模式");await ready();
  await page.setViewportSize({width:390,height:844});
  for(const [url,selector] of [["/","#main .monitor-card"],["/#node/"+chosen.id,".metric-panel canvas"],["/#network",".q-table"],["/admin#nodes","#node-rows table"],["/admin#network",targets.length?".target-filter":"#main .panel"],["/admin#sources","tbody tr"]]){
    await go(url);await page.waitForSelector(selector);assert(!/\[object (?:HTML|SVG|Object)|\b(?:NaN|undefined)\b/.test(await page.locator("main").innerText()));assert(await noOverflow(),"手机页面横向溢出 "+url);if(url.startsWith("/#node"))await snap("05-mobile-detail");
  }
  await go("/#home");await page.waitForSelector(".monitor-card");await page.locator("#front-logout").click();await page.waitForFunction(()=>document.querySelector("#front-logout").hidden);assert.equal((await read("/api/status")).logged_in,false);
  assert(await page.locator("#front-login").isVisible());assert(await page.locator("#front-admin").isHidden());
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({nodes:nodeCount,targets:targets.length,groups:overview.groups.length,anonymous:exposed.length,cardFields:nodeCount*10,defaultResourcePanels:drawn,requestCountPerNode:1,networkViews:status.targets.length?2:0,adminSections:5,mobilePages:6,firstCard:{x:cardRect.x,y:cardRect.y,width:cardRect.width,height:cardRect.height},pageErrors:errors.length}));
}finally{await browser.close()}
