import {probeStatus,latencyText} from "./probe-state.js";
import {h,btn,notice} from "./forms.js";
import {icon,num,pct,combineProbes,networkSeries,level} from "./monitor.js";

const palette=["blue","teal","violet","amber","red","cyan","lime","pink","orange","slate"];
const ranges=[[1,"1h"],[6,"6h"],[24,"24h"],[168,"7d"],[720,"30d"]];
const state={hours:24,step:0,sorted:false,quantiles:true,connect:false},selected=new Map();
export function clearNodeNetwork(){selected.clear()}
const ms=v=>Number.isFinite(v)?num(v,1)+" ms":"—";
const pick=(label,options,value,action,cls="")=>h("select",{class:cls,"aria-label":label,onchange:e=>action(e.target.value)},options.map(([k,v])=>h("option",{value:k,selected:String(k)===String(value)},v)));
const toggle=(label,on,fn)=>btn(label,fn,"q-control"+(on?" active":""),{"aria-pressed":String(on)});
const percentile=(sorted,p)=>sorted.length?sorted[Math.max(0,Math.ceil(p*sorted.length)-1)]:null;

function aggregate(ds,step){
 if(!step||step<=ds.step_ms)return ds;
 const bins=new Map();
 for(const p of ds.points){const at=Math.max(ds.from_ms,Math.floor(p.at_ms/step)*step);if(!bins.has(at))bins.set(at,[]);bins.get(at).push(p)}
 const points=[...bins].map(([at_ms,rows])=>{const c=combineProbes(rows),values=k=>rows.map(x=>x[k]).filter(Number.isFinite),hi=values("max_ms"),lo=values("min_ms"),j=values("jitter_ms");
   return {at_ms,sent:c.sent,ok:c.ok,loss:c.loss,mean_ms:c.latency,max_ms:hi.length?Math.max(...hi):null,min_ms:lo.length?Math.min(...lo):null,jitter_ms:j.length?j.reduce((a,b)=>a+b,0)/j.length:null}});
 return {...ds,step_ms:step,points};
}
function overlay(items){
 const from=Math.min(...items.map(x=>x.ds.from_ms)),to=Math.max(...items.map(x=>x.ds.to_ms)),step=Math.max(...items.map(x=>x.ds.step_ms)),points=new Map();
 for(const {key,ds} of items){
   const bins=new Map();for(const p of ds.points){const t=Math.max(from,Math.floor(p.at_ms/step)*step);if(!bins.has(t))bins.set(t,[]);bins.get(t).push(p)}
   for(const [at_ms,samples] of bins){const p=points.get(at_ms)||{at_ms},v=combineProbes(samples);p[key]=v.latency;p[key+"_loss"]=v.loss;if(v.sent&&v.ok===0)(p.failed_keys??=[]).push(key);points.set(at_ms,p)}
 }
 return {from_ms:from,to_ms:to,step_ms:step,points:[...points.values()].sort((a,b)=>a.at_ms-b.at_ms)};
}

export function nodeNetwork(main,n,data,targets,signal,api){
 if(!targets.length){main.append(h("div",{class:"blank-state"},icon("chart"),"此节点尚未分配 TCPing 目标"));return}
 const scope=selected.get(n.id)||{id:"",compare:false,ids:new Set(),window:null,zoom:false};
 if(!targets.some(t=>t.id===scope.id))scope.id="";
 scope.ids=new Set([...scope.ids].filter(id=>targets.some(t=>t.id===id)));selected.set(n.id,scope);
 const repaint=api.render,period=v=>{state.hours=Number(v);scope.window=null;repaint()},choose=id=>{scope.window=null;scope.compare=false;scope.id=id;repaint()},toggleTarget=t=>{if(!scope.compare){choose(t.id===scope.id?"":t.id);return}if(scope.ids.has(t.id))scope.ids.delete(t.id);else scope.ids.add(t.id);repaint()};
 const choices=targets.filter(t=>scope.compare?(scope.ids.size?scope.ids.has(t.id):true):scope.id?scope.id===t.id:true);
 const box=api.box(["监测趋势","chart",[],ms],"probe"),loss=api.box(["丢包率","loss",[],pct,100],"loss");
 const summary=h("div",{class:"trend-summary",role:"status"},"正在读取样本…"),list=h("tbody"),rows=new Map();
 const head=h("div",{class:"trend-heading"},h("h2",{},icon("chart"),"趋势"),pick("探测目标",[["","全部目标"],...targets.map(t=>[t.id,t.name])],scope.compare?"":scope.id,choose),
  h("div",{class:"trend-controls"},h("label",{},"数据粒度 ",pick("数据粒度",[[0,"默认"],[60000,"1 分钟"],[300000,"5 分钟"],[900000,"15 分钟"],[3600000,"1 小时"]],state.step,v=>{state.step=Number(v);repaint()})),
    toggle("连接缺失点",state.connect,()=>{state.connect=!state.connect;repaint()}),h("div",{class:"q-pills"},ranges.map(([v,tag])=>toggle(tag,v===state.hours,()=>period(v)))),
    pick("时间范围",ranges.map(([v,t])=>[v,t]),state.hours,period,"trend-range-select")));
 const side=h("aside",{class:"trend-targets"},h("header",{},h("h2",{},icon("list"),"监控目标",h("small",{},targets.length+" 个")),
   toggle("按问题排序",state.sorted,()=>{state.sorted=!state.sorted;repaint()}),toggle("对比模式",scope.compare,()=>{scope.compare=!scope.compare;scope.ids.clear();if(scope.id)scope.ids.add(scope.id);scope.id="";repaint()})),
   h("table",{class:"trend-list"},list),h("footer",{},scope.compare?"勾选线路对比，未勾选时显示全部":"点击查看单条线路，再点一次返回全部"));
 let rendered=null;const save=btn(icon("down"),()=>{if(!rendered)return;
   const canvas=document.createElement("canvas"),src=[box,loss].map(b=>b.chart.querySelector("canvas")),styles=getComputedStyle(document.body),width=Math.max(...src.map(x=>x.width)),bar=46;
   canvas.width=width;canvas.height=src.reduce((v,c)=>v+c.height+bar,bar);const ctx=canvas.getContext("2d");ctx.fillStyle=styles.backgroundColor;ctx.fillRect(0,0,canvas.width,canvas.height);
   ctx.fillStyle=styles.color;ctx.font="16px system-ui";const fmt=new Intl.DateTimeFormat("zh-CN",{timeZone:data.timezone,dateStyle:"short",timeStyle:"short"});
   ctx.fillText(n.name+" · 网络质量   "+fmt.format(rendered.from_ms)+" – "+fmt.format(rendered.to_ms),12,27);let y=bar;
   for(const [i,c] of src.entries()){const b=i?loss:box;ctx.font="14px system-ui";ctx.fillText(b.def[0]+"   "+b.def[2].map(x=>x[1]).join(" / "),12,y+25,width-24);y+=bar;ctx.drawImage(c,0,y);y+=c.height}
   canvas.toBlob(blob=>{if(!blob){notice("图表图片生成失败",true);return}const u=URL.createObjectURL(blob),a=h("a",{href:u,download:"mfstatus-network.png"});document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(u),2000)},"image/png");
 },"q-control",{"aria-label":"保存为图片",title:"保存为图片",disabled:true});
 const chartActions=h("div",{class:"trend-chart-tools"},toggle("P95/P99 线",state.quantiles,()=>{state.quantiles=!state.quantiles;repaint()}),btn(icon("search"),()=>{scope.zoom=!scope.zoom;repaint()},"q-control"+(scope.zoom?" active":""),{"aria-label":"区域缩放",title:"拖动图表选择时段","aria-pressed":String(scope.zoom)}),btn(icon("refresh"),()=>{scope.window=null;scope.zoom=false;repaint()},"q-control",{"aria-label":"缩放还原",title:"缩放还原",disabled:!scope.window&&!scope.zoom}),save);
 const body=h("div",{class:"node-trend-body"},head,chartActions,box.panel,loss.panel,summary);
 const root=h("section",{class:"panel node-trends"},side,body);main.append(root);
 function updateRows(){
  if(!root.isConnected)return;
  const status=t=>{const p=data.probes.find(v=>v.node_id===n.id&&v.target_id===t.id);return probeStatus(n,t,p,data.now_ms)};
  const severity=t=>({不可用:5,部分失败:4,高延迟:3,数据过期:2,节点离线:2}[status(t).label]||0);
  const order=[...targets];if(state.sorted)order.sort((a,b)=>severity(b)-severity(a)||(rows.get(b.id)?.summary?.loss??-1)-(rows.get(a.id)?.summary?.loss??-1)||(rows.get(b.id)?.summary?.latency??-1)-(rows.get(a.id)?.summary?.latency??-1));
  list.replaceChildren(...order.map(t=>{const item=rows.get(t.id),c=item?.summary,j=item?.jitter,mark=scope.compare?scope.ids.has(t.id):scope.id===t.id;
    const dots=item?item.strip:Array(24).fill(null),stamp=item?.stamp,live=status(t);
    return h("tr",{"data-chosen":String(mark)},h("td",{},h("div",{class:"target-name"},scope.compare?h("input",{type:"checkbox","aria-label":"对比 "+t.name,checked:mark,onchange:()=>toggleTarget(t)}):null,btn(t.name,()=>toggleTarget(t),"table-select",{"aria-pressed":String(mark)}),h("small",{},"TCPing"),h("span",{class:"probe-status "+live.style,title:"最近一轮的当前状态"},live.label),h("strong",{title:"所选时段平均延迟"},c?latencyText(c,ms,"—"):"—")),
      h("div",{class:"target-readings"},h("span",{},c?.sent?"时段丢包 "+pct(c.loss)+" · 抖动 "+ms(j):item?"当前范围无数据":"读取中…"),h("div",{class:"quality-strip"},dots.map((v,i)=>h("span",{class:"segment "+(v?.loss>=10?"bad":level(v?.latency,"latency")),title:(stamp?stamp(i)+" · ":"")+(v?.sent?ms(v.latency)+" · 丢包 "+pct(v.loss):"无采样")}))))));
  }));
 }
 updateRows();
 async function run(){
  try{
   let next=0;const result=new Map();
   await Promise.all(Array.from({length:Math.min(4,targets.length)},async()=>{while(next<targets.length&&!signal.aborted){const t=targets[next++],actual=Math.min(state.hours,data.probe_days*24);
     let ds=await api.history(t.id,n.id,actual,signal);if(signal.aborted)return;
     if(actual<state.hours)ds={...ds,from_ms:ds.to_ms-state.hours*3600000};
     ds=aggregate(ds,state.step);result.set(t.id,ds);
     const jit=ds.points.map(p=>p.jitter_ms).filter(Number.isFinite),bin=(ds.to_ms-ds.from_ms)/24,small=Array.from({length:24},()=>[]);
     for(const p of ds.points){const i=Math.max(0,Math.min(23,Math.floor((p.at_ms-ds.from_ms)/bin)));small[i].push(p)}
     const format=new Intl.DateTimeFormat("zh-CN",{timeZone:data.timezone,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
     rows.set(t.id,{summary:combineProbes(ds.points),jitter:jit.length?jit.reduce((a,b)=>a+b,0)/jit.length:null,strip:small.map(combineProbes),stamp:i=>format.format(ds.from_ms+i*bin)});
   }}));
   if(signal.aborted||!root.isConnected)return;updateRows();
   const items=choices.map(t=>({t,ds:result.get(t.id),key:"r"+targets.indexOf(t),color:palette[targets.indexOf(t)%palette.length]}));
   if(scope.window){const [lo,hi]=scope.window;for(const x of items)x.ds={...x.ds,from_ms:lo,to_ms:hi,points:x.ds.points.filter(p=>p.at_ms>=lo&&p.at_ms<=hi)}}
   const vals=items.flatMap(x=>x.ds.points.map(p=>p.mean_ms)).filter(Number.isFinite).sort((a,b)=>a-b),q=[50,95,99].map(v=>percentile(vals,v/100));
   const source=n.id+"/"+choices.map(t=>t.id).join(",")+"/"+state.step;
   let shown;if(items.length===1){shown=items[0].ds;box.def=networkSeries.probe;loss.def=networkSeries.loss}
   else{shown=overlay(items);box.def=["各线路平均延迟","chart",items.map(x=>[x.key,x.t.name,x.color]),ms];loss.def=["各线路 TCP 连接失败率","loss",items.map(x=>[x.key+"_loss",x.t.name,x.color]),pct,100]}
   box.panel.querySelector("h2").replaceChildren(icon("clock"),box.def[0]);loss.panel.querySelector("h2").replaceChildren(icon("loss"),loss.def[0]);
   rendered=shown;save.disabled=false;const onZoom=scope.zoom?(lo,hi)=>{scope.window=[lo,hi];scope.zoom=false;repaint()}:undefined;
   api.draw(box,shown,source,{onZoom,connectGaps:state.connect,guides:state.quantiles?[{value:q[1],name:"P95",color:"amber"},{value:q[2],name:"P99",color:"red"}]:[]});api.draw(loss,shown,source,{onZoom,connectGaps:state.connect});
   summary.replaceChildren(...q.map((v,i)=>h("span",{},["P50 ","P95 ","P99 "][i],h("b",{},ms(v)))),h("span",{},"延迟样本 ",h("b",{},vals.length)),h("small",{},"按历史点的平均延迟计算 · 实际分辨率 "+Math.round(shown.step_ms/1000)+" 秒"),...(scope.window?[h("small",{},"已缩放")]:[]),...(state.hours>data.probe_days*24?[h("small",{},"仅保留最近 "+data.probe_days+" 天")]:[]));
  }catch(e){if(!signal.aborted){api.fail([box,loss],e);summary.textContent="无法读取线路历史，切换时间范围可重试。"}}
 }
 run();
}
