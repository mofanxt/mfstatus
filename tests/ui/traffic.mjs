// 核对首页、节点卡片、列表、节点详情和后台的流量读数与接口一致。只读，可用于正式面板。
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {chromium} from "playwright";

const base=new URL(process.env.MFSTATUS_URL||"http://127.0.0.1:8080").origin;
const loopback=["127.0.0.1","localhost","[::1]"].includes(new URL(base).hostname);
if(!loopback&&!base.startsWith("https://"))throw Error("远端验收需要 HTTPS");
const password=readFileSync(process.env.MFSTATUS_PASSWORD_FILE,"utf8").trim();
const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined,args:["--no-proxy-server"]});
const errors=[];
const units=["B","KiB","MiB","GiB","TiB","PiB"];
// 与前端 trafficBytes 一致。
function fmt(n){let v=Math.max(0,n),i=0;while(v>=1000&&i<units.length-1){v/=1024;i++}return (i===0?String(Math.round(v)):v.toFixed(v<100?2:v<1000?1:0))+" "+units[i]}
const total=p=>(p?.rx||0)+(p?.tx||0);
const clean=s=>s.replace(/\s+/g," ").trim();
try{
 const context=await browser.newContext({viewport:{width:1440,height:900}});
 const page=await context.newPage();
 page.on("pageerror",e=>errors.push(String(e)));
 page.on("console",m=>{if(m.type()==="error")errors.push(m.text())});
 // 正式面板持续上报：把页面收到的第一份状态固定下来，读数与断言使用同一份数据。
 let frozen=null;
 await page.route(u=>u.pathname==="/api/status",async route=>{if(!frozen){const r=await route.fetch();frozen=await r.json()}await route.fulfill({json:frozen})});
 await page.goto(base+"/login");
 await page.fill("input[name=password]",password);
 await Promise.all([page.waitForURL(u=>!u.pathname.startsWith("/login")),page.click("button[type=submit]")]);
 await page.goto(base+"/#home");await page.reload();await page.waitForSelector(".traffic-summary");
 const status=frozen;
 const nodes=status.nodes;
 assert.ok(nodes.length>0,"没有可见节点");
 for(const n of nodes)assert.ok(n.traffic?.today&&n.traffic?.month&&n.traffic.reset_day>=1,"节点缺少流量汇总："+n.name);

 // 首页概览：今日、本月合计。
 const sum=k=>nodes.reduce((a,n)=>({rx:a.rx+(n.traffic[k].rx||0),tx:a.tx+(n.traffic[k].tx||0)}),{rx:0,tx:0});
 const boxes=await page.locator(".traffic-summary .traffic-box strong").allTextContents();
 assert.deepEqual(boxes.map(clean),[fmt(total(sum("today"))),fmt(total(sum("month")))]);

 // 节点卡片。
 let cards=0;
 for(const n of nodes){
  const card=page.locator(`.monitor-card[data-node="${n.id}"] .card-traffic`);
  const values=(await card.locator(".reading-value").allTextContents()).map(clean);
  assert.deepEqual(values,[fmt(total(n.traffic.today)),fmt(total(n.traffic.month))],n.name);
  cards++;
 }

 // 列表视图。
 await page.locator('[aria-label="列表视图"]').click();
 const headers=(await page.locator(".node-list th").allTextContents()).map(clean);
 const ti=headers.indexOf("今日流量"),mi=headers.indexOf("本月流量");
 assert.ok(ti>0&&mi>0,"列表缺少流量列");
 const firstRow=page.locator(".node-list tbody tr").first();
 assert.equal(clean(await firstRow.locator("td").nth(ti).locator(".traffic-cell").textContent()),fmt(total(nodes[0].traffic.today)));
 await page.locator('[aria-label="卡片视图"]').click();

 // 节点详情：统计块、周期表与柱状图读数。
 const n=nodes[0];
 const trafficResponse=page.waitForResponse(r=>{const u=new URL(r.url());return u.pathname==="/api/status/nodes/"+n.id+"/traffic"&&u.searchParams.get("days")==="31"});
 await page.goto(base+"/#node/"+n.id);
 const history=await (await trafficResponse).json();
 assert.equal(history.days.length,31);assert.equal(history.cycles.length,12);
 await page.waitForSelector(".traffic-tiles");
 const tiles=(await page.locator(".traffic-tile strong").allTextContents()).map(clean);
 assert.equal(tiles[0],fmt(total(history.summary.today)));assert.equal(tiles[1],fmt(total(history.summary.yesterday)));assert.equal(tiles[2],fmt(total(history.summary.month)));
 const cycleTotals=(await page.locator(".traffic-cycles tbody tr td:nth-child(4)").allTextContents()).map(clean);
 assert.deepEqual(cycleTotals,history.cycles.slice().reverse().map(c=>fmt(total(c))));
 const chart=page.locator(".traffic-bars");await chart.focus();await page.keyboard.press("End");
 const last=history.days.at(-1);
 const tip=page.locator(".traffic-tip");await tip.waitFor({state:"visible"});
 assert.ok(clean(await tip.locator("time").textContent()).startsWith(last.day));
 assert.deepEqual((await tip.locator("dd").allTextContents()).map(clean),[fmt(last.rx),fmt(last.tx),fmt(last.rx+last.tx)]);
 await page.keyboard.press("Home");
 assert.ok(clean(await tip.locator("time").textContent()).startsWith(history.days[0].day));
 await page.keyboard.press("Escape");await tip.waitFor({state:"hidden"});
 await page.locator(".traffic-panel .chip",{hasText:"90 天"}).click();
 await page.waitForFunction(()=>document.querySelector(".traffic-legend .muted")?.textContent.includes("90"));

 // 后台：总览统计、节点列表列与编辑表单中的重置日。
 await page.goto(base+"/admin#nodes");await page.waitForSelector("#node-rows table");
 const adminHeaders=(await page.locator("#node-rows th").allTextContents()).map(clean);
 assert.ok(adminHeaders.includes("今日流量")&&adminHeaders.includes("本月流量"));
 await page.locator("#node-rows tbody tr").first().getByRole("button",{name:"编辑"}).click();
 const reset=page.locator('#modal input[name="traffic_reset_day"]');
 const editedName=clean(await page.locator("#node-rows tbody tr").first().locator(".node-link").textContent());
 assert.equal(await reset.inputValue(),String(nodes.find(x=>x.name===editedName)?.traffic.reset_day??1));
 await page.keyboard.press("Escape");
 await page.goto(base+"/admin#nodes/"+n.id);await page.waitForSelector(".traffic-tiles");

 // 手机布局不得溢出。
 const phone=await browser.newContext({viewport:{width:390,height:844},storageState:await context.storageState()});
 const mobile=await phone.newPage();mobile.on("pageerror",e=>errors.push(String(e)));
 await mobile.goto(base+"/#home");await mobile.waitForSelector(".traffic-summary");
 const overflow=await mobile.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
 assert.ok(overflow<=1,"手机首页横向溢出 "+overflow);
 await mobile.goto(base+"/#node/"+n.id);await mobile.waitForSelector(".traffic-tiles");
 assert.ok(await mobile.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth)<=1,"手机详情横向溢出");
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({nodes:nodes.length,cards,cycles:history.cycles.length,days:history.days.length,pageErrors:errors.length}));
}finally{await browser.close()}
