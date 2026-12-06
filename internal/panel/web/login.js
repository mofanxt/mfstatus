import {icon} from "./monitor.js";
for(const e of document.querySelectorAll("[data-icon]"))e.prepend(icon(e.dataset.icon));
const input=document.querySelector("#current-password"),toggle=document.querySelector("#password-visibility");
toggle.hidden=false;toggle.onclick=()=>{const show=input.type==="password";input.type=show?"text":"password";toggle.setAttribute("aria-pressed",String(show));toggle.setAttribute("aria-label",show?"隐藏密码":"显示密码")};
// 提交仍使用浏览器原生表单，让密码管理器识别成功登录。
document.querySelector("#sign-in-form").addEventListener("submit",()=>{input.type="password"});
