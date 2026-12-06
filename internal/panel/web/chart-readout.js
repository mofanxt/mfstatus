import {h} from "./forms.js";

let active=null, pinned=null, mouse=null, input="mouse", serial=0;
function dismiss(){
  pinned=null;
  active?.hide();
}
document.addEventListener("pointermove",e=>{if(e.pointerType==="mouse"||e.pointerType==="pen")mouse={x:e.clientX,y:e.clientY}}, {passive:true,capture:true});
document.addEventListener("pointerdown",e=>{
  input=e.pointerType;
  if(input==="touch")mouse=null;
  if(!active?.contains(e.target))dismiss();
},{passive:true,capture:true});
document.addEventListener("keydown",()=>{input="keyboard";mouse=null},{capture:true});
document.addEventListener("focusin",e=>{if(active&&!active.contains(e.target))dismiss()});
document.addEventListener("pointerout",e=>{if(!e.relatedTarget&&e.pointerType!=="touch"){mouse=null;if(!pinned)dismiss()}});
window.addEventListener("blur",()=>{mouse=null;dismiss()});
window.addEventListener("hashchange",()=>{mouse=null;dismiss()});

// 历史接口和跨节点汇总都按采样时间递增排列。
function nearest(points,at){
  let lo=0,hi=points.length;
  while(lo<hi){const i=(lo+hi)>>>1;if(points[i].at_ms<at)lo=i+1;else hi=i}
  if(lo===0)return 0;
  if(lo===points.length)return lo-1;
  return at-points[lo-1].at_ms<=points[lo].at_ms-at?lo-1:lo;
}
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(v,Math.max(lo,hi)));

export function chartReadout(root,canvas,data,series,colors,format,options){
  const points=data.points,range=Math.max(1,data.to_ms-data.from_ms),step=Math.max(1,data.step_ms);
  const title=canvas.getAttribute("aria-label");
  const key=JSON.stringify([location.pathname,location.hash,options.source||"",title,Math.round(range/3600000),series.map(s=>s.key)]);
  const stamp=new Intl.DateTimeFormat("zh-CN",{timeZone:options.timezone,month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});
  const time=h("time"),note=h("p",{class:"chart-tip-note",hidden:true});
  const rows=series.map(s=>{
    const swatch=h("span",{class:"swatch","aria-hidden":true}),dd=h("dd");
    swatch.style.backgroundColor=colors[s.color];
    return {s,dd,node:h("div",{class:"chart-tip-row","data-key":s.key},h("dt",{},swatch,s.label),dd)};
  });
  // 每条曲线拥有独立的文本节点。原生 DOM 方法会将整组元素当成一个字符串。
  const list=h("dl",{},...rows.map(r=>r.node));
  const tip=h("div",{class:"chart-tip",role:"tooltip",id:"chart-tip-"+ ++serial,hidden:true},time,list,note);
  const line=h("div",{class:"chart-cursor","aria-hidden":true,hidden:true});
  const dock=h("div",{class:"chart-tip-dock",hidden:true});
  root.append(line,tip);root.after(dock);
  canvas.tabIndex=0;
  canvas.setAttribute("aria-keyshortcuts","ArrowLeft ArrowRight Home End Escape");
  let area=null,index=-1,shownAt=null,disposed=false,touchStart=null,restoring=false;
  const owner={canvas,contains:el=>el===canvas||tip.contains(el),hide:()=>{
    line.hidden=true;tip.hidden=true;dock.hidden=true;shownAt=null;index=-1;
    canvas.removeAttribute("aria-describedby");if(active===owner)active=null;
  }};
  const x=at=>area.left+(at-data.from_ms)/range*(area.right-area.left);
  const timeAt=px=>data.from_ms+range*(px-area.left)/(area.right-area.left);
  function show(i,at,mode,force=false){
    if(disposed||!area||!points.length)return;
    if(active!==owner){active?.hide();active=owner}
    if(mode!=="mouse")pinned={key,at,mode,gap:i<0};else pinned=null;
    if(!force&&index===i&&shownAt===at&&!tip.hidden)return;
    index=i;shownAt=at;const point=i<0?null:points[i];
    time.dateTime=new Date(at).toISOString();time.textContent=stamp.format(at);
    tip.dataset.kind=point?"sample":"gap";
    list.hidden=!point;
    for(const r of rows)r.dd.textContent=point&&Number.isFinite(point[r.s.key])?format(point[r.s.key]):"—";
    const allMissing=point&&rows.every(r=>!Number.isFinite(point[r.s.key]));
    const failed=point?rows.filter(r=>point.failed_keys?.includes(r.s.key)).map(r=>r.s.label):[];
    const message=!point?"该时刻附近没有采样":point.sent>0&&point.ok===0?"本轮连接全部失败，没有延迟读数":failed.length?failed.join("、")+" 连接全部失败":allMissing?"该次上报缺少这些指标":point.sent>0&&point.ok<point.sent?"部分失败，成功 "+point.ok+" / "+point.sent+" 次":point.mean_ms>=200?"高延迟（本轮平均 ≥200 ms）":"";
    note.hidden=!message;note.textContent=message;
    tip.classList.toggle("tip-columns",!!point&&rows.length>5&&area.width>=300);
    tip.hidden=false;line.hidden=false;canvas.setAttribute("aria-describedby",tip.id);
    const px=clamp(x(at),area.left,area.right);
    line.style.left=px+"px";line.style.top=area.top+"px";line.style.height=area.bottom-area.top+"px";
    if(tip.parentElement!==root)root.append(tip);
    dock.hidden=true;
    const width=tip.offsetWidth,height=tip.offsetHeight;
    if(height>area.height-8){
      // 多节点对比的读数放不下时，在图下完整展示，保持纵向滚动可用。
      dock.append(tip);dock.hidden=false;
    }else{
      tip.style.left=clamp(px+9+width<=area.width-4?px+9:px-width-9,4,area.width-width-4)+"px";
      tip.style.top=clamp(area.top+3,4,area.height-height-4)+"px";
    }
  }
  function locate(clientX,clientY,mode){
    if(!area||!root.isConnected)return;
    const r=canvas.getBoundingClientRect();
    if(!r.width||!r.height)return;
    const px=(clientX-r.left)*area.width/r.width,py=(clientY-r.top)*area.height/r.height;
    if(px<area.left||px>area.right||py<area.top||py>area.bottom){if(active===owner)dismiss();return}
    const at=timeAt(px),i=nearest(points,at);
    // 允许一个采样周期的偏差。断档中不使用距离很远的历史点冒充读数。
    if(Math.abs(points[i].at_ms-at)<=step*1.2)show(i,points[i].at_ms,mode);
    else show(-1,Math.round(at/1000)*1000,mode);
  }
  function resize(next){
    area=next;if(!area)return;
    if(pinned?.key===key){
      const {at,mode,gap}=pinned,i=nearest(points,at);
      if(at<data.from_ms-step||at>data.to_ms||(!gap&&points[i].at_ms!==at)){dismiss();return}
      if(mode==="keyboard"&&document.activeElement===document.body){restoring=true;canvas.focus({preventScroll:true});restoring=false}
      show(gap?-1:i,at,mode,true);return;
    }
    if(!pinned&&mouse&&document.elementFromPoint(mouse.x,mouse.y)===canvas)locate(mouse.x,mouse.y,"mouse");
    else if(active===owner&&!pinned)owner.hide();
  }
  canvas.addEventListener("pointermove",e=>{if(e.pointerType!=="touch")locate(e.clientX,e.clientY,"mouse")});
  canvas.addEventListener("pointerleave",e=>{if(e.pointerType!=="touch"&&!pinned&&active===owner)owner.hide()});
  canvas.addEventListener("pointerdown",e=>{if(e.pointerType==="touch")touchStart=[e.pointerId,e.clientX,e.clientY]});
  canvas.addEventListener("pointercancel",()=>{touchStart=null});
  canvas.addEventListener("pointerup",e=>{
    if(e.pointerType==="touch"&&touchStart?.[0]===e.pointerId&&Math.hypot(e.clientX-touchStart[1],e.clientY-touchStart[2])<10)locate(e.clientX,e.clientY,"touch");
    touchStart=null;
  });
  canvas.addEventListener("focus",()=>{if(!disposed&&!restoring&&input==="keyboard")show(points.length-1,points.at(-1).at_ms,"keyboard")});
  canvas.addEventListener("blur",()=>{if(!disposed&&active===owner&&pinned?.mode==="keyboard")dismiss()});
  canvas.addEventListener("keydown",e=>{
    if(e.key==="Escape"){dismiss();return}
    if(!["Home","End","ArrowLeft","ArrowRight"].includes(e.key))return;
    e.preventDefault();
    const i=e.key==="Home"?0:e.key==="End"?points.length-1:clamp((index<0?points.length-1:index)+(e.key==="ArrowLeft"?-1:1),0,points.length-1);
    show(i,points[i].at_ms,"keyboard");
  });
  return {resize,dispose(){disposed=true;owner.hide();dock.remove();tip.remove();line.remove()}};
}
