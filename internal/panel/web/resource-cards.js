import {primary,pair,readings} from "./resource-stats.js";
import {h} from "./forms.js";
import {icon,num,pct,bytes,readingRate} from "./monitor.js";
const ns="http://www.w3.org/2000/svg";
function svg(tag,attrs={}){const el=document.createElementNS(ns,tag);for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));return el}
function dial(label,percent){
 const root=svg("svg",{viewBox:"0 0 64 64",class:"stat-dial","aria-hidden":"true"});
 root.append(svg("circle",{cx:32,cy:32,r:27,class:"dial-track"}));
 if(Number.isFinite(percent))root.append(svg("circle",{cx:32,cy:32,r:27,pathLength:100,"stroke-dasharray":Math.max(0,Math.min(100,percent))+" 100",transform:"rotate(-90 32 32)",class:"dial-value"}));
 const text=svg("text",{x:32,y:35,"text-anchor":"middle"});text.textContent=label;root.append(text);return root;
}
function spark(container,points,key,from,to,step){
 const visible=points.filter(p=>p.at_ms>=from&&p.at_ms<=to).map(p=>[p.at_ms,new Map(readings(p,key).map(([mode,,v])=>[mode,v]))]);
 const values=visible.flatMap(([,m])=>[...m.values()].filter(Number.isFinite));
 if(!values.length){container.replaceChildren(h("small",{class:"spark-empty"},"暂无采样"));return}
 const root=svg("svg",{viewBox:"0 0 240 22",preserveAspectRatio:"none","aria-hidden":"true"}),max=Math.max(...values),min=Math.min(...values);
 const y=v=>max===min?12:19-(v-min)*15/(max-min),x=t=>240*(t-from)/Math.max(1,to-from);
 for(const [mode,dash] of [["peak",""],["average","4 2"],["legacy","1 2"]]){
  let prev=-Infinity,d="";
  for(const [t,m] of visible){const v=m.get(mode);if(!Number.isFinite(v)){prev=-Infinity;continue}d+=(t-prev>Math.max(step*2.4,1000)?"M":"L")+x(t).toFixed(1)+" "+y(v).toFixed(1)+" ";prev=t}
  if(d)root.append(svg("path",{d,fill:"none",stroke:"currentColor","stroke-width":"1.4","stroke-dasharray":dash,"vector-effect":"non-scaling-stroke","data-stat":mode}));
 }
 container.title="实线为峰值，虚线为平均，点线为旧采样";container.replaceChildren(root);
}
export function resourceCards(n){
 const s=n.latest||{},get=(s,k)=>primary(s,k,n.aggregations),show=(k,f)=>pair(s,k,f,n.aggregations),used=Number.isFinite(s.mem)&&s.mem_total?s.mem*s.mem_total/100:null;
 const fragments=[];
 function card(cls,k,title,extra,value,sub,ring,valueHint,key,foot){
   const line=h("span",{class:"mini-trend"}),duration=h("small",{},"近 10 分钟");
   fragments.push({line,duration,key});
   return h("article",{class:"resource-instrument "+cls},h("header",{},h("span",{},icon(k),title),h("small",{},extra)),
     h("div",{class:"instrument-body"},h("div",{},h("div",{class:"instrument-value"},value),h("p",{},sub)),dial(ring,valueHint)),
     h("footer",{},h("div",{},duration,h("small",{},foot)),line));
 }
 const speed=Math.max(get(s,"rx_bps")??0,get(s,"tx_bps")??0)*8,scale=Math.max(1e6,10**Math.ceil(Math.log10(Math.max(1,speed))));
 const root=h("section",{class:"resource-instruments","aria-label":"资源概况"},
   card("instrument-cpu","cpu","处理器",n.cores?n.cores+" 核心":"—",show("cpu",pct),n.arch||"未知架构","CPU",get(s,"cpu"),"cpu","有效采样 "+num((s.cpu_covered_ms||0)/1000,1)+" 秒"),
   card("instrument-ram","mem","内存","总量 "+bytes(s.mem_total),show("mem",pct),"最近采样已用约 "+bytes(used),"RAM",get(s,"mem"),"mem",used!=null?"可用约 "+bytes(s.mem_total-used):"暂无容量上报"),
   card("instrument-disk","disk","硬盘","整机合计 "+bytes(n.storage?.total),show("disk_percent",pct),"整机已用 "+bytes(n.storage?.used),"DISK",get(s,"disk_percent"),"disk_percent","可用 "+bytes(n.storage?.available)),
   card("instrument-net","net","网络带宽","收发速率",h("span",{class:"instrument-speeds"},h("span",{class:"instrument-flow",title:"下载"},icon("down"),show("rx_bps",readingRate)),h("span",{class:"instrument-flow",title:"上传"},icon("up"),show("tx_bps",readingRate))),"刻度 "+readingRate(scale/8),"NET",Number.isFinite(get(s,"rx_bps"))||Number.isFinite(get(s,"tx_bps"))?100*speed/scale:null,"rx_bps","下载走势"));
 return {root,update:ds=>{if(!root.isConnected)return;const short=ds.step_ms<=120000,from=short?Math.max(ds.from_ms,ds.to_ms-600000):ds.from_ms;
  for(const c of fragments){c.duration.textContent=short?"近 10 分钟":"当前时段";spark(c.line,ds.points,c.key,from,ds.to_ms,ds.step_ms)}}};
}
