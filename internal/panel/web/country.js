const names=new Intl.DisplayNames(["zh-CN"],{type:"region"});
export const region=k=>/^[A-Z]{2}$/.test(k||"")?names.of(k):"未知地区";
export function flag(k){
  if(!/^[A-Z]{2}$/.test(k||""))return "";
  const icon=document.createElement("img");
  icon.className="region-flag";icon.alt=region(k);icon.title=region(k);
  icon.src="/assets/flags/"+k.toLowerCase()+".svg";
  icon.addEventListener("error",()=>icon.replaceWith(document.createTextNode(k)),{once:true});
  return icon;
}
