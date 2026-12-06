import {icon} from "./monitor.js";
for(const e of document.querySelectorAll("[data-icon]"))e.prepend(icon(e.dataset.icon));
const input=document.querySelector("#current-password"),toggle=document.querySelector("#password-visibility");
toggle.hidden=false;toggle.onclick=()=>{const show=input.type==="password";input.type=show?"text":"password";toggle.setAttribute("aria-pressed",String(show));toggle.setAttribute("aria-label",show?"隐藏密码":"显示密码")};
// 显示密码后也以原生密码表单提交，由浏览器识别保存和自动填充。
input.form.addEventListener("submit",()=>{if(input.type!=="password")input.type="password"});
