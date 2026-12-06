// 当前状态使用最近一轮，历史分桶仍按其真实成功数与尝试数计算。
export function nodeStatus(n){
 if(n.enabled===false)return "停用";
 if(!n.last_seen_ms)return "待接入";
 return n.online?"在线":"离线";
}
const make=(label,style,live=false)=>({label,style,live});
export function probeStatus(n,target,p,now){
 if(target.enabled===false||n.enabled===false)return make("停用","");
 if(!n.last_seen_ms)return make("待接入","pending");
 if(!n.online)return make("节点离线","offline");
 if(!p)return make("待采样","pending");
 if(now-p.at_ms>p.fresh_for_ms)return make("数据过期","warning");
 if(p.ok===0)return make("不可用","offline",true);
 if(p.ok<p.sent)return make("部分失败","warning",true);
 if(p.mean_ms>=200)return make("高延迟",p.mean_ms>=400?"offline":"warning",true);
 return make("正常","online",true);
}
export function targetStatus(target,states){
 if(target.enabled===false)return make("停用","");
 if(!states.length)return make("未分配","pending");
 const current=states.filter(s=>s.live);
 if(!current.length){
   if(states.every(s=>s.label===states[0].label))return states[0];
   return make("无当前数据","warning");
 }
 if(current.every(s=>s.label==="不可用"))return current[0];
 if(current.some(s=>s.label==="不可用"||s.label==="部分失败"))return make("部分失败","warning",true);
 if(current.some(s=>s.label==="高延迟"))return current.find(s=>s.label==="高延迟");
 if(current.length<states.length)return make("部分无数据","warning",true);
 return current[0];
}
export function latencyText(q,format,fallback="暂无"){
 return Number.isFinite(q.latency)?format(q.latency):q.sent&&q.ok===0?"不可用":fallback;
}

export function probeCounts(states){
 const counts=new Map();for(const s of states)counts.set(s.label,(counts.get(s.label)||0)+1);
 return [...counts].map(([k,v])=>k+" "+v).join("，");
}
