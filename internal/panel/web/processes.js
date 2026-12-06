import {h,btn,table,cell} from "./forms.js";
import {icon,num} from "./monitor.js";

const modes=new Map();
const states={R:"运行",S:"睡眠",D:"等待 I/O",T:"停止",t:"暂停",Z:"僵尸",I:"空闲",X:"结束",P:"暂停"};
const cpu=n=>Number.isFinite(n)?num(n,2)+"%":"—";
function size(n){
  if(!Number.isFinite(n))return "—";
  for(const [factor,label] of [[2**40,"TiB"],[2**30,"GiB"],[2**20,"MiB"],[1024,"KiB"],[1,"B"]])if(n>=factor||factor===1)return num(n/factor,factor===1?0:2)+" "+label;
}
export function processPanel(id,get,timezone){
  const mode=modes.get(id)||{metric:"cpu",kind:"avg"};
  const actions=h("div",{class:"process-controls"}),body=h("div",{class:"process-body"},h("p",{class:"empty",role:"status"},"正在读取进程排行…"));
  const root=h("section",{class:"panel process-panel","data-section":"processes"},h("div",{class:"panel-header"},h("h2",{},icon("cpu"),"Top 5 进程"),actions),body);
  let node=null;
  function draw(){
    actions.replaceChildren(...[["metric",[["cpu","CPU"],["rss","内存"]]],["kind",[["peak","峰值"],["avg","平均值"]]]].map(([key,items])=>
      h("div",{class:"process-selector",role:"group","aria-label":key==="metric"?"进程排序指标":"进程排序统计"},items.map(([v,label])=>btn(label,()=>{
        mode[key]=v;modes.set(id,mode);draw();
        actions.querySelector('[data-choice="'+key+'-'+v+'"]').focus({preventScroll:true});
      },"process-choice",{"aria-pressed":String(mode[key]===v),"data-choice":key+"-"+v})))));
    if(!node)return;
    const sample=node.latest,proc=sample?.processes;
    if(!node.process_sample_seconds){body.replaceChildren(h("p",{class:"empty"},"进程排行采集已关闭，可在节点设置中启用。"));return}
    if(!proc){body.replaceChildren(h("p",{class:"empty"},node.last_seen_ms?"尚未收到进程排行，请等待支持该指标的 Agent 上报。":"节点尚未接入，暂无进程上报。"));return}
    const stamp=new Date(sample.at_ms).toLocaleString("zh-CN",{timeZone:timezone,hour12:false});
    const title=node.sample_fresh?"最近上报":node.online?"采样已过期，最后上报":"节点离线或停用，最后上报";
    const k=mode.metric+"_"+mode.kind;
    const values=proc.rows||[];
    const rows=values.filter(r=>Number.isFinite(r[k])).sort((a,b)=>b[k]-a[k]||a.pid-b.pid||a.start_ticks-b.start_ticks).slice(0,5);
    const value=(r,key,fmt)=>cell(fmt(r[key]),"numeric"+(key===k?" process-active":""));
    const tr=rows.map((r,i)=>h("tr",{"data-pid":r.pid,"data-start":r.start_ticks},cell(i+1),cell(h("span",{class:"process-name"},r.name)),cell(r.pid,"numeric"),
      value(r,"cpu_peak",cpu),value(r,"cpu_avg",cpu),value(r,"rss_peak",size),value(r,"rss_avg",size),cell(r.threads,"numeric"),cell(r.gone?"未再观测":states[r.state]||r.state)));
    body.replaceChildren(h("p",{class:"process-meta"},h("span",{},title+" ",h("time",{datetime:new Date(sample.at_ms).toISOString()},stamp)),h("span",{},"窗口末可读进程 "+proc.visible)),
      table(["排名","进程名","PID","CPU 峰值","CPU 平均","内存峰值","内存平均","线程","状态"],tr,proc.visible||values.length?"该窗口尚无可计算的排序数据。":"本次采样没有可读进程。"),
      h("p",{class:"process-meta"},"最近一次上报窗口内的排行。CPU 按单核计，多线程可超过 100%。内存按常驻内存（RSS）计，仅统计 Agent 可读的进程。"));
  }
  draw();Promise.resolve().then(get).then(result=>{if(root.isConnected){node=result;draw()}}).catch(e=>{if(root.isConnected&&e.name!=="AbortError")body.replaceChildren(h("p",{class:"empty error"},"进程排行读取失败。"))});
  return root;
}
