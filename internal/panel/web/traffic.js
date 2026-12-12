import {h,btn,table,cell} from "./forms.js";
import {icon} from "./monitor.js";

// 流量统一按二进制单位显示，与硬盘容量一致。
export function trafficBytes(n){
 if(!Number.isFinite(n))return "—";
 const units=["B","KiB","MiB","GiB","TiB","PiB"];let v=Math.max(0,n),i=0;
 while(v>=1000&&i<units.length-1){v/=1024;i++}
 return (i===0?String(Math.round(v)):v.toFixed(v<100?2:v<1000?1:0))+" "+units[i];
}
export const trafficTotal=p=>p?(p.rx||0)+(p.tx||0):null;
const measure=n=>{const [d,u]=trafficBytes(n).split(" ");return u?h("span",{class:"measure"},d," ",h("small",{},u)):d};
const shortDay=s=>s?Number(s.slice(5,7))+"/"+Number(s.slice(8,10)):"";
export const cycleLabel=p=>p?.start?shortDay(p.start)+"–"+shortDay(p.end):"";
function split(p){
 return h("span",{class:"traffic-split"},h("span",{class:"in"},icon("down"),trafficBytes(p?.rx??NaN)),h("span",{class:"out"},icon("up"),trafficBytes(p?.tx??NaN)));
}
function breakdown(label,p){return label+" · 下载 "+trafficBytes(p?.rx??NaN)+" · 上传 "+trafficBytes(p?.tx??NaN)+" · 合计 "+trafficBytes(trafficTotal(p)??NaN)}

// 汇总可见节点：今日、昨日按自然日，本月按各节点自己的重置日。
export function trafficTotals(nodes){
 const sum={today:{rx:0,tx:0},yesterday:{rx:0,tx:0},month:{rx:0,tx:0},cycles:new Set(),count:0};
 for(const n of nodes){const t=n.traffic;if(!t)continue;sum.count++;
  for(const k of ["today","yesterday","month"]){sum[k].rx+=t[k]?.rx||0;sum[k].tx+=t[k]?.tx||0}
  sum.cycles.add(cycleLabel(t.month));
 }
 const first=nodes.find(n=>n.traffic)?.traffic;
 sum.cycle=sum.cycles.size===1&&first?first.month:null;sum.elapsed=first?.elapsed_days;sum.days=first?.cycle_days;
 return sum;
}

// 首页概览卡片。
export function trafficOverview(nodes){
 const t=trafficTotals(nodes);
 const box=(label,p,tip)=>h("div",{class:"traffic-box",title:breakdown(tip,p)},h("small",{},label),h("strong",{},measure(trafficTotal(p))),split(p));
 return h("section",{class:"summary monitor-summary traffic-summary"},h("h2",{},h("i",{class:"summary-icon"},icon("chart")),"流量统计"),
  h("div",{class:"summary-items"},box("今日",t.today,"今日"),box("本月",t.month,t.cycle?"本月 "+cycleLabel(t.cycle):"本月（按各节点重置日）")),
  h("footer",{},icon("clock"),"昨日",h("b",{},trafficBytes(trafficTotal(t.yesterday))),h("i",{},"·"),
   t.cycle?[h("b",{},cycleLabel(t.cycle)),h("i",{},"·"),"第 "+t.elapsed+"/"+t.days+" 天"]:"本月按各节点重置日"));
}

// 节点卡片中的一行：今日与本月合计，悬停查看上下行。
export function trafficRow(n){
 const t=n.traffic;if(!t)return null;
 const item=(label,p,tip)=>h("div",{class:"reading traffic-reading",title:breakdown(tip,p)},
  h("div",{class:"reading-line"},h("span",{class:"reading-label"},icon("chart"),label),h("strong",{class:"reading-value"},measure(trafficTotal(p)))),split(p));
 return h("div",{class:"card-traffic","data-field":"traffic"},item("今日流量",t.today,"今日"),item("本月流量",t.month,"本月 "+cycleLabel(t.month)));
}
export function trafficCell(p){return [h("span",{class:"traffic-cell"},trafficBytes(trafficTotal(p)??NaN)),h("small",{class:"traffic-cell-split"},"↓"+trafficBytes(p?.rx??NaN)+" ↑"+trafficBytes(p?.tx??NaN))]}

// 当日已过去的比例，按面板时区计算，用于估算本周期用量。
function dayFraction(timezone){
 const parts=Object.fromEntries(new Intl.DateTimeFormat("en-GB",{timeZone:timezone,hour:"2-digit",minute:"2-digit",hour12:false}).formatToParts(new Date()).map(p=>[p.type,p.value]));
 return Math.min(1,Math.max(1/1440,((Number(parts.hour)%24)*60+Number(parts.minute))/1440));
}

function niceMax(v){
 if(!(v>0))return 1024**3;
 const unit=1024**Math.floor(Math.log(v)/Math.log(1024)),x=v/unit;
 const step=[1,2,2.5,5,10,20,25,50,100,200,250,500,1000].find(s=>s*4>=x)||1000;
 return Math.ceil(x/step)*step*unit;
}

function barChart(days,timezone){
 const W=720,H=210,L=56,R=8,T=12,B=26,n=days.length,plotW=W-L-R,plotH=H-T-B,slot=plotW/Math.max(1,n),bw=Math.max(2,Math.min(22,slot*.66));
 const max=niceMax(Math.max(0,...days.map(d=>d.rx+d.tx)));
 const ns="http://www.w3.org/2000/svg",el=(tag,attrs={})=>{const e=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))e.setAttribute(k,v);return e};
 const svg=el("svg",{viewBox:`0 0 ${W} ${H}`,class:"traffic-bars",role:"img","aria-label":"每日流量柱状图",preserveAspectRatio:"none"});
 for(let i=0;i<=4;i++){const y=T+plotH*(1-i/4);svg.append(el("line",{x1:L,x2:W-R,y1:y,y2:y,class:"grid"}));const t=el("text",{x:L-6,y:y+3,class:"axis","text-anchor":"end"});t.textContent=i?trafficBytes(max*i/4).replace(/\.00 /," "):"0";svg.append(t)}
 const every=Math.max(1,Math.ceil(n/8));
 days.forEach((d,i)=>{
  const x=L+slot*i+(slot-bw)/2,hr=plotH*d.rx/max,ht=plotH*d.tx/max,base=T+plotH;
  const g=el("g",{class:"bar","data-index":i});
  g.append(el("rect",{x:L+slot*i,y:T,width:slot,height:plotH,class:"hit"}));
  if(d.rx+d.tx>0){g.append(el("rect",{x,y:base-hr,width:bw,height:Math.max(hr,0),class:"rx",rx:1.5}));g.append(el("rect",{x,y:base-hr-ht,width:bw,height:Math.max(ht,0),class:"tx",rx:1.5}))}
  svg.append(g);
  if(i%every===(n-1)%every){const t=el("text",{x:L+slot*i+slot/2,y:H-8,class:"axis","text-anchor":"middle"});t.textContent=shortDay(d.day);svg.append(t)}
 });
 // 悬停、触屏和方向键共用一份读数。
 const wrap=h("div",{class:"traffic-chart"}),tip=h("div",{class:"chart-tip traffic-tip",role:"tooltip",hidden:true});
 const weekday=new Intl.DateTimeFormat("zh-CN",{weekday:"short",timeZone:"UTC"});
 let index=-1;
 const show=i=>{
  if(i<0||i>=n){tip.hidden=true;index=-1;svg.querySelectorAll(".bar.on").forEach(b=>b.classList.remove("on"));return}
  index=i;const d=days[i];svg.querySelectorAll(".bar.on").forEach(b=>b.classList.remove("on"));svg.querySelector(`.bar[data-index="${i}"]`)?.classList.add("on");
  tip.replaceChildren(h("time",{},d.day+" "+weekday.format(new Date(d.day+"T00:00:00Z"))),h("dl",{},
   h("div",{class:"chart-tip-row"},h("dt",{},h("span",{class:"swatch rx-swatch"}),"下载"),h("dd",{},trafficBytes(d.rx))),
   h("div",{class:"chart-tip-row"},h("dt",{},h("span",{class:"swatch tx-swatch"}),"上传"),h("dd",{},trafficBytes(d.tx))),
   h("div",{class:"chart-tip-row"},h("dt",{},"合计"),h("dd",{},trafficBytes(d.rx+d.tx)))));
  tip.hidden=false;
  const box=wrap.getBoundingClientRect(),sx=box.width/W,cx=(L+slot*i+slot/2)*sx,tw=tip.offsetWidth;
  tip.style.left=Math.max(4,Math.min(box.width-tw-4,cx-tw/2))+"px";tip.style.top="4px";
 };
 const at=e=>{const box=svg.getBoundingClientRect();return Math.floor(((e.clientX-box.left)/box.width*W-L)/slot)};
 svg.addEventListener("pointermove",e=>show(at(e)));svg.addEventListener("pointerdown",e=>show(at(e)));
 svg.addEventListener("pointerleave",e=>{if(e.pointerType!=="touch")show(-1)});
 svg.tabIndex=0;svg.setAttribute("aria-keyshortcuts","ArrowLeft ArrowRight Home End Escape");
 svg.addEventListener("keydown",e=>{const k={ArrowLeft:index<0?n-1:index-1,ArrowRight:index<0?n-1:index+1,Home:0,End:n-1,Escape:-1}[e.key];if(k===undefined)return;e.preventDefault();show(k===-1?-1:Math.max(0,Math.min(n-1,k)))});
 svg.addEventListener("blur",()=>show(-1));
 wrap.append(svg,tip);
 return wrap;
}

// 节点详情：概览数字、每日柱状图和最近 12 个计费周期。
export function trafficPanel(load,timezone,signal){
 let days=31;
 const body=h("div",{class:"traffic-body"},h("p",{class:"chart-loading"},"读取流量统计…"));
 const pills=h("div",{class:"q-pills","aria-label":"每日流量范围"});
 const sub=h("small",{class:"metric-current"});
 const root=h("section",{class:"panel traffic-panel","data-metric":"traffic"},h("div",{class:"panel-header"},h("div",{class:"subhead"},h("h2",{},icon("chart"),"流量统计"),sub),pills),body);
 const paint=async()=>{
  pills.replaceChildren(...[[31,"31 天"],[90,"90 天"]].map(([v,l])=>btn(l,()=>{days=v;paint()},"chip",{"aria-pressed":String(v===days)})));
  try{
   const d=await load(days);if(signal?.aborted||!root.isConnected)return;
   const s=d.summary,frac=dayFraction(d.timezone||timezone),done=Math.max(frac,(s.elapsed_days-1)+frac),month=trafficTotal(s.month);
   const projected=s.elapsed_days>=1?month/done*s.cycle_days:null;
   sub.textContent="按 "+(d.timezone||timezone)+" 自然日统计 · 每月 "+d.reset_day+" 日重置";
   const tile=(label,value,hint,p)=>h("div",{class:"traffic-tile",title:p?breakdown(label,p):hint},h("small",{},label),h("strong",{},measure(value)),p?split(p):h("span",{class:"traffic-hint"},hint));
   const maxCycle=Math.max(1,...d.cycles.map(trafficTotal));
   const meter=v=>{const bar=h("i");bar.style.width=(100*v/maxCycle).toFixed(1)+"%";return h("span",{class:"cycle-bar"},bar)};
   const cycleRows=d.cycles.slice().reverse().map((c,i)=>h("tr",{class:i===0?"current-cycle":""},
     cell([cycleLabel(c),i===0?h("small",{class:"cycle-now"},"本期"):null]),cell(trafficBytes(c.rx),"numeric"),cell(trafficBytes(c.tx),"numeric"),
     cell(h("strong",{},trafficBytes(trafficTotal(c))),"numeric"),cell(meter(trafficTotal(c)))));
   const cycles=table(["计费周期","下载","上传","合计",""],cycleRows,"暂无流量记录");
   body.replaceChildren(
    h("div",{class:"traffic-tiles"},tile("今日",trafficTotal(s.today),"",s.today),tile("昨日",trafficTotal(s.yesterday),"",s.yesterday),
     tile("本周期 "+cycleLabel(s.month),month,"",s.month),tile("本周期预计",projected??NaN,"第 "+s.elapsed_days+" / "+s.cycle_days+" 天 · 按已用天数线性估算")),
    h("div",{class:"traffic-columns"},
     h("div",{class:"traffic-daily"},h("div",{class:"traffic-legend"},h("span",{},h("i",{class:"rx-swatch"}),"下载"),h("span",{},h("i",{class:"tx-swatch"}),"上传"),h("span",{class:"muted"},"最近 "+days+" 天")),barChart(d.days,d.timezone||timezone)),
     h("div",{class:"traffic-cycles"},cycles)));
  }catch(err){if(err.name!=="AbortError"&&root.isConnected)body.replaceChildren(h("p",{class:"empty error"},err.message))}
 };
 paint();
 return root;
}
