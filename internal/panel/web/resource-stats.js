import {h} from "./forms.js";

export const groups=[["cpu","CPU"],["bandwidth","网络带宽"],["memory","内存"],["swap","Swap"],["storage","磁盘使用率"],["disk_io","磁盘读写"],["load","系统负载"],["tcp","TCP 连接数"],["temperature","温度"]];
const fieldGroup={cpu:"cpu",rx_bps:"bandwidth",tx_bps:"bandwidth",mem:"memory",swap:"swap",disk_percent:"storage",root_percent:"storage",disk_read_bps:"disk_io",disk_write_bps:"disk_io",load1:"load",load5:"load",load15:"load",tcp:"tcp",tcp_established:"tcp",temp_c:"temperature"};
const modes=[["peak","峰值"],["average","平均"]];
export const choice=(policy,group)=>policy?.[group]??{peak:true,average:true};
export function readings(s,key,policy){
 const enabled=choice(policy,fieldGroup[key]);
 if(!enabled.peak&&!enabled.average)return [];
 if(s && s.stats_version!==1 && key!=="cpu")return [["legacy","旧采样",s[key]]];
 const v=key==="cpu"?{peak:s?.cpu_peak,average:s?.cpu_avg}:s?.stats?.[key];
 const wanted=modes.filter(([mode])=>enabled[mode]);
 // 旧 CPU 样本只有一种口径。切换配置但新值尚未到达时，已开启的字段显示缺测。
 const available=s&&s.stats_version!==1?wanted.filter(([mode])=>Number.isFinite(v?.[mode])):wanted;
 return (available.length?available:wanted).map(([mode,name])=>[mode,name,v?.[mode]]);

}
export function primary(s,key,policy){return readings(s,key,policy).map(x=>x[2]).find(Number.isFinite)??null}
// 首页小卡片仅使用真实峰值。平均值、旧版单次采样和缺测均不会代替峰值。
export function peakRows(s,key,policy){
 if(!choice(policy,fieldGroup[key]).peak)return [];
 return [["peak","峰值",key==="cpu"?s?.cpu_peak:s?.stats_version===1?s.stats?.[key]?.peak:null]];
}
export function homePeakTotal(nodes,key,highest=false){
 if(nodes.length&&!nodes.some(n=>choice(n.aggregations,fieldGroup[key]).peak))return [];
 const values=nodes.filter(n=>n.online&&n.sample_fresh).flatMap(n=>peakRows(n.latest,key,n.aggregations)).map(r=>r[2]).filter(Number.isFinite);
 return [["peak","峰值",values.length?(highest?Math.max(...values):values.reduce((a,b)=>a+b,0)):nodes.length?null:0]];
}
export function readingRows(rows,format,empty="未启用"){
 return h("span",{class:"window-readings"},rows.length?rows.map(([mode,name,v])=>h("span",{"data-stat":mode},h("small",{},name),h("strong",{},Number.isFinite(v)?format(v):"—"))):h("small",{class:"stat-off"},empty));
}
export const pair=(s,key,format,policy)=>readingRows(readings(s,key,policy),format);
export function totalRows(nodes,key,mean=false){
 const source=nodes.filter(n=>n.online!==false&&n.sample_fresh!==false).flatMap(n=>readings(n.latest,key,n.aggregations)),rows=[];
 for(const [mode,name] of [...modes,["legacy","旧采样"]]){
  const values=source.filter(x=>x[0]===mode&&Number.isFinite(x[2])).map(x=>x[2]);
  if(values.length)rows.push([mode,name,values.reduce((a,b)=>a+b,0)/(mean?values.length:1)]);
 }
 return rows.length?rows:[["missing","读数",nodes.length?null:0]];
}

// 历史始终按当时已上报的字段绘制。后来更改配置不会隐藏既有曲线。
export function resourceChart(dataset,keys){
 const points=dataset.points.map(p=>({at_ms:p.at_ms})),series=[];
 for(const [key,label,color] of keys){
  const add=(field,text,kind,get)=>{
   let seen=false;
   dataset.points.forEach((p,i)=>{const v=get(p);if(Number.isFinite(v)){points[i][field]=v;seen=true}});
   if(seen)series.push({key:field,label:text,color,fill:kind==="peak",dash:kind==="average"?[5,3]:kind==="legacy"?[2,3]:null});
  };
  if(key==="cpu_peak"||key==="cpu_avg"){add(key,label,key==="cpu_peak"?"peak":"average",p=>p[key]);continue}
  add(key+"_peak",label+" 峰值","peak",p=>p.stats?.[key]?.peak);
  add(key+"_avg",label+" 平均","average",p=>p.stats?.[key]?.average);
  add(key,label+" 旧采样","legacy",p=>p.stats_version!==1?p[key]:null);
 }
 return [{...dataset,points},series];
}

export function aggregationFields(policy,batch=false){
 const rows=groups.map(([key,label])=>{
  const flags=choice(policy,key);
  const checkbox=(mode,text)=>h("label",{},h("input",{type:"checkbox",name:"stat_"+key+"_"+mode,checked:flags[mode],disabled:batch,"aria-label":label+" "+text}),text);
  const peak=checkbox("peak","峰值"),average=checkbox("average","平均值");
  const apply=batch?h("label",{},h("input",{type:"checkbox",name:"apply_"+key,"aria-label":"修改 "+label,onchange:e=>{peak.firstChild.disabled=average.firstChild.disabled=!e.target.checked}}),label):h("span",{},label);
  return h("div",{class:"stat-choice"},apply,peak,average);
 });
 return h("fieldset",{class:"stat-settings"},h("legend",{},"每个上报窗口的指标"),h("p",{class:"note"},batch?"勾选要修改的指标组。其余节点设置保持原值。":"每组可分别上报峰值和平均值。两项都取消会停止上报该组的窗口统计，已存历史保留。"),rows);
}
export const aggregationValues=(form,batch=false)=>Object.fromEntries(groups.filter(([key])=>!batch||form.has("apply_"+key)).map(([key])=>[key,{peak:form.has("stat_"+key+"_peak"),average:form.has("stat_"+key+"_average")}]));
