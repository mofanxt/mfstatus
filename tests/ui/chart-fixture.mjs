// 在独立的本机页面用已知时刻和数值验收边界，无需启动面板或登录。
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {readFile} from "node:fs/promises";
import {chromium} from "playwright";

const assets=new Set(["charts.js","forms.js","chart-readout.js","style.css","front.css","resource-stats.js"]);
const html='<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/assets/style.css"><link rel="stylesheet" href="/assets/front.css"><dialog id="modal"></dialog><main style="margin:20px;max-width:720px"><section class="metric-panel panel"><h2>采样验收</h2><div class="chart" style="height:175px"></div></section><button>结束查看</button></main>';
const server=createServer(async(req,res)=>{
  if(req.url==="/"){res.writeHead(200,{"Content-Type":"text/html; charset=utf-8"});res.end(html);return}
  const name=req.url?.split("/").at(-1);
  if(!assets.has(name)){res.writeHead(404);res.end();return}
  const body=await readFile(new URL("../../internal/panel/web/"+name,import.meta.url));
  res.writeHead(200,{"Content-Type":name.endsWith("css")?"text/css":"text/javascript"});res.end(body);
});
await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_PATH||undefined});
  const base="http://127.0.0.1:"+server.address().port,p=await browser.newPage({viewport:{width:1000,height:750}});
  const errors=[];p.on("pageerror",e=>errors.push(e.message));await p.goto(base);
  const flags=await p.evaluate(async()=>{
    const {readings}=await import("/assets/resource-stats.js");
    return [readings({cpu_peak:37},"cpu",{cpu:{peak:false,average:true}}),readings({cpu_peak:37},"cpu",{}),readings({cpu_peak:37},"cpu",{cpu:{peak:false,average:false}})];
  });
  assert.deepEqual(flags,[[["average","平均",null]],[["peak","峰值",37]],[]].map(rows=>rows.map(([a,b,c])=>[a,b,c===null?undefined:c])));
  const totals=await p.evaluate(async()=>{
    const {totalRows}=await import("/assets/resource-stats.js");
    const real={stats_version:1,stats:{rx_bps:{peak:0,average:0}}};
    return [[],[{online:false,sample_fresh:false,latest:real}],[{online:true,sample_fresh:false,latest:real}],[{online:true,sample_fresh:true,latest:real}]].map(ns=>totalRows(ns,"rx_bps").map(r=>r[2]));
  });assert.deepEqual(totals,[[0],[null],[null],[0,0]]);
  const start=Date.UTC(2024,0,1,0,0,0),step=10000;
  const sample=(sec,mean,max,jitter,ok=5)=>({at_ms:start+sec*1000,mean_ms:mean,max_ms:max,jitter_ms:jitter,sent:5,ok,loss:(5-ok)*20});
  const points=[sample(0,0,1,null),sample(10,11.5,17,0),sample(20,null,null,null,0),sample(90,26,31,2,4),sample(100,14,14,0)];
  const series=[{key:"mean_ms",label:"平均延迟",color:"blue"},{key:"max_ms",label:"最高延迟",color:"violet"},{key:"jitter_ms",label:"抖动",color:"teal"}];
  async function plot(rows=points,curves=series,unit="ms",theme="dark"){
    await p.evaluate(async({start,step,rows,curves,unit,theme})=>{
      document.documentElement.dataset.theme=theme;
      const mod=await import("/assets/charts.js");const root=document.querySelector(".chart");
      mod.plot(root,{from_ms:start,to_ms:start+100000,step_ms:step,points:rows},curves,{source:"fixture",timezone:"Asia/Taipei",format:x=>x+(unit==="%"?"%":" ms")});
    },{start,step,rows,curves,unit,theme});
  }
  const c=p.locator("canvas"),tip=p.getByRole("tooltip"),rows=()=>tip.locator("dd").allTextContents();
  const at=()=>tip.locator("time").getAttribute("datetime");
  const color=()=>tip.locator(".swatch").first().evaluate(el=>el.style.backgroundColor);
  await plot();await c.focus();await c.press("Home");assert.equal(await at(),new Date(start).toISOString());
  assert.deepEqual(await rows(),["0 ms","1 ms","—"]);
  const bounds=await c.boundingBox(),cursor=p.locator(".chart-cursor");
  const cursorX=async()=>bounds.x+parseFloat(await cursor.evaluate(e=>e.style.left));
  const x0=await cursorX();await c.press("End");const x1=await cursorX(),y=bounds.y+bounds.height/2;
  const hover=async sec=>p.mouse.move(x0+(x1-x0)*sec/100,y);
  await c.press("Escape");await hover(.2);
  assert.equal(await at(),new Date(start).toISOString());assert.equal(await tip.locator("dt").count(),3);
  const firstTip=await tip.boundingBox();assert(firstTip.x+firstTip.width<=bounds.x+bounds.width);
  await hover(10);assert.deepEqual(await rows(),["11.5 ms","17 ms","0 ms"]);
  await hover(20);assert.deepEqual(await rows(),["—","—","—"]);assert.match(await tip.innerText(),/本轮连接全部失败/);
  await hover(55);assert.equal(await tip.getAttribute("data-kind"),"gap");assert.match(await tip.innerText(),/该时刻附近没有采样/);
  assert.equal(await tip.locator("dl").isVisible(),false);
  await hover(99.7);assert.equal(await at(),new Date(start+100000).toISOString());assert.deepEqual(await rows(),["14 ms","14 ms","0 ms"]);
  const lastTip=await tip.boundingBox();assert(lastTip.x>=bounds.x&&lastTip.x+lastTip.width<=bounds.x+bounds.width);
  // 移动指针只更新读数。逐点浏览期间不重绘曲线，也不发出新的资源请求。
  await p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
  const counters=await p.evaluate(()=>{
    window.testStrokes=0;const stroke=CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke=function(...args){window.testStrokes++;return stroke.apply(this,args)};
    return performance.getEntriesByType("resource").length;
  });
  for(const sec of [1,9,21,50,90,99.7])await hover(sec);
  assert.equal(await p.evaluate(()=>window.testStrokes),0);
  assert.equal(await p.evaluate(()=>performance.getEntriesByType("resource").length),counters);
  const dark=await color();await plot(points,series,"ms","light");await tip.waitFor();
  assert.equal(await at(),new Date(start+100000).toISOString());assert.notEqual(await color(),dark);
  await p.mouse.move(1,1);assert.equal(await tip.count(),0);
  const failed=points.map(r=>({...r,mean_ms:null,max_ms:null,jitter_ms:null,ok:0,loss:100}));
  await plot(failed);assert.match(await p.locator(".chart-empty").innerText(),/均失败/);
  await c.focus();await c.press("End");assert.deepEqual(await rows(),["—","—","—"]);assert.match(await tip.innerText(),/全部失败/);await c.press("Escape");
  await plot([{at_ms:start+10000,r1:null,r2:29,failed_keys:["r1"]}],[{key:"r1",label:"线路甲",color:"blue"},{key:"r2",label:"线路乙",color:"teal"}]);await c.focus();await c.press("End");assert.deepEqual(await rows(),["—","29 ms"]);assert.match(await tip.innerText(),/线路甲 连接全部失败/);
  await plot(failed,[{key:"loss",label:"TCP 连接失败率",color:"amber"}],"%");await c.focus();await c.press("End");assert.deepEqual(await rows(),["100%"]);
  await plot([],series);await c.hover();assert.match(await p.locator(".chart-empty").innerText(),/暂无采样/);assert.equal(await tip.count(),0);
  const curves=Array.from({length:24},(_,i)=>({key:"s"+i,label:"来源 "+(i+1),color:"blue"}));
  const wide=[{at_ms:start+50000,...Object.fromEntries(curves.map(({key},i)=>[key,i===23?0:i+1]))}];
  await p.setViewportSize({width:340,height:720});await plot(wide,curves);await c.focus();await c.press("Home");
  await p.locator(".chart-tip-dock:not([hidden]) .chart-tip").waitFor();
  assert.equal(await tip.locator("dt").count(),24);assert.equal((await rows()).at(-1),"0 ms");
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  await c.press("Escape");assert.equal(await tip.count(),0);assert.deepEqual(errors,[]);
  console.log("固定样本已通过鼠标坐标、键盘定位、左右边界、主题重绘、零值、缺测、断档、全部失败和窄屏 24 项读数检查。");
}finally{await browser?.close();await new Promise(resolve=>server.close(resolve))}
