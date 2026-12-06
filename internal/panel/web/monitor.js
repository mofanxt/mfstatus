import {h} from "./forms.js";

// 所有符号采用相同的描边、尺寸和可访问名称，浏览器无需额外图标字体。
const paths={
 moon:"M20 15.5A8 8 0 0 1 9 4a8.5 8.5 0 1 0 11 11.5",
 play:"M7 4l13 8-13 8z",pause:"M8 4v16 M16 4v16",globe:"M12 2a10 10 0 1 0 .01 0 M2 12h20 M12 2c6 5 6 15 0 20-6-5-6-15 0-20",
 user:"M12 2a10 10 0 1 0 .01 0 M8.5 9a3.5 3.5 0 1 0 7 0 3.5 3.5 0 0 0-7 0 M5.5 18c2-5 11-5 13 0",eye:"M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12 M9 12a3 3 0 1 0 .01 0",lock:"M5 10h14v11H5z M8 10V6a4 4 0 0 1 8 0v4",
 copy:"M8 8h12v13H8z M16 5V3H3v14h2",home:"M3 10 12 3l9 7 M5 9v11h5v-6h4v6h5V9",pulse:"M2 12h5l3-8 4 16 3-8h5",screen:"M3 4h18v13H3z M8 21h8 M12 17v4",
 gear:"M5 7 9 4h6l4 3 2 5-2 5-4 3H9l-4-3-2-5z M12 9a3 3 0 1 0 .01 0",exit:"M9 3H4v18h5 M9 12h12 M17 8l4 4-4 4",
 server:"M3 4h18v6H3z M3 14h18v6H3z M6 7h1 M6 17h1",circle:"M12 3a9 9 0 1 0 .01 0 M8 12l3 3 5-6",
 off:"M12 3a9 9 0 1 0 .01 0 M9 9l6 6 M15 9l-6 6",gauge:"M3 17a9 9 0 1 1 18 0l-2 3H5z M12 14l5-5",
 cpu:"M6 6h12v12H6z M9 2v4 M15 2v4 M9 18v4 M15 18v4 M2 9h4 M2 15h4 M18 9h4 M18 15h4 M9 9h6v6H9z",
 mem:"M2 7h20v9H2z M5 16v3 M9 16v3 M15 16v3 M19 16v3 M5 10v3 M9 10v3 M15 10v3 M19 10v3",disk:"M3 6c0-4 18-4 18 0s-18 4-18 0z M3 6v6c0 4 18 4 18 0V6 M3 12v6c0 4 18 4 18 0v-6",
 swap:"M3 8h17 M16 4l4 4-4 4 M21 16H4 M8 12l-4 4 4 4",down:"M12 3v15 M6 12l6 6 6-6",up:"M12 21V6 M6 12l6-6 6 6",
 read:"M4 16H2v-5l4-6h12l4 6v5h-3 M9 15l3 3 3-3 M12 10v8",write:"M4 16H2v-5l4-6h12l4 6v5h-3 M9 14l3-3 3 3 M12 11v8",
 clock:"M12 2a10 10 0 1 0 .01 0 M12 6v6l4 2",loss:"M3 4l18 17 M3 14h4l2-3 M12 6l3 8 2-3h4",net:"M3 6h15l-3-3 M21 18H6l3 3 M18 6l-3 3 M6 18l3-3",
 sort:"M6 3v17l-3-3 M6 20l3-3 M16 21V4l-3 3 M16 4l3 3",group:"M3 6h7l2 2h9v11H3z",
 grid:"M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",list:"M4 4h16v6H4z M4 14h16v6H4z",menu:"M4 12h1 M11.5 12h1 M19 12h1",
 link:"M13 3h8v8 M21 3l-11 11 M10 5H4v15h15v-6",temp:"M9 5a3 3 0 0 1 6 0v9a5 5 0 1 1-6 0z M12 7v10",
 chart:"M4 3v17h17 M7 15l4-6 4 3 5-7",tcp:"M3 4h6v5H3z M15 15h6v5h-6z M6 9v8h9 M15 4h6v5h-6z M12 7h3 M12 7v10",
 left:"M15 5l-7 7 7 7",right:"M9 5l7 7-7 7",chevron:"M6 9l6 6 6-6",filter:"M3 5h18l-7 8v6l-4 2v-8z",search:"M10 3a7 7 0 1 0 .01 0 M15 15l6 6",
 linux:"M3 18l6-12 3 5 3-6 6 13z",debian:"M19 11c0-5-7-8-12-4-5 4-3 12 3 14 M17 11c0-3-4-4-6-2-3 3 0 7 3 6 2-.6 3-2 3-4",
 sun:"M12 7a5 5 0 1 0 .01 0 M12 1v3 M12 20v3 M1 12h3 M20 12h3 M4 4l2 2 M18 18l2 2 M4 20l2-2 M18 6l2-2",
 shield:"M4 5l8-3 8 3v7c0 5-5 8-8 10-3-2-8-5-8-10z M8 12l3 3 5-6",layers:"M3 8l9-5 9 5-9 5z M3 12l9 5 9-5 M3 16l9 5 9-5",refresh:"M20 8a8 8 0 1 0 1 7 M20 3v5h-5",
};
export function icon(key){
 const ns="http://www.w3.org/2000/svg",svg=document.createElementNS(ns,"svg"),p=document.createElementNS(ns,"path");
 svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("class","ui-icon");svg.setAttribute("aria-hidden","true");
 p.setAttribute("d",paths[key]||paths.pulse);svg.append(p);return svg;
}
export const num=(n,i=1)=>Number.isFinite(n)?Number(n.toFixed(i)).toLocaleString("zh-CN"):"—";
export const pct=n=>Number.isFinite(n)?num(n,1)+"%":"—";
export const rate=n=>!Number.isFinite(n)?"—":n>=125e6?num(n*8/1e9,2)+" Gbps":n>=125e3?num(n*8/1e6,2)+" Mbps":num(n*8/1e3,1)+" Kbps";
// 首页读数保留固定精度，数字和单位分开排版；图表轴刻度保持紧凑。
export const readingPercent=(n,d=2)=>Number.isFinite(n)?n.toFixed(d)+"%":"—";
export function readingRate(n){
 if(!Number.isFinite(n))return "—";
 const bits=n*8;
 for(const [scale,u] of [[1e9,"Gbps"],[1e6,"Mbps"],[1e3,"Kbps"],[1,"bps"]])if(bits>=scale||scale===1)return (bits/scale).toFixed(scale===1?0:2)+" "+u;
}
export function percentUnit(n,d){return Number.isFinite(n)?h("span",{class:"measure ratio"},n.toFixed(d),h("small",{},"%")):"—"}
export const bytes=n=>!Number.isFinite(n)?"—":n>=2**40?num(n/2**40,2)+" TiB":n>=2**30?num(n/2**30,2)+" GiB":num(n/2**20,1)+" MiB";
export const diskRate=n=>Number.isFinite(n)?(n>=2**20?num(n/2**20,1)+" MiB/s":num(n/1024,1)+" KiB/s"):"—";
export const duration=n=>!Number.isFinite(n)?"—":n>=86400?Math.floor(n/86400)+" 天":n>=3600?Math.floor(n/3600)+" 小时":Math.max(0,Math.floor(n/60))+" 分钟";
export function unit(value){
 const [digits,u]=String(value).split(" ");return u?h("span",{class:"measure"},digits," ",h("small",{},u)):value;
}
export const resourceSeries={
 cpu:["CPU 使用率","cpu",[["cpu_peak","峰值","blue"],["cpu_avg","平均","violet"]],pct,100],
 mem:["内存与交换分区","mem",[["mem","内存","violet"],["swap","Swap","amber"]],pct,100],
 storage:["硬盘使用率","disk",[["disk_percent","全部硬盘","teal"],["root_percent","主分区","blue"]],pct,100],
 net:["网络带宽","net",[["rx_bps","下载","teal"],["tx_bps","上传","blue"]],rate],
 io:["硬盘读写","read",[["disk_read_bps","读取","teal"],["disk_write_bps","写入","violet"]],diskRate],
 load:["系统负载","gauge",[["load1","1 分钟","blue"],["load5","5 分钟","teal"],["load15","15 分钟","violet"]],num],
 tcp:["TCP 连接","tcp",[["tcp","总连接","blue"],["tcp_established","已建立","teal"]],num],
 temp:["传感器温度","temp",[["temp_c","温度","amber"]],x=>num(x,1)+" °C"],
};
export const networkSeries={
 probe:["延迟与抖动","clock",[["mean_ms","平均延迟","blue"],["max_ms","最高延迟","violet"],["jitter_ms","抖动","teal"]],x=>num(x,1)+" ms"],
 loss:["丢包率","loss",[["loss","TCP 连接失败率","amber"]],pct,100],
};
export function combineProbes(points){
 let sent=0,ok=0,total=0,withLatency=0;
 for(const p of points){sent+=p.sent;ok+=p.ok;if(Number.isFinite(p.mean_ms)){total+=p.mean_ms*p.ok;withLatency+=p.ok}}
 return {sent,ok,latency:withLatency?total/withLatency:null,loss:sent?100*(sent-ok)/sent:null};
}
export function trends(targets,node,now){
 const hour=Math.floor(now/3600000)*3600000,start=hour-23*3600000;
 const rows=Array.from({length:24},(_,i)=>({at:start+i*3600000,sent:0,ok:0,total:0}));
 for(const t of targets)for(const [at,sent,ok,total] of t.trends?.[node]||[]){
  const i=(at-start)/3600000;if(Number.isInteger(i)&&i>=0&&i<24){rows[i].sent+=sent;rows[i].ok+=ok;rows[i].total+=total}
 }
 return rows.map(r=>({...r,latency:r.ok?r.total/r.ok:null,loss:r.sent?100*(r.sent-r.ok)/r.sent:null}));
}
export function level(x,kind){
 if(!Number.isFinite(x))return "unknown";
 const [a,b,c]=kind==="loss"?[0,2,10]:[100,200,400];
 return kind==="loss"?(x<=a?"good":x<=b?"fair":x<c?"warn":"bad"):(x<a?"good":x<b?"fair":x<c?"warn":"bad");
}
export function strip(rows,kind,tz){
 const fmt=new Intl.DateTimeFormat("zh-CN",{timeZone:tz,hour:"2-digit",minute:"2-digit",hour12:false});
 return h("div",{class:"quality-strip",role:"img","aria-label":(kind==="loss"?"丢包率":"延迟")+"最近 24 小时趋势"},rows.map(r=>{
  const x=r[kind],title=fmt.format(r.at)+" · "+(Number.isFinite(x)?kind==="loss"?pct(x):num(x,1)+" ms":r.sent?"连接全部失败，暂无延迟":"无采样");
  return h("span",{class:"segment "+(!r.ok&&r.sent&&kind==="latency"?"bad":level(x,kind)),title});
 }));
}
