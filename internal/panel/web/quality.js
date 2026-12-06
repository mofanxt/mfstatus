import {probeStatus} from "./probe-state.js";
import {h,btn,showDialog,table,cell} from "./forms.js";
import {icon,num,pct} from "./monitor.js";
import {flag} from "./country.js";

const ranges=[[1,"1 小时"],[6,"6 小时"],[24,"24 小时"],[168,"7 天"],[720,"30 天"]];
const settings={hours:24,view:"table",columns:"operator",sort:"default",query:"",search:false,evening:false,group:"",nodeGroup:"",offline:true,issues:false,index:null};
const cache=new Map(),checked=new Set(),expanded=new Set();
export function clearQuality(){cache.clear();checked.clear();expanded.clear();Object.assign(settings,{index:null,query:"",search:false,group:"",nodeGroup:"",issues:false})}
const choose=(name,options,value,onchange)=>h("select",{"aria-label":name,onchange:e=>onchange(e.target.value)},options.map(([k,label])=>h("option",{value:k,selected:k===value},label)));
const chip=(label,on,click,name)=>btn(label,click,"q-control"+(on?" active":""),{"aria-pressed":String(on),"aria-label":name||label});
const link=(text,href,cls="",props={})=>h("a",{class:cls,href,...props},text);
const ms=n=>n==null?"—":num(n,1)+" ms";
const joinNet=(t,n)=>"#network/"+encodeURIComponent(t)+(n?"/"+encodeURIComponent(n):"");
function grade(lat,loss){
 if(loss>=10||lat>=400)return "bad";
 if(lat==null)return "unknown";
 return lat<60?"great":lat<120?"good":lat<200?"fair":"slow";
}
function combine(lines,index=null){
 const buckets=Array.from({length:24},()=>[0,0,0,0,0,0]);
 for(const line of lines)for(const b of line.bins){const dest=buckets[b[0]];if(dest)for(let i=0;i<6;i++)dest[i]+=b[i+1]}
 const sum=[0,0,0,0,0,0];for(const a of index===null?buckets:[buckets[index]])for(let i=0;i<6;i++)sum[i]+=a[i];
 const [sent,ok,total,weight,delta,changes]=sum;
 return {buckets,sent,loss:sent?(sent-ok)*100/sent:null,mean:weight?total/weight:null,jitter:changes?delta/changes:null};
}
function marks(values,ds,tz,select,chosen){
 const time=new Intl.DateTimeFormat("zh-CN",{timeZone:tz,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
 const hourFmt=new Intl.DateTimeFormat("en-GB",{timeZone:tz,hour:"2-digit",hourCycle:"h23"});
 return h("div",{class:"q-marks","aria-label":"质量走势"},values.map(([sent,ok,total,weight],i)=>{
   const t=ds.from_ms+i*ds.step_ms,lat=weight?total/weight:null,loss=sent?100*(sent-ok)/sent:null,hr=Number(hourFmt.format(t));
   const title=time.format(t)+" · "+(sent?(ok?ms(lat):"不可用")+" · 丢包 "+pct(loss):"无采样");
   return btn("",()=>select(i),"q-mark q-"+grade(lat,loss)+(settings.evening&&((ds.step_ms>=86400000&&sent)||hr>=20)?" evening":"")+(chosen===i?" selected":""),{title,"aria-label":title,tabindex:"-1"});
 }));
}
function reading(v,fallback){
 if(!v.sent)return h("span",{class:"q-missing"},fallback||"—");
 return h("span",{class:"q-reading q-"+grade(v.mean,v.loss)},h("b",{},v.loss===100?"不可用":ms(v.mean)),h("small",{},pct(v.loss)));
}

export function qualityOverview(main,data,signal){
 const root=h("div",{class:"quality-overview","data-view":"network-summary"});
 main.replaceChildren(root);
 let ds=null,loading=false,failure="",timer=null,request=0;
 const tz=data.timezone,clock=new Intl.DateTimeFormat("zh-CN",{timeZone:tz,hour:"2-digit",minute:"2-digit",hour12:false});
 const stop=()=>{if(timer!==null)clearInterval(timer);timer=null};signal.addEventListener("abort",stop,{once:true});
 const pick=i=>{stop();settings.index=i;draw()};
 const nowText=()=>clock.format(ds?(settings.index===null?ds.to_ms:ds.from_ms+(settings.index+1)*ds.step_ms):data.now_ms);
 const chooseRange=hours=>{if(settings.hours===hours)return;stop();settings.hours=hours;settings.index=null;load()};
 function play(){
   if(timer!==null){stop();draw();return}
   if(!ds?.lines?.some(l=>l.bins.length))return;
   settings.index=settings.index===null||settings.index===23?0:settings.index+1;draw();
   timer=setInterval(()=>{if(signal.aborted||settings.index===23){stop();draw();return}settings.index++;draw()},1100);draw();
 }
 async function load(){
   const generation=++request,scope=JSON.stringify([data.logged_in,data.nodes.map(n=>n.id),data.targets.map(t=>[t.id,t.revision,t.node_ids])]);
   const key=settings.hours+"/"+scope,old=cache.get(key);failure="";ds=old?.data||null;loading=!ds;draw();
   if(old&&old.data.to_ms>=Math.floor(data.now_ms/60000)*60000)return;
   try{const r=await fetch("/api/status/network/summary?hours="+settings.hours,{credentials:"same-origin",signal});if(!r.ok)throw Error("读取质量数据失败（"+r.status+"）");
     const result=await r.json();if(signal.aborted||generation!==request)return;ds=result;if(cache.size>=8)cache.delete(cache.keys().next().value);cache.set(key,{data:ds,saved:Date.now()});
   }catch(e){if(signal.aborted||generation!==request)return;failure=e.message}
   loading=false;draw();
 }
 function draw(){
   if(signal.aborted||!root.isConnected)return;
   const s=settings,period=ranges.find(([x])=>x===s.hours)[1],targets=data.targets.filter(t=>!s.group||(t.region||"未分组")===s.group);
   const lines=ds?.lines||[],lookup=new Map(lines.map(l=>[l.node_id+"/"+l.target_id,l]));
   for(const id of checked)if(!data.nodes.some(n=>n.id===id))checked.delete(id);
   const monitored=data.nodes.filter(n=>(!s.nodeGroup||(n.group||"未分组")===s.nodeGroup)&&(!s.group||targets.some(t=>t.node_ids.includes(n.id)))&&(s.offline||n.online));
   const q=s.query.trim().toLowerCase(),rows=monitored.map(n=>{
     const own=targets.filter(t=>t.node_ids.includes(n.id)),allBins=ts=>ts.map(t=>lookup.get(n.id+"/"+t.id)).filter(Boolean),get=ts=>allBins(ts).map(line=>s.evening?{bins:line.evening_bins||[]}:line);
     const combined=combine(get(own),s.index);
     const live=own.map(t=>({t,s:probeStatus(n,t,data.probes.find(p=>p.node_id===n.id&&p.target_id===t.id),data.now_ms)}));
     const issues=live.filter(v=>v.s.label!=="正常");
     let lost=null;const end=s.index??23;
     for(const t of own)for(const b of (get([t])[0]?.bins||[])){if(b[0]>end||!b[1]||(b[1]-b[2])*100/b[1]<3)continue;
       if(!lost||b[0]>lost.i)lost={i:b[0],targets:[t]};else if(b[0]===lost.i)lost.targets.push(t)}
     return {n,own,get,combined,lost,issues,stripes:s.evening?combine(allBins(own)).buckets:combined.buckets};
   }).filter(x=>[x.n.name,x.n.group,...x.own.map(t=>t.name)].join(" ").toLowerCase().includes(q));
   if(s.sort==="name")rows.sort((a,b)=>a.n.name.localeCompare(b.n.name,"zh-CN"));
   if(s.sort==="quality")rows.sort((a,b)=>(a.combined.loss??Infinity)-(b.combined.loss??Infinity)||(a.combined.mean??Infinity)-(b.combined.mean??Infinity));
   const operators=["电信","联通","移动",...new Set(targets.map(t=>t.operator||"其他").filter(o=>!["电信","联通","移动"].includes(o)))];
   const grouped=s.columns==="target"?targets.map(t=>({name:t.name,targets:[t]})):operators.map(name=>({name,targets:targets.filter(t=>(t.operator||"其他")===name)})).filter(c=>c.targets.length);
   const cols=grouped.flatMap(c=>s.columns==="operator"&&expanded.has(c.name)&&c.targets.length>1?[{...c,head:true},...c.targets.map(t=>({name:t.name,targets:[t],sub:true}))]:[c]);
   const problemCount=lines.filter(l=>(s.evening?l.evening_bins:l.bins)?.some(b=>(s.index===null||s.index===b[0])&&b[1]&&(b[1]-b[2])*100/b[1]>=3)).length;
   if(s.issues)for(let i=rows.length-1;i>=0;i--)if(!rows[i].lost)rows.splice(i,1);
   const change=(k,v)=>{s[k]=v;draw()};
   const opt=(label,k,v)=>chip(label,s[k]===v,()=>change(k,v));
   const asof=h("small",{class:"q-period"},(s.index===null?"过去 "+period:"回看")+" · 截至 "+nowText());
   const slider=h("input",{type:"range",min:0,max:23,value:s.index??23,"aria-label":"回看时段",disabled:!ds?.lines?.some(l=>l.bins.length),oninput:e=>{stop();s.index=Number(e.target.value);asof.textContent="回看 · 截至 "+nowText()},onchange:e=>pick(Number(e.target.value))});
   const bars=combine(lines).buckets.map(([sent,ok,total,w],i)=>{const latency=w?total/w:null,loss=sent?(sent-ok)*100/sent:null;return h("i",{class:"q-"+grade(latency,loss)+(i===s.index?" selected":""),"data-height":!sent?0:loss>=10?4:loss>=3?3:latency>=200?2:1})});
   const head=h("section",{class:"q-head panel"},h("h1",{},h("i",{class:"live-dot"}),"网络质量"),
     btn(icon(timer===null?"play":"pause"),play,"q-play",{"aria-label":timer===null?"播放回看":"暂停回看",disabled:!ds?.lines?.some(l=>l.bins.length)}),h("div",{class:"q-timeline",title:"拖动或用方向键选择回看时段"},h("span",{"aria-hidden":"true"},bars),slider),asof,s.index!==null?btn("回到整段",()=>pick(null),"q-control"):null,
     h("span",{class:"q-count"},data.nodes.filter(n=>n.online).length+"/"+data.nodes.length+" 在线","  ·  "+data.targets.reduce((total,t)=>total+t.node_ids.length,0)+" 条线路"),problemCount||s.issues?chip(problemCount+" 条丢包",s.issues,()=>change("issues",!s.issues),"筛选有丢包的节点"):null,
     h("div",{class:"q-head-tools"},chip(icon("search"),s.search,()=>{change("search",!s.search);if(s.search)root.querySelector('input[type=search]')?.focus();else{s.query="";draw()}},"搜索节点或线路"),h("div",{class:"q-pills"},ranges.map(([v,label])=>chip(label,s.hours===v,()=>chooseRange(v)))),
       chip([icon("clock"),"晚高峰"],s.evening,()=>change("evening",!s.evening),"晚高峰")));
   const toolbar=h("div",{class:"q-toolbar"},h("div",{class:"q-pills"},opt("表格","view","table"),opt("卡片","view","cards")),
     h("div",{class:"q-pills"},opt("运营商","columns","operator"),opt("线路 "+targets.length,"columns","target")),
     choose("节点分组",[["","全部节点组"],...[...new Set(data.nodes.map(n=>n.group||"未分组"))].map(g=>[g,g])],s.nodeGroup,x=>change("nodeGroup",x)),
     choose("质量排序",[["default","默认排序"],["quality","综合质量"],["name","名称"]],s.sort,x=>change("sort",x)),
     targets.length||s.group?choose("线路分组",[["","全部线路组"],...[...new Set(data.targets.map(t=>t.region||"未分组"))].map(g=>[g,g])],s.group,x=>change("group",x)):null,
     data.nodes.some(n=>!n.online)?chip("显示离线",s.offline,()=>change("offline",!s.offline)):null,
     h("div",{class:"q-key"},[["great","<60"],["good","<120"],["fair","<200"],["slow","<400ms"],["bad","≥400ms 或丢包 ≥10%"]].map(([k,label])=>h("span",{},h("i",{class:"q-"+k}),label))));
   const search=s.search?h("label",{class:"q-search"},icon("search"),h("input",{type:"search","aria-label":"搜索节点或线路",placeholder:"搜索节点或线路",value:s.query,oninput:e=>{s.query=e.target.value;draw();const f=root.querySelector('input[type=search]');f?.focus()}})):null;
   function column(c,r){const ts=c.targets.filter(t=>r.own.includes(t));if(!ts.length)return h("span",{class:"q-missing"},"—");
     const display=reading(combine(r.get(ts),s.index));if(ts.length===1)return link(display,joinNet(ts[0].id,r.n.id),"q-cell-link",{title:ts[0].name});
     return btn(display,()=>showDialog(r.n.name+" · "+c.name+"线路",table(["探测目标","平均延迟","丢包率","抖动"],ts.map(t=>{const result=combine(r.get([t]),s.index);return h("tr",{},cell(link(t.name,joinNet(t.id,r.n.id),"q-col-link",{onclick:()=>document.querySelector("#modal").close()})),cell(ms(result.mean)),cell(pct(result.loss)),cell(ms(result.jitter)))}))),"q-cell-link q-operator-detail",{"aria-label":r.n.name+" · "+c.name+"线路明细",title:"查看 "+ts.length+" 条线路的分别读数"});}
   function currentIssue(r){
     if(s.index!==null||!r.issues.length)return null;
     const items=r.issues.slice().sort((a,b)=>({offline:2,warning:1}[b.s.style]||0)-({offline:2,warning:1}[a.s.style]||0)),v=items[0];
     return link(v.s.label+(items.length>1?" · "+items.length+" 条":""),joinNet(v.t.id,r.n.id),"probe-status "+v.s.style,{title:"当前 · "+items.map(x=>x.t.name+" "+x.s.label).join("，")});
   }
   function nodeName(r){return h("span",{class:"q-node-choice"},h("input",{type:"checkbox","aria-label":"选择 "+r.n.name,checked:checked.has(r.n.id),onchange:e=>{if(e.target.checked)checked.add(r.n.id);else checked.delete(r.n.id);draw()}}),link([flag(r.n.country),h("span",{},h("b",{},r.n.name),h("small",{},r.n.group||"未分组")),h("i",{class:"live-dot"+(r.n.online?"":" offline")})],"#node/"+r.n.id+"/network","q-name"))}
   const content=loading&&!ds?h("p",{class:"q-empty",role:"status"},"正在读取网络质量…"):failure&&!ds?h("div",{class:"q-empty"},failure,btn("重试",load)):
     s.view==="cards"&&rows.length?h("div",{class:"q-card-grid"},rows.map(r=>h("article",{class:"q-card","data-node":r.n.id},nodeName(r),currentIssue(r),marks(r.stripes,ds,tz,pick,s.index),
       h("div",{class:"q-card-metrics"},h("span",{},"综合 ",reading(r.combined)),h("span",{},"抖动 ",ms(r.combined.jitter))),h("div",{class:"q-columns"},cols.map(c=>h("span",{},c.name," ",column(c,r))))))):
     h("div",{class:"q-table-wrap"},h("table",{class:"q-table"},h("thead",{},h("tr",{},[["节点 "+rows.length,""],["质量走势",s.evening?"高亮为晚高峰时段":"过去 "+period],["综合","成功连接加权均值"]].map(([label,note])=>h("th",{scope:"col"},label,h("small",{},note))),
       cols.map(c=>h("th",{scope:"col"},s.columns==="target"||c.sub?link(c.name,joinNet(c.targets[0].id),"q-col-link",{title:"跨节点对比 "+c.name}):[c.name,c.targets.length>1?btn(expanded.has(c.name)?"收起":"展开",()=>{if(expanded.has(c.name))expanded.delete(c.name);else expanded.add(c.name);draw()},"q-expand",{"aria-label":(expanded.has(c.name)?"收起":"展开")+c.name+"线路"}):null,h("small",{},c.targets.length+" 条线路")])),h("th",{scope:"col"},"最近丢包",h("small",{},"丢包 ≥3%")),h("th",{scope:"col"},"抖动",h("small",{},"相邻两次差值")))),
       h("tbody",{},rows.length?rows.map(r=>h("tr",{"data-node":r.n.id},h("td",{},nodeName(r),currentIssue(r)),h("td",{},marks(r.stripes,ds,tz,pick,s.index)),h("td",{class:"q-cell q-"+grade(r.combined.mean,r.combined.loss)},reading(r.combined)),cols.map(c=>{const v=combine(r.get(c.targets),s.index);return h("td",{class:"q-cell q-"+grade(v.mean,v.loss)},column(c,r))}),h("td",{},r.lost?h("span",{class:"q-loss-at"},clock.format(ds.from_ms+r.lost.i*ds.step_ms)+" 起",h("small",{},r.lost.targets.map(t=>link(t.name,joinNet(t.id,r.n.id),"q-loss-link")))):r.combined.sent?"无":"—"),h("td",{},ms(r.combined.jitter)))):
       h("tr",{},h("td",{class:"q-empty",colspan:5+cols.length},s.issues?"此时段没有丢包达到 3% 的节点":s.query?"没有匹配的节点或线路":"暂无监控数据")))));
   const common=targets.filter(t=>!checked.size||[...checked].every(id=>t.node_ids.includes(id)));
   const compareLinks=checked.size?common.map(t=>link(t.name,joinNet(t.id)+"/compare/"+[...checked].join(","),"button small")):[link([icon("chart"),"跨节点对比"],joinNet(targets[0]?.id||""),"button small")];
   const tools=targets.length?h("div",{class:"q-foot-tools"},checked.size?h("small",{},"已选 "+checked.size+" 台 · 共同线路"):null,...compareLinks,checked.size&&!common.length?h("small",{},"选中节点没有共同线路"):null,checked.size?btn("清空选择",()=>{checked.clear();draw()},"q-control"):null,
       s.hours>(ds?.retention_days||data.probe_days)*24?h("small",{},"当前保留 "+data.probe_days+" 天历史，更早时段无采样"):null):null;
   root.replaceChildren(head,h("section",{class:"panel q-body"},toolbar,search,failure&&ds?h("div",{class:"offline-note",role:"status"},"质量数据更新失败，显示上次读取的时段。",btn("重试",load,"small")):null,content,tools));
 }
 load();
}
