// 对真实界面的登录返回、选中线路、历史统计、交互控件和手机布局做只读验收。
import assert from "node:assert/strict";
import fs from "node:fs";
import {join} from "node:path";
import {chromium} from "playwright";
const base=new URL(process.env.MFSTATUS_URL).origin,local=["localhost","127.0.0.1","[::1]"].includes(new URL(base).hostname);
assert(local||base.startsWith("https://"));
const b=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
const ctx=await b.newContext({viewport:{width:1600,height:1000},colorScheme:"dark",ignoreHTTPSErrors:local});
const p=await ctx.newPage();p.setDefaultTimeout(10000);const errors=[];p.on("pageerror",e=>errors.push(e.message));
const req=async url=>{const r=await p.request.get(base+url);assert.equal(r.status(),200);return r.json()};
const bt=name=>p.getByRole("button",{name,exact:true});
const go=route=>p.goto(base+route);
const snap=async name=>{const dir=process.env.MFSTATUS_SCREENSHOTS;if(!dir)return;fs.mkdirSync(dir,{recursive:true,mode:0o700});const f=join(dir,name+".png");await p.screenshot({path:f});fs.chmodSync(f,0o600)};
const readyQ=()=>p.locator(".q-table tbody tr[data-node]").first().waitFor();
const drawn=()=>p.waitForFunction(()=>document.querySelectorAll(".metric-panel .chart[data-samples]").length===2);
const resource=()=>p.waitForFunction(()=>document.querySelectorAll(".stat-charts .chart[data-samples]").length===8);
let compared=0,overlay=0;
try{
 await go("/");await p.locator("#front-login").waitFor();await p.waitForFunction(()=>!document.querySelector("#main .empty"));await snap("mf-guest-home");
 const guest=await req("/api/status"),anon=await req("/api/status/network/summary?hours=24");
 const allowed=new Set(guest.targets.flatMap(t=>t.node_ids.map(id=>id+"/"+t.id)));assert(anon.lines.every(x=>allowed.has(x.node_id+"/"+x.target_id)));
 await p.locator('nav a[data-view=network]').click();await p.locator(".q-table").waitFor();await snap("mf-guest-network");
 await p.locator("#front-login").click();assert.equal(new URL(p.url()).pathname,"/login");assert.equal(await p.locator("form[method=post] [name=next]").inputValue(),"/#network");await snap("mf-login");
 const pw=p.locator('[name=password]');await pw.fill(fs.readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim());await bt("显示密码").click();assert.equal(await pw.getAttribute("type"),"text");await bt("隐藏密码").click();assert.equal(await pw.getAttribute("type"),"password");
 await bt("登录").click();await p.waitForURL(u=>u.pathname==="/"&&u.hash==="#network");await readyQ();assert(await p.locator("#front-login").isHidden());assert(await p.locator("#front-admin").isVisible());
 const status=await req("/api/status"),n=status.nodes.find(n=>n.name===process.env.MFSTATUS_VERIFY_NODE)||status.nodes.find(n=>status.targets.filter(t=>t.node_ids.includes(n.id)).length>=2)||status.nodes[0];
 const own=status.targets.filter(t=>t.node_ids.includes(n.id));assert(own.length);
 const row=p.locator('.q-table tr[data-node="'+n.id+'"]');
 await snap("mf-network");const operatorDetail=row.locator(".q-operator-detail").first();if(await operatorDetail.count()){await operatorDetail.click();assert(await p.locator("dialog[open] tbody tr").count()>1);await bt("关闭").click()}
 assert.equal(await row.locator(".q-mark").count(),24);assert.equal(await p.locator(".q-timeline i").count(),24);
 const wait=p.waitForResponse(r=>r.url().endsWith("/api/status/network/summary?hours=1"));await bt("1 小时").click();const matrix=await(await wait).json();await row.waitFor();
 const sums=[0,0,0,0,0,0];
 for(const t of own){
   const l=matrix.lines.find(x=>x.node_id===n.id&&x.target_id===t.id);assert(l);const got=[0,0,0,0,0,0];for(const bin of l.bins)for(let i=0;i<6;i++){got[i]+=bin[i+1];sums[i]+=bin[i+1]}
   // 两小时响应覆盖整分钟对齐的窗口。仅用未聚合的探测轮次独立复算。
   if(7200/t.interval_seconds>1000||status.probe_days<1)continue;
   const ds=await req("/api/status/targets/"+t.id+"/history?node="+n.id+"&hours=2");
   const samples=ds.points.filter(x=>x.at_ms>=matrix.from_ms&&x.at_ms<matrix.to_ms);let prev=null;
   const exp=[0,0,0,0,0,0];for(const x of samples){exp[0]+=x.sent;exp[1]+=x.ok;if(Number.isFinite(x.mean_ms)){exp[2]+=x.mean_ms*x.ok;exp[3]+=x.ok;if(prev&&Number.isFinite(prev.mean_ms)&&x.at_ms-prev.at_ms<=2*t.interval_seconds*1000){exp[4]+=Math.abs(x.mean_ms-prev.mean_ms);exp[5]++}}prev=x}
   // 正在采集中偶有上一分钟的轮次延迟入库，仍须核对稳定部分或重新取整个窗口。
   if(got[0]!==exp[0]){const stable=l.bins.filter(b=>b[0]<22).reduce((a,b)=>a+b[1],0);assert.equal(stable,samples.filter(x=>x.at_ms<matrix.from_ms+22*matrix.step_ms).reduce((a,x)=>a+x.sent,0));continue}
   for(let i=0;i<6;i++)assert(Math.abs(got[i]-exp[i])<1e-6*Math.max(1,exp[i]),"质量统计与独立计算不一致 "+i);compared++;
 }
 const number=v=>Number(v.toFixed(1)).toLocaleString("zh-CN");if(sums[3])assert.equal(await row.locator("td").nth(2).locator("b").textContent(),number(sums[2]/sums[3])+" ms");if(sums[0])assert.equal(await row.locator("td").nth(2).locator("small").textContent(),number((sums[0]-sums[1])*100/sums[0])+"%");if(sums[5])assert.equal(await row.locator("td").last().textContent(),number(sums[4]/sums[5])+" ms");
 await bt("卡片").click();assert.equal(await p.locator(".q-card-grid article").count(),status.nodes.length);await bt("表格").click();
 await bt("晚高峰").click();assert.equal(await bt("晚高峰").getAttribute("aria-pressed"),"true");await bt("晚高峰").click();
 await row.locator(".q-mark").last().click();await bt("回到整段").click();await bt("播放回看").click();await bt("暂停回看").click();await bt("回到整段").click();
 await bt("线路 "+status.targets.length).click();await snap("mf-network-lines");const grp=p.getByLabel("节点分组",{exact:true});if(n.group){await grp.selectOption(n.group);assert.equal(await p.locator(".q-table tbody tr[data-node]").count(),status.nodes.filter(x=>x.group===n.group).length);await grp.selectOption("")}
 await row.getByRole("checkbox").check();await p.locator(".q-foot-tools").getByRole("link",{name:own[0].name,exact:true}).click();await drawn();assert.equal(await p.locator('[data-metric="compare-latency"] .chart-legend li').count(),1);
 await go("/#home");await p.locator(".monitor-card").first().waitFor();await snap("mf-home");await bt("查看离线节点").click();assert.equal(await p.locator(".monitor-card").count(),status.nodes.filter(v=>!v.online).length);await bt("查看总节点").click();
 const card=p.locator('.monitor-card[data-node="'+n.id+'"]');await card.getByRole("button",{name:"切换延迟监控目标"}).click();await p.locator("dialog[open]").getByRole("button",{name:own[0].name,exact:true}).click();
 assert.equal(await card.locator('[data-field=latency] .reading-label small').textContent(),own[0].name);if(own.length>1)assert.equal(await card.locator('[data-field=loss] .reading-label small').textContent(),"综合");
 await card.getByRole("button",{name:"丢包率最近 24 小时趋势"}).click();assert.equal(await p.locator("dialog[open] tbody tr").count(),24);await bt("关闭").click();await card.locator(".card-name").click();await resource();await snap("mf-detail");assert.equal(await p.locator(".resource-instrument .stat-dial").count(),4);assert.equal(await p.locator(".mini-trend").count(),4);
 await p.getByLabel("节点选择器").click();await p.getByRole("searchbox",{name:"搜索节点"}).fill(n.name);assert.equal(await p.getByLabel("切换节点").locator("option").count(),1);await p.keyboard.press("Escape");
 if(status.nodes.length>1){const index=status.nodes.findIndex(x=>x.id===n.id),key=index<status.nodes.length-1?"]":"[",other=status.nodes[index+(key==="]"?1:-1)];await p.locator("#main h1").click();await p.keyboard.press(key);await p.waitForURL(u=>u.hash==="#node/"+other.id);await p.locator(".node-identity h1").filter({hasText:other.name}).waitFor();await p.keyboard.press(key==="]"?"[":"]");await p.waitForURL(u=>u.hash==="#node/"+n.id);await resource()}
 await p.locator("#node-tools").getByRole("link",{name:"网络质量"}).click();await drawn();assert.equal(await p.locator(".trend-list tbody tr").count(),own.length);assert.equal(await p.getByLabel("探测目标").inputValue(),"");await snap("mf-detail-network");
 if(own.length>1){overlay=await p.locator('[data-metric="probe"] .chart-legend li').count();assert.equal(overlay,own.length);await bt("对比模式").click();await p.getByLabel("对比 "+own[0].name,{exact:true}).check();await p.getByLabel("对比 "+own[1].name,{exact:true}).check();await drawn();assert.equal(await p.locator('[data-metric="probe"] .chart-legend li').count(),2)}
 await bt("按问题排序").click();await p.getByLabel("探测目标").selectOption(own[0].id);await drawn();assert.equal(await p.locator('[data-metric="probe"] canvas').getAttribute("data-series"),"mean_ms,max_ms,jitter_ms");
 await bt("连接缺失点").click();await drawn();await bt("区域缩放").click();await drawn();const plot=p.locator('[data-metric="probe"] canvas');await plot.scrollIntoViewIfNeeded();const rect=await plot.boundingBox();await p.mouse.move(rect.x+.55*rect.width,rect.y+.5*rect.height);await p.mouse.down();await p.mouse.move(rect.x+.96*rect.width,rect.y+.45*rect.height,{steps:4});await p.mouse.up();await p.getByText("已缩放",{exact:true}).waitFor();await bt("缩放还原").click();await drawn();
 const download=p.waitForEvent("download");await bt("保存为图片").click();const image=await download;assert.equal(image.suggestedFilename(),"mfstatus-network.png");const path=await image.path();assert.deepEqual([...fs.readFileSync(path).subarray(0,8)],[137,80,78,71,13,10,26,10]);await image.delete();
 await bt("P95/P99 线").click();assert.equal(await bt("P95/P99 线").getAttribute("aria-pressed"),"false");await p.getByLabel("数据粒度").selectOption("900000");await drawn();await bt("30d").click();await drawn();if(status.probe_days<30)await p.getByText("仅保留最近 "+status.probe_days+" 天").waitFor();
 await p.setViewportSize({width:390,height:844});for(const [url,sel,name] of [["/","#main .monitor-card","home"],["/#node/"+n.id,".stat-charts canvas","detail"],["/#node/"+n.id+"/network",".node-trends canvas","detail-network"],["/#network",".q-table","network"]]){await go(url);await p.locator(sel).first().waitFor();assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+2),"手机页面横向溢出 "+name);await snap("mf-"+name+"-phone")}
 assert.deepEqual(errors,[]);console.log(JSON.stringify({authenticatedReturn:"/#network",guestNodes:guest.nodes.length,monitoredNodes:status.nodes.length,assignedPairs:matrix.lines.length,independentlyRecalculatedLines:compared,overlayLines:overlay,mobilePages:4,pageErrors:errors.length}));
}finally{await b.close()}
