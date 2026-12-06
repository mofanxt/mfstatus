import {icon} from "./monitor.js";
for(const e of document.querySelectorAll("[data-icon]"))e.prepend(icon(e.dataset.icon));
const input=document.querySelector("#current-password"),toggle=document.querySelector("#password-visibility");
toggle.hidden=false;toggle.onclick=()=>{const show=input.type==="password";input.type=show?"text":"password";toggle.setAttribute("aria-pressed",String(show));toggle.setAttribute("aria-label",show?"隐藏密码":"显示密码")};
const form=document.querySelector("#sign-in-form"),save=document.querySelector("#password-save"),error=document.querySelector("#login-error"),submit=form.querySelector("[type=submit]");
const canSave=window.isSecureContext&&window.top===window&&typeof window.PasswordCredential==="function"&&typeof navigator.credentials?.store==="function";
document.querySelector("#password-save-choice").hidden=!canSave;
save.onchange=()=>{document.querySelector("#password-save-help").hidden=!save.checked};
let busy=false;
form.addEventListener("submit",async e=>{
  input.type="password";
  if(busy){e.preventDefault();return}
  // 常规登录沿用原生表单。仅在用户勾选且服务端确认登录后，请浏览器保存。
  if(!canSave||!save.checked)return;
  e.preventDefault();busy=true;submit.disabled=true;error.hidden=true;
  const fields=new URLSearchParams(new FormData(form));
  try{
    const r=await fetch(form.action,{method:"POST",body:fields,credentials:"same-origin",headers:{Accept:"application/json"}});
    const result=await r.json();
    if(!r.ok){error.textContent=result.error||"登录未成功，请重试。";error.hidden=false;input.focus();return}
    try{await navigator.credentials.store(new PasswordCredential({id:fields.get("username"),password:fields.get("password")}))}catch{/* 密码管理器被禁用或取消时，登录会话依然有效。 */}
    input.value="";location.replace(result.next);
  }catch{error.textContent="无法取得登录结果，请重试。";error.hidden=false}
  finally{fields.delete("password");busy=false;submit.disabled=false}
});
