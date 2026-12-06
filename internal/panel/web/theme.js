import {icon} from "./monitor.js";
import {h,btn} from "./forms.js";
const key="mfstatus.appearance",m=matchMedia("(prefers-color-scheme: light)");
function saved(){try{return localStorage.getItem(key)||"system"}catch{return "system"}}
let active=saved();if(!["dark","light","system"].includes(active))active="system";
function apply(){document.documentElement.dataset.theme=active==="system"?(m.matches?"light":"dark"):active;document.documentElement.style.colorScheme=document.documentElement.dataset.theme;window.dispatchEvent(new Event("mf-theme"))}
apply();m.addEventListener("change",()=>{if(active==="system")apply()});
for(const slot of document.querySelectorAll("[data-theme-picker]")){
 const container=h("details",{class:"theme-picker"}),summary=h("summary",{"aria-label":"界面主题"},icon("screen"),h("span",{},"主题"),icon("chevron"));
 const options=[["light","日间模式","sun"],["dark","夜间模式","moon"],["system","系统适配","screen"]];
 const choices=options.map(([id,label,k])=>btn([icon(k),label],()=>{active=id;try{localStorage.setItem(key,id)}catch{}container.open=false;update();apply();summary.focus()},"",{"aria-pressed":String(id===active)}));
 function update(){choices.forEach((el,i)=>el.setAttribute("aria-pressed",String(options[i][0]===active)))}
 container.append(summary,h("div",{class:"theme-menu"},choices));slot.replaceChildren(container);
 document.addEventListener("pointerdown",e=>{if(!container.contains(e.target))container.open=false});
 container.addEventListener("keydown",e=>{if(e.key==="Escape"){container.open=false;summary.focus()}});
}
