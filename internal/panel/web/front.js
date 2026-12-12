import {processPanel} from "./processes.js";
import {nodeStatus,probeStatus,targetStatus,latencyText} from "./probe-state.js";
import {pair,primary,readingRows,peakRows,homePeakTotal,resourceChart} from "./resource-stats.js";
import {h,btn,table,cell,showDialog,notice} from "./forms.js";
import {clearCharts,plot} from "./charts.js";
import {resourceCards} from "./resource-cards.js";
import {nodeNetwork,clearNodeNetwork} from "./node-network.js";
import {qualityOverview,clearQuality} from "./quality.js";
import {trafficOverview,trafficRow,trafficCell,trafficPanel,trafficTotal} from "./traffic.js";
import {region,flag} from "./country.js";
import {icon,num,pct,rate,readingPercent,readingRate,percentUnit,bytes,diskRate,duration,unit,combineProbes,trends,level,strip,resourceSeries,networkSeries} from "./monitor.js";

const main=document.querySelector("#main"),modal=document.querySelector("#modal"),banner=document.querySelector("#connection");
const ui={country:"",group:"",online:"",sort:"default",direction:"desc",view:"cards",board:"summary",live:false,collapsed:false};
try{const prefs=JSON.parse(localStorage.getItem("mfstatus.view")||"{}");for(const [k,choices] of Object.entries({view:["cards","list"],board:["summary","carriers"],sort:["default","name","up","lat","loss","cpu","mem","disk","rx","tx","today","month"],direction:["asc","desc"],live:[true,false],collapsed:[true,false]}))if(choices.includes(prefs[k]))ui[k]=prefs[k]}catch{}
function remember(){try{localStorage.setItem("mfstatus.view",JSON.stringify({view:ui.view,board:ui.board,sort:ui.sort,direction:ui.direction,live:ui.live,collapsed:ui.collapsed}))}catch{}}
let comparedSources=null;
let data=null,land=[],stable=[],pageAbort=null,range=0,netRange=1,networkMode="nodes",activeNode="",activeTarget="",networkQuery="",netRegion="",refreshing=false,version=0,builtSignature="";
const hardwareOpen=new Set();
const cardTargets=new Map(),historyCache=new Map(),sorts=[["default","默认排序"],["name","名称"],["up","在线时间"],["lat","延迟"],["loss","丢包率"],["cpu","CPU 使用率"],["mem","内存使用率"],["disk","硬盘使用率"],["rx","下载速度"],["tx","上传速度"],["today","今日流量"],["month","本月流量"]];
const current=n=>n.sample_fresh?n.latest:null;
const stamp=n=>n?new Date(n).toLocaleTimeString("zh-CN",{timeZone:data.timezone,hour12:false}):"—";
const link=(to,label,cls="button")=>h("a",{href:to,class:cls},label);
const navNode=(n,tab="")=>"#node/"+encodeURIComponent(n.id)+(tab?"/"+tab:"");
const chips=(label,action,selected=false,attrs={})=>btn(label,action,"chip",{"aria-pressed":String(selected),...attrs});
function select(label,values,chosen,change){return h("select",{"aria-label":label,onchange:e=>change(e.target.value)},values.map(([k,s])=>h("option",{value:k,selected:k===chosen},s)))}
function rangeSelect(days,v,change){return select("时间范围",[[1,"1 小时"],[6,"6 小时"],[24,"24 小时"],[168,"7 天"],[720,"30 天"]].filter(([n])=>n<=days*24).map(([n,s])=>[String(n),s]),String(v),x=>change(Number(x)))}
function targetsFor(n){return data.targets.filter(t=>t.node_ids.includes(n.id))}
function probeFor(n,t){return data.probes.find(p=>p.node_id===n.id&&p.target_id===t.id)}
function probeInfo(n,t){const p=probeFor(n,t);return {p,state:probeStatus(n,t,p,data.now_ms)}}
function probesFor(n,targets){return targets.map(t=>probeInfo(n,t)).filter(v=>v.state.live).map(v=>v.p)}
function statusChip(s){return h("span",{class:"probe-status "+s.style},s.label)}
function chooseCardTargets(n,kind="latency"){const all=targetsFor(n),id=cardTargets.get(n.id+"/"+kind);return all.some(t=>t.id===id)?all.filter(t=>t.id===id):all}
function qualityClass(x,kind){return "quality-value "+level(x,kind)}
function blank(text){return h("div",{class:"blank-state"},icon("chart"),h("span",{},text))}
function platform(n){
 return [n.report_family?h("span",{class:"family-badge",title:"最近一次 Agent 上报连接的地址族"},n.report_family):null,
 n.platform?h("span",{class:"platform-icon "+(n.platform==="Debian"?"debian":"other-os"),role:"img","aria-label":n.platform,title:n.platform},icon(n.platform==="Debian"?"debian":"linux")):null];
}
function point(n){return h("span",{class:"status-dot "+(n.online?"is-online":"is-offline"),role:"img","aria-label":nodeStatus(n),title:nodeStatus(n)})}
function statCell(n,name,label,key,format,cl,bar=false,tip=""){
 const rows=peakRows(current(n),key,n.aggregations),v=rows[0]?.[2];
 return h("div",{class:"reading "+cl,"data-field":name,title:tip||label+" · 最近上报窗口"},
 h("div",{class:"reading-line"},h("span",{class:"reading-label"},icon(name),label),readingRows(rows,format,"峰值未启用")),
 bar&&Number.isFinite(v)?h("progress",{max:100,value:Math.max(0,Math.min(100,v)),"aria-label":label}):null);
}
function qualityPair(n){
 const all=targetsFor(n);
 const metric=(k,label,symbol)=>{
  const ts=chooseCardTargets(n,k),q=combineProbes(probesFor(n,ts)),v=q[k],states=ts.map(t=>probeInfo(n,t).state),status=targetStatus({},states),hourly=trends(ts,n.id,data.now_ms),one=ts.length===1?ts[0].name:"综合";
  const pick=()=>{if(!all.length){notice("此节点尚未分配探测目标");return}
   showDialog(n.name+" · "+label+"监控目标",h("div",{class:"target-choices"},[["","综合（全部目标）"],...all.map(t=>[t.id,t.name])].map(([id,name])=>chips(name,()=>{cardTargets.set(n.id+"/"+k,id);modal.close();render()},(cardTargets.get(n.id+"/"+k)||"")===id))))};
  const trend=()=>{const fmt=new Intl.DateTimeFormat("zh-CN",{timeZone:data.timezone,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
   showDialog(n.name+" · "+label+"最近 24 小时",h("div",{},h("p",{class:"muted"},"逐小时统计 · "+one),table(["小时开始","延迟","丢包率","成功 / 尝试"],hourly.slice().reverse().map(x=>h("tr",{},cell(fmt.format(x.at)),cell(x.latency==null?"—":num(x.latency,1)+" ms"),cell(pct(x.loss)),cell(x.sent?x.ok+" / "+x.sent:"无采样"))))))};
  const clock=strip(hourly,k,data.timezone);clock.setAttribute("role","button");clock.setAttribute("aria-label",label+"最近 24 小时趋势");clock.tabIndex=0;clock.onclick=trend;clock.onkeydown=e=>{if(["Enter"," "].includes(e.key)){e.preventDefault();trend()}};
  return h("div",{class:"quality-cell","data-field":k},h("div",{class:"reading-line"},btn([icon(symbol),label,h("small",{},one)],pick,"reading-label pick-target",{"aria-label":"切换"+label+"监控目标",title:"选择"+label+"的探测目标"}),h("strong",{class:q.sent&&q.ok===0?"quality-value bad":qualityClass(v,k),title:status.label},k==="loss"?(v==null?(ts.length?status.label:"暂无"):pct(v)):latencyText(q,x=>num(x,0)+" ms",ts.length?status.label:"暂无"))),clock);
 };
 return h("div",{class:"card-quality"},metric("latency","延迟","clock"),metric("loss","丢包率","loss"));
}
function threeNetworks(n){
 const all=targetsFor(n);
 return h("div",{class:"carrier-row"},["电信","联通","移动"].map(op=>{
  const ts=all.filter(t=>t.operator===op),p=combineProbes(probesFor(n,ts));const v=latencyText(p,x=>num(x,0)+" ms",ts.length?targetStatus({},ts.map(t=>probeInfo(n,t).state)).label:"暂无");
  return h("div",{class:"carrier-cell"},h("small",{},op),h("strong",{class:p.sent&&p.ok===0?"quality-value bad":qualityClass(p.latency,"latency")},v),strip(trends(ts,n.id,data.now_ms),"latency",data.timezone));
 }));
}
function card(n){
 const s=current(n),href=navNode(n),all=targetsFor(n),open=()=>{location.hash=href};
 const abnormal=all.map(t=>({t,...probeInfo(n,t)})).filter(x=>["高延迟","部分失败","不可用","数据过期"].includes(x.state.label)).sort((a,b)=>Number(b.state.style==="offline")-Number(a.state.style==="offline"));
 const warning=abnormal.length?h("a",{href:navNode(n,"network"),class:"probe-status "+abnormal[0].state.style,title:abnormal.map(x=>x.t.name+" "+x.state.label).join("，")},abnormal[0].state.label+(abnormal.length>1?" · "+abnormal.length:"")):null;
 const menu=h("details",{class:"card-menu"},h("summary",{"aria-label":n.name+" 的操作",title:"节点操作"},icon("menu")),
 h("div",{class:"menu-content"},link(href,"监控详情",""),btn([icon("copy"),"复制节点链接"],async()=>{try{await navigator.clipboard.writeText(new URL(href,location.href).href);menu.open=false;notice("已复制节点链接")}catch{notice("浏览器未允许复制节点链接",true)}},"copy-node"),link(navNode(n,"network"),"网络质量",""),data.logged_in?link("/admin#nodes/"+n.id,"后台管理",""):null,
 all.length?h("label",{},"卡片探测目标",select("卡片探测目标",[["","全部目标"],...all.map(t=>[t.id,t.name])],cardTargets.get(n.id+"/latency")===cardTargets.get(n.id+"/loss")?cardTargets.get(n.id+"/latency")||"":"",x=>{cardTargets.set(n.id+"/latency",x);cardTargets.set(n.id+"/loss",x);render()})):null));
 return h("article",{class:"node-card monitor-card","data-node":n.id,onclick:e=>{if(!e.target.closest("a,button,select,label,summary,details,.quality-strip")&&!window.getSelection()?.toString())open()}},
 h("header",{},h("a",{class:"card-name",href},flag(n.country),h("span",{},n.name),icon("link")),platform(n),point(n),warning,menu),
 h("div",{class:"card-body"},h("div",{class:"card-measures"},
 statCell(n,"cpu","CPU","cpu",v=>percentUnit(v,2),"cpu",true),
 statCell(n,"mem","内存","mem",v=>percentUnit(v,2),"mem",true,"内存使用率 · 总计 "+bytes(s?.mem_total)),
 statCell(n,"disk","硬盘","disk_percent",v=>percentUnit(v,1),"disk",true,"全部硬盘 · "+bytes(n.storage?.used)+" 已用 / "+bytes(n.storage?.total)+" 总容量"),
 statCell(n,"swap","Swap","swap",pct,"swap",true)),
 h("div",{class:"card-io"},
 statCell(n,"down","下载","rx_bps",v=>unit(readingRate(v)),"in"),statCell(n,"up","上传","tx_bps",v=>unit(readingRate(v)),"out"),
 statCell(n,"read","硬盘读","disk_read_bps",v=>unit(diskRate(v)),"secondary"),statCell(n,"write","硬盘写","disk_write_bps",v=>unit(diskRate(v)),"secondary")),
 trafficRow(n),
 ui.board==="carriers"?threeNetworks(n):qualityPair(n),
 h("footer",{},h("span",{title:"系统启动以来的运行时间"},icon("clock"),s?"运行":"状态",h("b",{},s?duration(s.uptime):n.online?"采样过期":nodeStatus(n))),h("span",{title:"最近上报时间"},icon("pulse"),"上报",h("b",{},stamp(n.last_seen_ms))))));
}

function map(){
 const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
 svg.setAttribute("viewBox","0 0 360 150");svg.setAttribute("role","img");svg.setAttribute("aria-label","节点国家和地区分布");
 const countries=new Set(data.nodes.map(n=>n.country));for(const [id,d] of land){const p=document.createElementNS(svg.namespaceURI,"path");p.setAttribute("d",d);p.setAttribute("class",countries.has(id)?"located":"land");if(countries.has(id)){const title=document.createElementNS(svg.namespaceURI,"title");title.textContent=region(id);p.append(title);}svg.append(p);}
 for(const [id,xy] of Object.entries({HK:[114.17,22.32],SG:[103.8,1.36],MO:[113.55,22.19],TW:[121,23.8],JP:[139.7,35.7]})){if(!countries.has(id))continue;const dot=document.createElementNS(svg.namespaceURI,"circle");dot.setAttribute("cx",xy[0]+180);dot.setAttribute("cy",84-xy[1]);dot.setAttribute("r","1.8");dot.setAttribute("class","map-dot");svg.append(dot);}
 for(const [id,[lon,lat,dx,dy]] of Object.entries({CN:[99,36,-3,-2],HK:[114,22,-7,2],TW:[121,24,2,0],JP:[138,37,1,-5]})){
  if(!countries.has(id))continue;
  const f=document.createElementNS(svg.namespaceURI,"image");f.setAttribute("href","/assets/flags/"+id.toLowerCase()+".svg");f.setAttribute("x",lon+180+dx);f.setAttribute("y",84-lat+dy);f.setAttribute("width","9");f.setAttribute("height","6");f.setAttribute("aria-label",region(id));svg.append(f);
 }
 return h("div",{class:"world"},svg,btn("?",()=>showDialog("节点地区分布",h("p",{},"高亮区域表示有可见节点的国家或地区。节点位置来自 IP 定位或管理员指定，地图只显示地区，不显示服务器地址。")),"map-help",{"aria-label":"地图说明"}));
}
function nodeSummary(online){
 return h("section",{class:"summary monitor-summary"},h("h2",{},h("i",{class:"summary-icon"},icon("gauge")),"节点情况"),
 h("div",{class:"summary-items"},[[data.nodes.length,"总节点","server","",""],[online.length,"在线节点","circle","positive","online"],[data.nodes.length-online.length,"离线节点","off","negative","offline"]].map(([v,label,k,c,filter])=>btn([h("strong",{class:c},v),h("small",{},icon(k),label)],()=>{ui.online=filter;render();if(data.nodes.length)main.querySelector(".front-controls")?.scrollIntoView({block:"nearest"})},"summary-count",{"aria-label":"查看"+label,title:"点击查看"+label,"aria-pressed":String(ui.online===filter)}))),
 online.length?h("footer",{title:"取有新鲜峰值读数的在线节点中的最高值"},icon("cpu"),"节点最高值",h("b",{},"CPU"),readingRows(homePeakTotal(online,"cpu",true),pct,"峰值未启用"),h("b",{},"内存"),readingRows(homePeakTotal(online,"mem",true),pct,"峰值未启用")):null);
}
function trafficSummary(online){
 const rx=homePeakTotal(data.nodes,"rx_bps"),tx=homePeakTotal(data.nodes,"tx_bps"),bits=8*Math.max(0,...[...rx,...tx].map(x=>x[2]??0));
 const scale=!online.length?1e9:[1e6,1e7,1e8,1e9,1e10,1e11].find(x=>x>=bits)||Math.max(bits,1e11);
 const boxes=[[rx,"下载","down","in"],[tx,"上传","up","out"]].map(([rows,label,k,cls])=>{
  const gauge=h("div",{class:"speed-scale"},rows.some(x=>Number.isFinite(x[2]))?h("progress",{value:8*Math.max(0,...rows.map(x=>x[2]??0)),max:scale,"aria-label":label+"速率"}):h("small",{class:"muted"},"无当前读数"),h("small",{},scale>=1e9?num(scale/1e9,0)+"G":num(scale/1e6,0)+"M"));
  return h("div",{title:label+" · 按各在线节点最近窗口分别求和，峰值可发生在不同时间",class:cls},h("div",{class:"speed-head"},icon(k),readingRows(rows,v=>unit(readingRate(v)),"峰值未启用")),gauge);
 });
 return h("section",{class:"summary monitor-summary net-summary"},h("h2",{},h("i",{class:"summary-icon"},icon("net")),"网络情况"),h("div",{class:"summary-items"},boxes),
 online.length?h("footer",{},icon("pulse"),"节点峰值合计",h("b",{},online.length+" 个在线节点"),h("i",{},"·"),"更新于 "+stamp(data.now_ms)):null);

}
function home(){
 const ns=data.nodes,online=ns.filter(n=>n.online),regions=new Map();for(const n of ns)if(n.country){const c=regions.get(n.country)||[0,0];c[0]++;if(n.online)c[1]++;regions.set(n.country,c)}
 if(!ns.length){main.replaceChildren(h("div",{class:"front-overview empty-overview"},nodeSummary([]),trafficSummary([]),trafficOverview([]),map()),
 h("p",{class:"regions-empty"},icon("globe"),"暂无可展示的地区数据"),h("div",{class:"nodes-empty"},h("strong",{},"暂无节点"),h("p",{},"站长尚未添加或公开节点")));return}
 const sortValue=ui.view==="cards"?(s,key,policy)=>peakRows(s,key,policy)[0]?.[2]??null:primary;
 const metrics=n=>{const s=current(n),lat=combineProbes(probesFor(n,chooseCardTargets(n))),loss=combineProbes(probesFor(n,chooseCardTargets(n,"loss")));return {up:s?.uptime,lat:lat.latency,loss:loss.loss,cpu:sortValue(s,"cpu",n.aggregations),mem:sortValue(s,"mem",n.aggregations),disk:sortValue(s,"disk_percent",n.aggregations),rx:sortValue(s,"rx_bps",n.aggregations),tx:sortValue(s,"tx_bps",n.aggregations),today:trafficTotal(n.traffic?.today),month:trafficTotal(n.traffic?.month)}[ui.sort]};
 let all=ns.slice();
 if(ui.sort!=="default"){
  if(ui.live||!stable.length){
   all.sort((a,b)=>{if(ui.sort==="name")return a.name.localeCompare(b.name,"zh-CN")*(ui.direction==="asc"?1:-1);const x=metrics(a),y=metrics(b);if(x==null||y==null)return x==null?(y==null?0:1):-1;return (x-y)*(ui.direction==="asc"?1:-1)});
   stable=all.map(n=>n.id);
  }else{const rank=new Map(stable.map((k,i)=>[k,i]));all.sort((a,b)=>(rank.get(a.id)??1e9)-(rank.get(b.id)??1e9))}
 }else if(ui.direction==="asc"){all.reverse()}
 const rows=all.filter(n=>(!ui.country||n.country===ui.country)&&(!ui.group||(n.group||"未分组")===ui.group)&&(!ui.online||(n.online?"online":"offline")===ui.online));
 const pref=(k,v)=>{if(k==="view"&&ui[k]!==v)stable=[];ui[k]=v;remember();render()};
 const setSort=k=>{ui.direction=ui.sort===k?(ui.direction==="asc"?"desc":"asc"):(k==="name"||k==="lat"?"asc":"desc");ui.sort=k;stable=[];remember();render()};
 const press=(key,label,ic,action,selected)=>chips([icon(ic),label],action,selected,{"aria-label":key,title:key});
 const groups=[...new Set(ns.map(n=>n.group||"未分组"))];
 const controls=h("section",{class:"front-controls"},h("div",{class:"control-row"},
 press("切换排序方向","排序 "+sorts.find(([k])=>k===ui.sort)[1]+(ui.direction==="asc"?" ↑":" ↓"),"sort",()=>setSort(ui.sort),true),
 h("label",{class:"filter-control"},icon("group"),"分组",select("分组",[["","全部"],...groups.map(g=>[g,g])],ui.group,x=>{ui.group=x;render()})),
 h("label",{class:"filter-control"},icon("filter"),"状态",select("节点状态",[["","全部"],["online","在线"],["offline","离线"]],ui.online,x=>{ui.online=x;render()})),
 h("div",{class:"view-choices"},h("label",{class:"live-sort"},"实时排序",h("input",{type:"checkbox",role:"switch",checked:ui.live,onchange:e=>{stable=[];pref("live",e.target.checked)}})),
 chips("综合",()=>pref("board","summary"),ui.board==="summary"),chips("三网",()=>pref("board","carriers"),ui.board==="carriers"),
 press("卡片视图",null,"grid",()=>pref("view","cards"),ui.view==="cards"),press("列表视图",null,"list",()=>pref("view","list"),ui.view==="list"),
 chips(ui.collapsed?"展开排序":"收起排序",()=>pref("collapsed",!ui.collapsed),false,{"aria-expanded":String(!ui.collapsed)}))),
 !ui.collapsed?h("div",{class:"control-row sorters"},sorts.map(([k,label])=>chips(label+(ui.sort===k?(ui.direction==="asc"?" ↑":" ↓"):""),()=>setSort(k),ui.sort===k))):null);
 const list=()=>table(ui.board==="carriers"?["节点","分组","状态","电信延迟","联通延迟","移动延迟","运行时间"]:["节点","分组","状态","CPU","内存","硬盘","下载","上传","今日流量","本月流量","延迟","丢包率","运行时间"],rows.map(n=>{
  const s=current(n),ts=targetsFor(n),p=combineProbes(probesFor(n,chooseCardTargets(n))),loss=combineProbes(probesFor(n,chooseCardTargets(n,"loss"))).loss;
  const vals=ui.board==="carriers"?["电信","联通","移动"].map(op=>{const lines=ts.filter(t=>t.operator===op),q=combineProbes(probesFor(n,lines));return latencyText(q,x=>num(x,0)+" ms",lines.length?targetStatus({},lines.map(t=>probeInfo(n,t).state)).label:"暂无")}):[pair(s,"cpu",v=>readingPercent(v,2),n.aggregations),pair(s,"mem",v=>readingPercent(v,2),n.aggregations),pair(s,"disk_percent",v=>readingPercent(v,1),n.aggregations),pair(s,"rx_bps",readingRate,n.aggregations),pair(s,"tx_bps",readingRate,n.aggregations),trafficCell(n.traffic?.today),trafficCell(n.traffic?.month),latencyText(p,x=>num(x,0)+" ms",ts.length?targetStatus({},chooseCardTargets(n).map(t=>probeInfo(n,t).state)).label:"暂无"),pct(loss)];
  return h("tr",{},cell(link(navNode(n),[flag(n.country)," ",n.name],"card-name")),cell(n.group||"未分组"),cell([point(n)," "+nodeStatus(n),n.online&&!n.sample_fresh?" · 采样过期":null]),vals.map(v=>cell(v)),cell(duration(s?.uptime)));
 }));
 main.replaceChildren(h("div",{class:"front-overview"},nodeSummary(online),trafficSummary(online),trafficOverview(ns),map()),
 h("div",{class:"region-chips"},[...regions].sort(([a,x],[b,y])=>y[0]-x[0]||a.localeCompare(b,"en")).map(([c,[total,up]])=>chips(h("span",{class:"region-label"},flag(c),region(c),h("small",{title:up+" 在线 / "+total+" 台", "data-total":total},up===total?total:up+"/"+total)),()=>{ui.country=ui.country===c?"":c;render()},ui.country===c))),
 controls,rows.length?(ui.view==="cards"?h("div",{class:"node-grid"},rows.map(card)):h("section",{class:"panel node-list"},list())):blank(ns.length?"没有符合筛选条件的节点":"当前没有公开节点。管理员登录后可查看私有监控。"));
}
async function fetchJSON(url,signal){const r=await fetch(url,{signal,credentials:"same-origin"});if(!r.ok)throw Error("读取监控数据失败（"+r.status+"）");return r.json()}
async function history(url,signal){
 const found=historyCache.get(url);if(found&&Date.now()-found.time<15000)return found.value;
 const value=await fetchJSON(url,signal);if(!signal.aborted){if(historyCache.size>=48)historyCache.delete(historyCache.keys().next().value);historyCache.set(url,{time:Date.now(),value})}return value;
}
const nodeHistory=(id,hours)=>"/api/status/nodes/"+encodeURIComponent(id)+"/history?hours="+hours;
const probeHistory=(t,n,hours)=>"/api/status/targets/"+encodeURIComponent(t)+"/history?node="+encodeURIComponent(n)+"&hours="+hours;
function chartBox(def,tag,caption=""){
 const [title,ic]=def,chart=h("div",{class:"chart"},h("p",{class:"chart-loading"},"读取历史…"));
 const panel=h("section",{class:"panel metric-panel","data-metric":tag},h("div",{class:"panel-header"},h("h2",{},icon(ic),title),caption?h("small",{class:"metric-current"},caption):null),chart);
 return {panel,chart,def,tag};
}
function drawBox(box,ds,source,options={}){
 if(!box.chart.isConnected)return;
 const [title,,keys,format,max]=box.def;
 const [dataset,series]=Object.hasOwn(resourceSeries,box.tag)?resourceChart(ds,keys):[ds,keys.map(([key,label,color])=>({key,label,color,fill:true}))];
 const empty=box.tag==="temp"?"所选时段没有温度读数":box.tag==="storage"?"所选时段没有硬盘使用率采样":"所选时段暂无采样";
 plot(box.chart,dataset,series,{format,max,timezone:data.timezone,label:title,empty,source,...options});
}
function failBoxes(boxes,err){if(err.name==="AbortError")return;for(const b of boxes)if(b.chart.isConnected)b.chart.replaceChildren(blank(err.message))}
function hardwareDetails(n,signal,get){
 // 设备名和挂载路径沿用后台权限，打开时才读取最新上报。
 const make=(key,title,ic,columns,toRows)=>{
   const path=n.id+"/"+key,body=h("div",{class:"device-body"});
   const box=h("details",{class:"panel device-panel",open:hardwareOpen.has(path)},h("summary",{},icon(ic),title,icon("chevron")),body);
   box.addEventListener("toggle",async()=>{
     if(!box.isConnected||signal.aborted)return;
     if(!box.open){hardwareOpen.delete(path);return}
     hardwareOpen.add(path);body.replaceChildren(h("p",{class:"empty"},"正在读取最近一次上报…"));
     try{const host=await get();if(!signal.aborted&&body.isConnected)body.replaceChildren(table(columns,toRows(host.latest||{}),"暂无设备上报"))}
     catch(e){if(e.name!=="AbortError"&&body.isConnected)body.replaceChildren(blank(e.message))}
   });
   return box;
 };
 return h("div",{class:"resource-grid hardware-details"},make("volumes","硬盘使用详情","disk",["挂载点","文件系统","已用","可用","总容量","使用率"],s=>(s.volumes||[]).map(v=>h("tr",{},cell(v.mount),cell(v.fs),cell(bytes(v.used)),cell(bytes(v.available)),cell(bytes(v.total)),cell(v.used+v.available?pct(100*v.used/(v.used+v.available)):"—")))),
 make("interfaces","网络设备","net",["网卡","累计接收","累计发送","网速采集"],s=>(s.interfaces||[]).map(v=>h("tr",{},cell(v.name),cell(bytes(v.rx_counter)),cell(bytes(v.tx_counter)),cell(v.selected?"已选":"—")))));
}
function nodeNote(n){
 if(n.online&&n.sample_fresh)return [];
 const desc=!n.last_seen_ms?"尚未收到资源上报。":(n.online?"资源采样已过期":"节点"+nodeStatus(n))+"，保留最后采样（"+new Date(n.latest?.at_ms||n.last_seen_ms).toLocaleString("zh-CN",{timeZone:data.timezone})+"）及历史。";
 return [h("p",{class:"offline-note",role:"status"},desc)];
}
function detail(n,tab,signal){
 if(!n){main.replaceChildren(blank("节点不存在或当前无权查看"),link("#home","返回首页"));return}
 const s=n.latest,all=data.nodes,index=all.findIndex(x=>x.id===n.id),isNetwork=tab==="network";
 const jump=(x)=>{location.hash=navNode(x,isNetwork?"network":"")};
 const tools=document.querySelector("#node-tools"),menu=h("details",{class:"node-picker"}),q=h("input",{type:"search","aria-label":"搜索节点",placeholder:"搜索节点、分组或地区"}),list=select("切换节点",all.map(x=>[x.id,x.name]),n.id,id=>jump(all.find(x=>x.id===id)));list.size=Math.min(all.length,7);
 const state=select("筛选节点状态",[["","全部状态"],["online","在线"],["offline","离线"]],"",filter);
 function filter(){const term=q.value.trim().toLowerCase();list.replaceChildren(...all.filter(x=>(!state.value||x.online===(state.value==="online"))&&[x.name,x.group,region(x.country)].join(" ").toLowerCase().includes(term)).map(x=>h("option",{value:x.id,selected:x.id===n.id},x.name)))}
 q.oninput=filter;menu.append(h("summary",{"aria-label":"节点选择器"},point(n),flag(n.country),n.name,icon("chevron")),h("div",{class:"node-picker-box"},q,state,list));
 tools.replaceChildren(link("#home",[icon("home"),"首页"],"node-home"),h("div",{class:"node-nav"},btn(icon("left"),()=>jump(all[index-1]),"",{"aria-label":"上一台节点",disabled:index<=0}),menu,btn(icon("right"),()=>jump(all[index+1]),"",{"aria-label":"下一台节点",disabled:index===all.length-1})),
 h("div",{class:"route-tabs node-route-tabs"},link(navNode(n),[icon("pulse"),"概况"],isNetwork?"":"active"),link(navNode(n,"network"),[icon("net"),"网络质量"],isNetwork?"active":"")));
 const header=h("div",{class:"node-identity panel"},h("span",{class:"node-emblem"},flag(n.country)),h("div",{},h("h1",{},n.name,n.report_family?h("small",{class:"family-badge"},n.report_family):null),
 h("p",{},[n.platform,n.arch,region(n.country),n.group||"未分组","运行 "+duration(s?.uptime)].filter(Boolean).join(" · "))),data.logged_in?link("/admin#nodes/"+n.id,[icon("gear"),"管理节点"],"aside-link"):null);
 if(isNetwork){main.replaceChildren(h("div",{class:"node-identity panel trend-title"},icon("pulse"),h("div",{},h("h1",{},"网络质量"),h("p",{},n.name+" · 单节点网络质量分析，包括延迟、抖动和连接失败率")),btn(icon("refresh"),()=>{historyCache.clear();render();refresh()},"aside-link",{"aria-label":"刷新网络质量数据",title:"刷新网络质量数据"})));main.append(...nodeNote(n));nodeNetwork(main,n,data,targetsFor(n),signal,{render,box:chartBox,draw:drawBox,fail:failBoxes,history:(t,id,h,s)=>history(probeHistory(t,id,h),s)});return}

 const cards=resourceCards(n);
 const toolbar=h("div",{class:"detail-range panel"},h("span",{},point(n),"节点"+nodeStatus(n)," · 最近上报 "+stamp(n.last_seen_ms)),
 h("div",{class:"q-pills","aria-label":"资源时间范围"},[[0,"实时"],[1,"1h"],[6,"6h"],[24,"24h"],[168,"7天"],[720,"30天"]].filter(([v])=>v<=data.metric_days*24).map(([v,t])=>chips(t,()=>{range=v;render()},v===range,{"aria-label":v===0?"实时":v+" 小时"}))));
 const currentValue=(key,fmt)=>pair(s,key,fmt,n.aggregations);
 const labels={cpu:currentValue("cpu",pct),mem:currentValue("mem",pct),storage:currentValue("disk_percent",pct),net:null,io:null,load:currentValue("load1",v=>num(v,2)),tcp:currentValue("tcp",num),temp:currentValue("temp_c",v=>num(v)+" °C")};
 const layout=["cpu","net","tcp","mem","storage","io","load","temp"],boxes=layout.map(k=>{
   let def=resourceSeries[k];if(k==="cpu")def=["负载详情","cpu",[["cpu_peak","CPU 峰值","blue"],["cpu_avg","CPU 平均","teal"],["mem","内存","violet"],["swap","Swap","amber"]],pct];
   else if(k==="net"||k==="tcp")def=[k==="net"?"带宽监控":"TCP 连接数",...def.slice(1)];
   return chartBox(def,k,labels[k]);
 });
 let request=null;
 const getPrivate=()=>request||(request=history("/api/nodes/"+encodeURIComponent(n.id)+"?sample="+(n.latest?.at_ms||0),signal));
 const traffic=trafficPanel(days=>history("/api/status/nodes/"+encodeURIComponent(n.id)+"/traffic?days="+days,signal),data.timezone,signal);
 main.replaceChildren(header,...nodeNote(n),cards.root,traffic,toolbar,h("div",{class:"resource-grid stat-charts"},boxes.map(b=>b.panel)),...(data.logged_in?[processPanel(n.id,getPrivate,data.timezone),hardwareDetails(n,signal,getPrivate)]:[]));
 history(nodeHistory(n.id,range||1),signal).then(ds=>{if(signal.aborted)return;cards.update(ds);const from=ds.to_ms-600000,shown=range?ds:{...ds,from_ms:from,points:ds.points.filter(p=>p.at_ms>=from)};
   boxes.forEach(b=>drawBox(b,shown,n.id))}).catch(err=>failBoxes(boxes,err));
}
function targetRows(n,ts,chosen){
 return table(["探测线路","分组","状态","平均延迟","丢包率","最近探测"],ts.map(t=>{
  const {p,state}=probeInfo(n,t);
  return h("tr",{"data-chosen":String(t.id===chosen)},cell(btn(t.name,()=>{location.hash="#network/"+t.id+"/"+n.id},"table-select")),cell(t.region||"未分组"),cell(statusChip(state)),cell(state.live&&p.mean_ms!=null?num(p.mean_ms,1)+" ms":"—"),cell(state.live?pct(100*(p.sent-p.ok)/p.sent):"—"),cell(stamp(p?.at_ms)));
 }),"此节点尚未分配 TCPing 目标");
}
function operatorBadge(t){return t.operator&&t.operator!=="其他"?h("small",{class:"operator-badge"},t.operator):null}
function network(fixed,signal){
 const ts=data.targets,assigned=data.nodes.filter(n=>targetsFor(n).length),regionOptions=[...new Set(ts.map(t=>t.region||"未分组"))];
 const append=(...els)=>{if(fixed)main.append(...els);else main.replaceChildren(...els)};
 if(fixed&&!targetsFor(fixed).length){append(blank("此节点尚未分配 TCPing 目标"));return}
 if(!ts.length){append(h("h1",{},"网络质量"),blank("当前没有可见的探测目标。"));return}
 const multi=!fixed&&networkMode==="compare";
 const filtered=ts.filter(t=>!netRegion||(t.region||"未分组")===netRegion),allowed=new Set(filtered.flatMap(t=>t.node_ids));
 const nAvailable=fixed?[fixed]:assigned.filter(n=>allowed.has(n.id));const query=networkQuery.trim().toLowerCase();
 const ns=fixed?nAvailable:nAvailable.filter(n=>[n.name,n.group,region(n.country),...targetsFor(n).map(t=>t.name)].join(" ").toLowerCase().includes(query));
 const targetChoices=multi?filtered.filter(t=>[t.name,t.region,t.operator,...data.nodes.filter(n=>t.node_ids.includes(n.id)).map(n=>n.name)].join(" ").toLowerCase().includes(query)):filtered;
 const n=fixed||ns.find(x=>x.id===activeNode)||ns[0],choices=multi?targetChoices:n?targetsFor(n).filter(t=>fixed||!netRegion||(t.region||"未分组")===netRegion):[];
 const t=choices.find(t=>t.id===activeTarget)||choices[0];
 const globalHeader=h("div",{class:"page-header"},h("div",{},h("h1",{},"网络质量"),h("p",{},"TCPing 实测延迟、丢包及各条线路的历史表现")));
 const switcher=h("div",{class:"route-tabs"},chips([icon("server"),"节点视图"],()=>{networkMode="nodes";networkQuery="";render()},!multi),chips([icon("chart"),"跨节点对比"],()=>{networkMode="compare";networkQuery="";render()},multi));
 const toolbar=h("div",{class:"network-controls"},!fixed?h("label",{class:"search-label"},icon("search"),h("input",{type:"search","aria-label":"搜索节点或线路",placeholder:"搜索节点、线路或分组",value:networkQuery,oninput:e=>{networkQuery=e.target.value;render();const q=main.querySelector('[aria-label="搜索节点或线路"]');q?.focus()}})):null,
 !fixed?select("线路分组",[["","全部分组"],...regionOptions.map(x=>[x,x])],netRegion,x=>{netRegion=x;render()}):null,rangeSelect(data.probe_days,netRange,x=>{netRange=x;render()}));
 const holder=h("div",{class:"network-workspace"+(fixed?" is-fixed":"")});
 if(fixed)append(toolbar,holder);else append(globalHeader,switcher,toolbar,holder);
 if(!choices.length||!t){holder.append(blank("没有匹配的节点或线路"));return}
 if(!fixed){
  const side=h("aside",{class:"network-index"},h("h2",{},multi?"探测线路":"探测节点"),(multi?choices:ns).map(x=>btn(h("span",{},multi?icon("pulse"):flag(x.country),x.name),()=>{if(multi){location.hash="#network/"+x.id}else{location.hash="#network/"+(targetsFor(x)[0]?.id||t.id)+"/"+x.id}},"",{"aria-pressed":String(x.id===(multi?t.id:n.id))})));
  holder.append(side);
 }
 const body=h("div",{class:"network-content"});holder.append(body);
 if(multi){
  const sources=data.nodes.filter(x=>t.node_ids.includes(x.id));const participants=sources.filter(x=>!comparedSources||comparedSources.has(x.id));const current=combineProbes(participants.flatMap(n=>probesFor(n,[t])));const title=h("div",{class:"section-heading"},h("h2",{},icon("pulse"),t.name,operatorBadge(t)),h("small",{},participants.length+" 台节点 · 平均 "+(current.latency==null?"—":num(current.latency,1)+" ms")));
  const lat=chartBox(["同一线路延迟对比","clock",[],x=>num(x,1)+" ms"],"compare-latency"),loss=chartBox(["同一线路丢包对比","loss",[],pct,100],"compare-loss");
  body.append(title,h("div",{class:"compare-source-filter","aria-label":"对比来源"},sources.map(x=>h("label",{},h("input",{type:"checkbox",checked:participants.includes(x),onchange:e=>{const ids=new Set(participants.map(v=>v.id));if(e.target.checked)ids.add(x.id);else ids.delete(x.id);if(!ids.size){e.target.checked=true;notice("请至少保留一个来源节点");return}location.hash="#network/"+t.id+(ids.size===sources.length?"":"/compare/"+[...ids].join(","))}}),x.name))),h("div",{class:"resource-grid"},lat.panel,loss.panel),h("section",{class:"panel"},h("div",{class:"panel-header"},h("h2",{},"来源节点")),table(["节点","分组","状态","平均延迟","丢包率","最近探测"],participants.map(x=>{const info=probeInfo(x,t),p=info.state.live?info.p:null;return h("tr",{},cell(link(navNode(x,"network"),[flag(x.country)," ",x.name],"")),cell(x.group||"未分组"),cell(statusChip(info.state)),cell(p?.mean_ms!=null?num(p.mean_ms,1)+" ms":"—"),cell(p?pct((p.sent-p.ok)/p.sent*100):"—"),cell(stamp(info.p?.at_ms)))}))));
  if(!participants.length){[lat,loss].forEach(x=>x.chart.replaceChildren(blank("所选来源已不可用，请重新选择节点")));return}compareLines(participants,t,lat,loss,signal);return;
 }
 const info=probeInfo(n,t),round=combineProbes(info.state.live?[info.p]:[]);
 body.append(h("div",{class:"section-heading"},h("h2",{},flag(n.country),n.name),select("探测目标",choices.map(x=>[x.id,(x.region||"未分组")+" · "+x.name]),t.id,x=>{location.hash="#network/"+x+"/"+n.id})),
 h("div",{class:"network-summary"},h("span",{},icon("pulse"),t.name,operatorBadge(t),statusChip(info.state)),h("span",{},icon("clock"),round.latency==null?"延迟 —":num(round.latency,1)+" ms"),h("span",{},icon("loss"),round.sent?pct(round.loss)+" 丢包":"丢包 —"),h("span",{},t.interval_seconds+" 秒一轮")));
 const charts=Object.entries(networkSeries).map(([k,v])=>chartBox(v,k));
 body.append(h("div",{class:"resource-grid"},charts.map(b=>b.panel)),h("section",{class:"panel"},h("div",{class:"panel-header"},h("h2",{},icon("list"),"监测线路")),targetRows(n,choices,t.id)));
 history(probeHistory(t.id,n.id,netRange),signal).then(ds=>charts.forEach(b=>drawBox(b,ds,t.id+"/"+n.id))).catch(err=>failBoxes(charts,err));
}
async function compareLines(nodes,t,lat,loss,signal){
 const palette=["blue","teal","violet","amber","red","cyan","lime","pink","orange","slate"],inputs=[];let next=0;
 try{
  // 仅对当前目标取数，限制同一浏览器同时发出的请求数。
  await Promise.all(Array.from({length:Math.min(4,nodes.length)},async()=>{while(next<nodes.length){const i=next++,n=nodes[i];inputs[i]=await history(probeHistory(t.id,n.id,netRange),signal)}}));
  if(signal.aborted||!lat.chart.isConnected||!inputs.length)return;
  const step=Math.max(t.interval_seconds*1000,...inputs.map(ds=>ds.step_ms)),from=Math.min(...inputs.map(ds=>ds.from_ms)),to=Math.max(...inputs.map(ds=>ds.to_ms));
  const points=new Map();
  inputs.forEach((ds,i)=>{const key="n"+i,by=new Map();for(const p of ds.points){const at=Math.max(from,Math.floor(p.at_ms/step)*step);if(!by.has(at))by.set(at,[]);by.get(at).push(p)}
   for(const [at,rows] of by){if(!points.has(at))points.set(at,{at_ms:at});const q=combineProbes(rows),point=points.get(at);point[key]=q.latency;point[key+"loss"]=q.loss;if(q.sent&&q.ok===0)(point.failed_keys??=[]).push(key)}});
  const ds={from_ms:from,to_ms:to,step_ms:step,points:[...points.values()].sort((a,b)=>a.at_ms-b.at_ms)};
  for(const [box,suffix] of [[lat,""],[loss,"loss"]]){box.def[2]=nodes.map((n,i)=>["n"+i+suffix,n.name,palette[i%palette.length]]);drawBox(box,ds,t.id+"/"+nodes.map(n=>n.id).join(","))}
 }catch(err){failBoxes([lat,loss],err)}
}
function render(){
 if(!data)return;
 pageAbort?.abort();pageAbort=new AbortController();clearCharts();const [v,id,tab]=location.hash.slice(1).split("/");const page=v==="network"?"network":"home";const isDetail=v==="node"&&data.nodes.some(x=>x.id===id);document.querySelector(".front-bar").classList.toggle("node-bar",isDetail);const tools=document.querySelector("#node-tools");tools.hidden=!isDetail;if(!isDetail)tools.replaceChildren();document.body.classList.toggle("on-node",isDetail);
 document.querySelectorAll("[data-view]").forEach(x=>x.setAttribute("aria-current",x.dataset.view===page?"page":"false"));document.querySelector("#front-logout").hidden=!data.logged_in;document.querySelector("#front-admin").hidden=!data.logged_in;const login=document.querySelector("#front-login");login.hidden=data.logged_in;login.href="/login?next="+encodeURIComponent(location.pathname+location.hash);
 try{if(v==="node")detail(data.nodes.find(n=>n.id===id),tab,pageAbort.signal);else if(v==="network"&&!id)qualityOverview(main,data,pageAbort.signal);else if(v==="network")network(null,pageAbort.signal);else home()}
 catch(e){main.replaceChildren(blank(e.message))}
}
function parseRoute(){const [v,t,n,ids]=location.hash.slice(1).split("/");comparedSources=null;if(v==="network"&&t){activeTarget=t;activeNode=n&&n!=="compare"?n:"";networkMode=activeNode?"nodes":"compare";netRegion="";networkQuery="";if(n==="compare"&&ids)comparedSources=new Set(ids.split(",").filter(x=>/^[0-9a-f]{24}$/.test(x)))}}
function syncLoginLink(){document.querySelector("#front-login").href="/login?next="+encodeURIComponent(location.pathname+location.hash)}
function route(){syncLoginLink();parseRoute();builtSignature="";render();window.scrollTo(0,0)}
async function refresh(){
 if(refreshing)return;refreshing=true;
 try{
  const expected=++version,next=await fetchJSON("/api/status");if(expected!==version)return;
  const authChanged=!!data&&data.logged_in!==next.logged_in;if(authChanged){historyCache.clear();clearQuality();clearNodeNetwork();cardTargets.clear();hardwareOpen.clear();stable=[]}
  const sig=JSON.stringify([next.logged_in,next.nodes.map(n=>[n.id,n.online,n.enabled,n.sample_fresh,n.last_seen_ms,n.name,n.group,n.country,n.aggregations]),next.targets.map(t=>[t.id,t.name,t.region,t.operator,t.revision,t.node_ids]),next.probes.map(p=>[p.at_ms,next.now_ms-p.at_ms<=p.fresh_for_ms]),Math.floor(next.now_ms/60000)]);
  data=next;banner.hidden=true;
  if(builtSignature!==sig||authChanged){const interacting=modal.open||document.querySelector(".node-picker[open],.theme-picker[open]")||main.querySelector('.card-menu[open],[aria-label="暂停回看"]')||["INPUT","SELECT"].includes(document.activeElement?.tagName);
   if(!interacting||authChanged){render();builtSignature=sig}}
 }catch(e){if(!data)main.replaceChildren(blank(e.message));else{banner.textContent="实时更新暂时失败，显示上次成功读取的数据。";banner.hidden=false}}finally{refreshing=false;if(!data&&version>1&&main.textContent.includes("正在更新可见节点"))queueMicrotask(refresh)}
}
for(const a of document.querySelectorAll("[data-icon]"))a.prepend(icon(a.dataset.icon));
const logout=document.querySelector("#front-logout");logout.prepend(icon("exit"));logout.onclick=async()=>{try{const r=await fetch("/api/session",{method:"DELETE"});if(!r.ok)throw Error("退出登录失败");version++;data=null;historyCache.clear();clearQuality();clearNodeNetwork();cardTargets.clear();hardwareOpen.clear();builtSignature="";pageAbort?.abort();location.hash="home";main.replaceChildren(blank("正在更新可见节点…"));await refresh()}catch(e){notice(e.message,true)}};
fetchJSON("/assets/land.json").then(v=>{land=v;if(data&&!location.hash.startsWith("#node")&&!location.hash.startsWith("#network"))render()}).catch(()=>{});
window.addEventListener("hashchange",route);window.addEventListener("mf-theme",render);
setInterval(()=>{if(!document.hidden)refresh()},15000);document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh()});
syncLoginLink();parseRoute();refresh();

// 切换节点保持当前标签；在输入框和展开的菜单中不接管按键。
document.addEventListener("keydown",e=>{if(e.key==="Escape"){document.querySelectorAll(".node-picker[open],.card-menu[open]").forEach(el=>el.open=false);return}if(e.ctrlKey||e.metaKey||e.altKey||e.shiftKey||!["[","]"].includes(e.key)||e.target.closest("input,select,textarea,[contenteditable=true]")||document.querySelector("dialog[open],.node-picker[open],.theme-picker[open]"))return;
 const [view,id,tab]=location.hash.slice(1).split("/");if(view!=="node"||!data)return;
 const i=data.nodes.findIndex(n=>n.id===id),next=i>=0&&data.nodes[i+(e.key==="["?-1:1)];if(next){e.preventDefault();location.hash=navNode(next,tab==="network"?"network":"")}});
document.addEventListener("pointerdown",e=>{for(const picker of document.querySelectorAll(".node-picker[open],.card-menu[open]"))if(!picker.contains(e.target))picker.open=false});
