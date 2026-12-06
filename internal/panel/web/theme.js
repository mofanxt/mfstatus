import {icon} from "./monitor.js";
const key="mfstatus.appearance",m=matchMedia("(prefers-color-scheme: light)");
function saved(){try{return localStorage.getItem(key)||"dark"}catch{return "dark"}}
function apply(value){document.documentElement.dataset.theme=value==="system"?(m.matches?"light":"dark"):value;document.documentElement.style.colorScheme=document.documentElement.dataset.theme;window.dispatchEvent(new Event("mf-theme"));}
let active=saved();if(!["dark","light","system"].includes(active))active="dark";apply(active);
m.addEventListener("change",()=>{if(active==="system")apply(active)});
for(const slot of document.querySelectorAll("[data-theme-picker]")){
 const label=document.createElement("label"),sel=document.createElement("select");label.className="theme-choice";label.append(icon("screen"));sel.setAttribute("aria-label","界面主题");
 for(const [v,n] of [["dark","深色主题"],["light","浅色主题"],["system","跟随系统"]])sel.add(new Option(n,v));sel.value=active;
 sel.onchange=()=>{active=sel.value;try{localStorage.setItem(key,active)}catch{}apply(active)};label.append(sel);slot.replaceChildren(label);
}
