import {h,btn,table,cell,showDialog} from "./forms.js";
import {clearCharts,plot} from "./charts.js";
import {region,flag} from "./country.js";

const main=document.querySelector("#main"),modal=document.querySelector("#modal");
let data=null,land=[],country="",group="",sort="default",view="cards",range=1,metric="cpu",source="",target="";
const num=(n,i=1)=>Number.isFinite(n)?Number(n.toFixed(i)).toLocaleString("zh-CN"):"—";
const pct=n=>Number.isFinite(n)?num(n,1)+"%":"—";
const rate=n=>!Number.isFinite(n)?"—":n>=125e6?num(n*8/1e9,2)+" Gbps":n>=125e3?num(n*8/1e6,2)+" Mbps":num(n*8/1e3,1)+" Kbps";
const bytes=n=>!Number.isFinite(n)?"—":n>=2**30?num(n/2**30,2)+" GiB":num(n/2**20,1)+" MiB";
const diskRate=n=>Number.isFinite(n)?(n>=2**20?num(n/2**20,1)+" MiB/s":num(n/1024,1)+" KiB/s"):"—";
const stamp=n=>n?new Date(n).toLocaleTimeString("zh-CN",{timeZone:data.timezone,hour12:false}):"—";
const cpu=n=>n.latest?.cpu_peak??n.latest?.cpu_avg;
const fresh=n=>n.online?n.latest:null;
const sum=(ns,k)=>{const v=ns.map(n=>fresh(n)?.[k]).filter(Number.isFinite);return v.length?v.reduce((a,b)=>a+b,0):null};
const chip=(s,action,on)=>btn(s,action,"chip",{"aria-pressed":String(on)});
function pick(label,values,value,fn){return h("select",{"aria-label":label,onchange:e=>{fn(e.target.value);render();}},values.map(([k,v])=>h("option",{value:k,selected:k===value},v)));}
function metricRow(label,value,accent,bar=null){
 return h("div",{class:"metric-cell "+accent},h("div",{},h("span",{},label),h("strong",{},value)),Number.isFinite(bar)?h("progress",{max:100,value:Math.max(0,Math.min(100,bar)),"aria-label":label+" "+value}):null);
}
function nodeCard(n){
 const v=fresh(n),link=h("a",{href:"#node/"+n.id,class:"card-name"},flag(n.country)," ",n.name);
 const probes=data.probes.filter(p=>p.node_id===n.id && data.now_ms-p.at_ms<180000);
 const mean=probes.filter(p=>p.mean_ms!=null); const ok=probes.reduce((a,p)=>a+p.ok,0),sent=probes.reduce((a,p)=>a+p.sent,0);
 const cpuLabel=v?.cpu_peak!=null?"CPU 峰值":v?.cpu_avg!=null?"CPU 平均":n.cpu_mode==="average"?"CPU 平均":"CPU 峰值";
 const disk=n.online?n.disk:null;const days=v?.uptime==null?null:Math.floor(v.uptime/86400);
 return h("article",{class:"node-card"},h("header",{},link,h("span",{class:"tag"},n.group||"未分组"),h("span",{class:"dot "+(n.online?"online":"offline"),title:n.online?"在线":"离线"})),
 h("div",{class:"card-values"},metricRow(cpuLabel,pct(v?.cpu_peak??v?.cpu_avg),"blue",v?.cpu_peak??v?.cpu_avg),metricRow("内存",pct(v?.mem),"purple",v?.mem),
 metricRow("磁盘",pct(disk),"green",disk),metricRow("总内存",bytes(v?.mem_total),"blue"),
 metricRow("↓ 下载",rate(v?.rx_bps),"green"),metricRow("↑ 上传",rate(v?.tx_bps),"blue"),
 metricRow("磁盘读",diskRate(v?.disk_read_bps),"muted"),metricRow("磁盘写",diskRate(v?.disk_write_bps),"muted"),
 metricRow("延迟",mean.length?num(mean.reduce((a,p)=>a+p.mean_ms,0)/mean.length,0)+" ms":"—","green"),metricRow("失败率",sent?pct((sent-ok)/sent*100):"—","muted")),
 h("footer",{},h("small",{},n.online?"在线"+(days==null?"":" "+days+" 天")+" · "+stamp(n.last_seen_ms):"离线"),h("a",{href:"#node/"+n.id},"详情 ›")));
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
 return h("div",{class:"world"},svg);
}
function summary(title,entries,foot){return h("section",{class:"summary"},h("h2",{},h("span",{class:"summary-icon","aria-hidden":true},title[0]),title.slice(1).trim()),h("div",{class:"summary-items"},entries.map(([label,v,c])=>h("div",{},h("strong",{class:c},v),h("small",{},label)))),h("footer",{},foot));}
function home(){
 const ns=data.nodes,online=ns.filter(n=>n.online),vals=online.map(cpu).filter(Number.isFinite);
 const regions=new Map();for(const n of ns)if(n.country)regions.set(n.country,(regions.get(n.country)||0)+1);
 let rows=ns.filter(n=>(!country||n.country===country)&&(!group||n.group===group));
 const lag=n=>{const p=data.probes.filter(p=>p.node_id===n.id&&data.now_ms-p.at_ms<180000&&p.mean_ms!=null);return p.length?p.reduce((a,b)=>a+b.mean_ms,0)/p.length:null};
 const get=n=>sort==="name"?n.name:({cpu:cpu(n),mem:n.latest?.mem,disk:n.disk,rx:n.latest?.rx_bps,tx:n.latest?.tx_bps,up:n.latest?.uptime,lat:lag(n)})[sort];
 if(sort!=="default")rows.sort((a,b)=>sort==="name"?a.name.localeCompare(b.name,"zh-CN"):sort==="lat"?(get(a)??Infinity)-(get(b)??Infinity):(get(b)??-1)-(get(a)??-1));
 main.replaceChildren(h("div",{class:"front-overview"},summary("◫  节点情况",[["总节点",ns.length,""],["在线节点",online.length,"positive"],["离线节点",ns.length-online.length,"negative"]], "CPU 均值 "+pct(vals.length?vals.reduce((a,b)=>a+b,0)/vals.length:null)),
 summary("⌁  网络情况",[["下载",rate(sum(ns,"rx_bps")),"positive"],["上传",rate(sum(ns,"tx_bps")),"accent"]],"更新于 "+stamp(data.now_ms)),map()),
 h("div",{class:"region-chips"},[...regions].sort(([a],[b])=>a.localeCompare(b,"en")).map(([c,count])=>chip(h("span",{class:"region-label"},flag(c),region(c),h("small",{},count)),()=>{country=country===c?"":c;render()},country===c))),
 h("section",{class:"front-controls"},h("div",{class:"control-row"},
 h("span",{class:"filter-title"},"↕ 排序"),h("span",{class:"muted"},"分组"),pick("分组",[["","全部分组"],...[...new Set(ns.map(n=>n.group).filter(Boolean))].map(x=>[x,x])],group,x=>group=x),
 h("div",{class:"view-choices"},chip("▦ 卡片",()=>{view="cards";render()},view==="cards"),chip("☰ 列表",()=>{view="list";render()},view==="list"))),
 h("div",{class:"control-row sorters"},[["default","默认排序"],["name","名称"],["up","在线时间"],["lat","延迟"],["cpu","CPU 使用率"],["mem","内存使用率"],["disk","磁盘使用率"],["rx","下载速度"],["tx","上传速度"]].map(([k,l])=>chip(l,()=>{sort=k;render()},sort===k)))),
 rows.length?(view==="cards"?h("div",{class:"node-grid"},rows.map(nodeCard)):table(["节点","国家 / 地区","分组","状态","CPU","内存","下载","上传"],rows.map(n=>h("tr",{},cell(h("a",{href:"#node/"+n.id},flag(n.country)," ",n.name)),cell(region(n.country)),cell(n.group),cell(n.online?"在线":"离线"),cell(pct(n.online?cpu(n):null)),cell(pct(fresh(n)?.mem)),cell(rate(fresh(n)?.rx_bps)),cell(rate(fresh(n)?.tx_bps)))))):
 h("section",{class:"empty panel"},ns.length?"没有符合筛选条件的节点":"当前没有公开节点。管理员登录后可查看私有监控。"));
}
const series={
 cpu:["CPU 使用率",[["cpu_peak","峰值","violet"],["cpu_avg","平均","blue"]],pct,100],
 mem:["内存与交换分区",[["mem","内存","teal"],["swap","Swap","amber"]],pct,100],
 net:["网络速率",[["rx_bps","下载","teal"],["tx_bps","上传","blue"]],rate],
 disk:["磁盘读写",[["disk_read_bps","读取","violet"],["disk_write_bps","写入","blue"]],diskRate],
 load:["系统负载",[["load1","1 分钟","teal"],["load5","5 分钟","blue"],["load15","15 分钟","violet"]],num],
 tcp:["TCP 连接",[["tcp","总数","blue"],["tcp_established","已建立","teal"]],num],
 temp:["传感器温度",[["temp_c","温度","amber"]],x=>num(x)+" °C"],
 probe:["探测延迟",[["mean_ms","平均","blue"],["max_ms","最高","violet"],["jitter_ms","抖动","teal"]],x=>num(x)+" ms"],
 loss:["连接失败率",[["loss","失败率","amber"]],pct,100],
};
async function fetchJSON(url){const r=await fetch(url);if(!r.ok)throw Error("读取监控数据失败（"+r.status+"）");return r.json()}
function panelChart(root,history,k){const [title,ss,format,max]=series[k];const picks=k==="cpu"?ss.filter(([key])=>history.points.some(p=>p[key]!=null)):ss;
 plot(root,history,picks.map(([key,label,color])=>({key,label,color,fill:true})),{max,format,timezone:data.timezone,label:title});}
function ranges(days){return pick("时间范围",[[1,"1 小时"],[6,"6 小时"],[24,"24 小时"],[168,"7 天"],[720,"30 天"]].filter(([x])=>x<=days*24).map(([x,v])=>[String(x),v]),String(range),x=>range=Number(x));}
async function detail(id){
 const n=data.nodes.find(n=>n.id===id);if(!n){main.replaceChildren(h("p",{class:"empty"},"节点不可见"));return;}
 const root=h("div",{class:"chart"});main.replaceChildren(h("div",{class:"page-header"},h("div",{},h("a",{href:"#home"},"‹ 返回首页"),h("h1",{},flag(n.country)," ",n.name),h("p",{},region(n.country)+" · "+n.group))),nodeCard(n),
 h("section",{class:"panel section"},h("div",{class:"panel-header"},h("h2",{},series[metric][0]),h("div",{class:"actions"},pick("监控指标",Object.entries(series).slice(0,7).map(([k,v])=>[k,v[0]]),metric,x=>metric=x),ranges(data.metric_days))),root));
 const ds=await fetchJSON("/api/status/nodes/"+encodeURIComponent(id)+"/history?hours="+range);if(root.isConnected)panelChart(root,ds,metric);
}
async function network(){
 const ts=data.targets,t=ts.find(x=>x.id===target)||ts[0];if(!t){main.replaceChildren(h("h1",{},"网络质量"),h("p",{class:"empty panel"},"当前没有可见的探测目标。"));return;}
 const ns=data.nodes.filter(n=>t.node_ids.includes(n.id));const n=ns.find(x=>x.id===source)||ns[0];
 const chart=h("div",{class:"chart"}),loss=h("div",{class:"chart"});
 main.replaceChildren(h("div",{class:"page-header"},h("div",{},h("h1",{},"网络质量"),h("p",{},t.region+" · TCPing · "+t.interval_seconds+" 秒一轮"))),h("div",{class:"front-controls control-row"},
 pick("探测目标",ts.map(x=>[x.id,x.region+" · "+x.name]),t.id,id=>target=id),pick("来源节点",ns.map(x=>[x.id,x.name]),n.id,id=>source=id),ranges(data.probe_days)),
 h("div",{class:"chart-grid"},h("section",{class:"panel"},h("div",{class:"panel-header"},h("h2",{},"延迟与抖动")),chart),h("section",{class:"panel"},h("div",{class:"panel-header"},h("h2",{},"连接失败率")),loss)),
 table(["来源节点","状态","平均延迟","成功率","最近检测"],ns.map(x=>{const p=data.probes.find(p=>p.node_id===x.id&&p.target_id===t.id);return h("tr",{},cell(x.name),cell(!p?"待采样":data.now_ms-p.at_ms>Math.max(180,t.interval_seconds*3)*1000?"已过期":p.ok===p.sent?"正常":p.ok?"部分失败":"失败"),cell(p?.mean_ms!=null?num(p.mean_ms)+" ms":"—"),cell(p?pct(p.ok/p.sent*100):"—"),cell(stamp(p?.at_ms)));})));
 const ds=await fetchJSON("/api/status/targets/"+t.id+"/history?node="+n.id+"&hours="+range);if(chart.isConnected){panelChart(chart,ds,"probe");panelChart(loss,ds,"loss");}
}
function render(){if(!data)return;clearCharts();const [v,id]=location.hash.slice(1).split("/");const page=v==="network"?"network":"home";
 document.querySelectorAll("[data-view]").forEach(x=>x.setAttribute("aria-current",x.dataset.view===page?"page":"false"));
 Promise.resolve(v==="node"?detail(id):page==="network"?network():home()).catch(e=>main.replaceChildren(h("p",{class:"empty error"},e.message)));}
let refreshing=false;async function refresh(){if(refreshing)return;refreshing=true;try{data=await fetchJSON("/api/status");render()}catch(e){if(!data)main.replaceChildren(h("p",{class:"empty error"},e.message))}finally{refreshing=false}}
fetchJSON("/assets/land.json").then(v=>{land=v;if(data)render()}).catch(()=>{});
window.addEventListener("hashchange",render);setInterval(()=>{if(!document.hidden&&!modal.open&&document.activeElement?.tagName!=="SELECT")refresh()},15000);refresh();
