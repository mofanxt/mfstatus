import {h} from "./forms.js";
import {icon} from "./monitor.js";

const byID = id => document.getElementById(id);
for (const el of document.querySelectorAll("[data-icon]")) el.prepend(icon(el.dataset.icon));
byID("retest").addEventListener("click", () => location.reload());

function row(id, name, value) {
  byID(id).append(h("div", {}, h("dt", {}, name), h("dd", {}, value || "未提供")));
}
function optional(read) {
  try { return read(); } catch { return null; }
}

// 用浏览器本身的字体绘制，标准图标只做视觉对照，不参与颜色计算。
function countColors(emoji) {
  const canvas = h("canvas", {width:160, height:128});
  const ctx = canvas.getContext("2d");
  ctx.font = '80px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif';
  ctx.fillText(emoji, 12, 92);
  const pixels = ctx.getImageData(0, 0, 160, 128).data;
  let red = 0, blue = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] < 100) continue;
    const diff = pixels[i] - pixels[i + 2];
    if (diff > 60) red++;
    if (diff < -60) blue++;
  }
  return [h("span", {}, "红 " + red), h("span", {}, "蓝 " + blue)];
}

async function localChecks() {
  const date = new Intl.DateTimeFormat().resolvedOptions();
  const number = new Intl.NumberFormat().resolvedOptions();
  const now = new Date(), minutes = -now.getTimezoneOffset();
  const pad = n => String(n).padStart(2, "0");
  byID("language").textContent = navigator.language || "未提供";
  byID("language-name").textContent = optional(() => new Intl.DisplayNames("zh-CN", {type:"language"}).of(navigator.language)) || "navigator.language";
  byID("zone").textContent = date.timeZone || "未提供";
  byID("offset").textContent = "UTC" + (minutes < 0 ? "−" : "+") + pad(Math.floor(Math.abs(minutes)/60)) + ":" + pad(Math.abs(minutes)%60);
  row("formats", "语言优先顺序", navigator.languages?.join(" / "));
  row("formats", "日期 / 数字 / 排序", [date.locale, number.locale, new Intl.Collator().resolvedOptions().locale].join(" / "));
  row("formats", "日期区域代码", optional(() => new Intl.Locale(date.locale).region));
  row("formats", "日历 / 数字系统", date.calendar + " / " + number.numberingSystem);
  row("formats", "本机日期与时间", now.toLocaleString());
  row("formats", "数字示例", (1234567.89).toLocaleString());
  for (const [code, name, emoji] of [["tw","台湾","🇹🇼"],["jp","日本","🇯🇵"]]) {
    byID("flags").append(h("tr", {}, h("td", {}, name), h("td", {}, emoji),
      h("td", {}, h("img", {src:"/assets/flags/" + code + ".svg", alt:name + "旗帜参考图"})),
      h("td", {}, optional(() => countColors(emoji)) || "无法读取")));
  }
  // 查询本站权限状态，不调用浏览器的坐标定位接口。
  let state;
  try { state = (await navigator.permissions.query({name:"geolocation"})).state; } catch {}
  row("formats", "本站定位权限", {prompt:"需询问", granted:"已允许", denied:"已阻止"}[state]);
}

// 反向代理可能只传递边缘节点地址。仅在本站经 Cloudflare 且本地库无结果时补查。
async function edgeRegion(signal) {
  try {
    const response = await fetch("/cdn-cgi/trace", {signal, credentials:"omit", cache:"no-store", redirect:"error"});
    if (!response.ok || !response.headers.get("content-type")?.startsWith("text/plain")) return;
    const code = (await response.text()).match(/^loc=([A-Z]{2})$/m)?.[1];
    if (code && code !== "XX" && code !== "ZZ") return code;
  } catch { /* 边缘查询不可用时保留本机与请求头读数。 */ }
}

async function requestChecks() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch("/api/region", {cache:"no-store", credentials:"omit", signal:controller.signal});
    if (!response.ok) throw Error();
    const data = await response.json();
    let code = data.country;
    if (!code && response.headers.has("cf-ray")) {
      code = await edgeRegion(controller.signal);
      if (code) byID("source").textContent = "由本站 Cloudflare 边缘节点估算";
    }
    const name = optional(() => new Intl.DisplayNames("zh-CN", {type:"region"}).of(code));
    byID("country").textContent = code ? (name ? name + " · " + code : code) : "未知地区";
    row("headers", "复测请求 · Accept-Language", data.language);
    row("headers", "Sec-CH-UA-Platform", data.platform);
    row("headers", "Sec-CH-UA-Platform-Version", data.platform_version);
    row("headers", "Sec-CH-UA-Model", data.model === '""' ? "空字符串" : data.model);
  } catch {
    byID("country").textContent = "暂不可用";
    throw Error("请求头读取失败");
  } finally {
    clearTimeout(timer);
  }
}

Promise.allSettled([localChecks(), requestChecks()]).then(([local, remote]) => {
  byID("progress").textContent = local.status === "rejected" ? "部分浏览器功能不可用" :
    remote.status === "rejected" ? "无法读取本站请求信息，请重新检测" :
    "检测完成 · " + new Date().toLocaleTimeString();
});
