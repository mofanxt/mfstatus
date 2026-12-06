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
 const values=points.map(p=>[p.at_ms,key(p)]).filter(([t,v])=>t>=from&&t<=to&&Number.isFinite(v));
 if(!values.length){container.replaceChildren(h("small",{class:"spark-empty"},"暂无采样"));return}
 const root=svg("svg",{viewBox:"0 0 240 22",preserveAspectRatio:"none","aria-hidden":"true"});
 const max=Math.max(...values.map(x=>x[1])),min=Math.min(...values.map(x=>x[1]));
 const y=v=>max===min?12:19-(v-min)*15/(max-min),x=t=>240*(t-from)/Math.max(1,to-from);
 let prev=-Infinity;const d=values.map(([t,v])=>{const op=t-prev>Math.max(step*2.4,1000)?"M":"L";prev=t;return op+x(t).toFixed(1)+" "+y(v).toFixed(1)}).join(" ");
 root.append(svg("path",{d,fill:"none",stroke:"currentColor","stroke-width":"1.6","vector-effect":"non-scaling-stroke"}));const last=values.at(-1);root.append(svg("circle",{cx:x(last[0]),cy:y(last[1]),r:"1.6",fill:"currentColor"}));container.replaceChildren(root);
}
export function resourceCards(n){
 const s=n.latest||{},cpu=p=>p.cpu_peak??p.cpu_avg,used=Number.isFinite(s.mem)&&s.mem_total?s.mem*s.mem_total/100:null;
 const fragments=[];
 function card(cls,k,title,extra,value,sub,ring,valueHint,key,foot){
   const line=h("span",{class:"mini-trend"}),duration=h("small",{},"近 10 分钟");
   fragments.push({line,duration,key});
   return h("article",{class:"resource-instrument "+cls},h("header",{},h("span",{},icon(k),title),h("small",{},extra)),
     h("div",{class:"instrument-body"},h("div",{},h("strong",{},value),h("p",{},sub)),dial(ring,valueHint)),
     h("footer",{},h("div",{},duration,h("small",{},foot)),line));
 }
 const speed=Math.max(s.rx_bps??0,s.tx_bps??0)*8,scale=Math.max(1e6,10**Math.ceil(Math.log10(Math.max(1,speed))));
 const root=h("section",{class:"resource-instruments","aria-label":"资源概况"},
   card("instrument-cpu","cpu","处理器",n.cores?n.cores+" 核心":"—",pct(cpu(s)),(s.cpu_peak!=null?"CPU 峰值":s.cpu_avg!=null?"CPU 平均":"CPU")+" · "+(n.arch||"未知架构"),"CPU",cpu(s),cpu,"Load "+[s.load1,s.load5,s.load15].map(v=>num(v,2)).join(" ")),
   card("instrument-ram","mem","内存","总量 "+bytes(s.mem_total),pct(s.mem),"已用约 "+bytes(used)+" · Swap "+pct(s.swap),"RAM",s.mem,p=>p.mem,used!=null?"可用约 "+bytes(s.mem_total-used):"暂无容量上报"),
   card("instrument-disk","disk","硬盘","整机合计 "+bytes(n.storage?.total),pct(n.disk),"整机已用 "+bytes(n.storage?.used),"DISK",n.disk,p=>p.disk_percent,"主分区 "+pct(n.storage?.root_percent)),
   card("instrument-net","net","网络带宽","收发速率",h("span",{class:"instrument-speeds"},h("span",{},icon("down"),readingRate(s.rx_bps)),h("span",{},icon("up"),readingRate(s.tx_bps))),"刻度 "+readingRate(scale/8),"NET",Number.isFinite(s.rx_bps)||Number.isFinite(s.tx_bps)?100*speed/scale:null,p=>p.rx_bps,"下载走势"));
 return {root,update:ds=>{if(!root.isConnected)return;const short=ds.step_ms<=120000,from=short?Math.max(ds.from_ms,ds.to_ms-600000):ds.from_ms;
  for(const c of fragments){c.duration.textContent=short?"近 10 分钟":"当前时段";spark(c.line,ds.points,c.key,from,ds.to_ms,ds.step_ms)}}};
}
