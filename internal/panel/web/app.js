import {processPanel} from "./processes.js";
import {pair,primary,readingRows,totalRows,resourceChart,choice,aggregationFields,aggregationValues} from "./resource-stats.js";
import {probeStatus,targetStatus,probeCounts} from "./probe-state.js";
import {icon,resourceSeries,combineProbes,bytes as binaryBytes,readingRate} from "./monitor.js";
import {trafficPanel,trafficCell,trafficTotals,trafficBytes,trafficTotal,cycleLabel} from "./traffic.js";
import {region,flag} from "./country.js";
import {h, btn, field, toggle, fieldset, showDialog, table, cell, notice, integer} from "./forms.js";
import {plot, clearCharts} from "./charts.js";

const main = document.querySelector("#main");
const topbar = document.querySelector("#topbar");
const modal = document.querySelector("#modal");
const state = {
  nodes: [], groups: [], traffic: {}, now_ms: 0, timezone: "Asia/Taipei", hours: 1, probeHours: 1,
  group: "", search: "", selected: new Set(), focus: "", probeSource: "", targetSearch: "", targetRegion: "", targetState: "", targetOperator: "", targetSort: "", targetDir: 1, targetPage: 1, targetPageSize: 20, dashboardMetric: "cpu",
};
const percent = n => Number.isFinite(n) ? n.toFixed(n === 0 || n === 100 ? 0 : 1) + "%" : "—";
const fixed = (n, suffix = "") => Number.isFinite(n) ? n.toFixed(1).replace(/\.0$/, "") + suffix : "—";
const decimal = n => Number.isFinite(n) ? new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 0}).format(n) : "—";
const timestamp = at => at > 0 ? new Intl.DateTimeFormat("zh-CN", {
  timeZone: state.timezone, month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
}).format(at) : "从未上报";
const shortTime = at => at > 0 ? new Intl.DateTimeFormat("zh-CN", {
  timeZone: state.timezone, hour: "2-digit", minute: "2-digit", second: "2-digit",
}).format(at) : "—";
const path = (...parts) => "/api/" + parts.map(encodeURIComponent).join("/");
const groupName = n => state.groups.find(g => g.id === n.group_id)?.name || "未分组";
const active = n => n.sample_fresh ? n.latest : null;
const cpuModeText = mode => [mode.peak&&"峰值",mode.average&&"平均值"].filter(Boolean).join("和")||"未启用";
let refreshing = false;
let loggedIn = false;

// 与前台一致：容量使用 GiB 等二进制单位，速率使用 Mbps。
const bytes = binaryBytes;
const rate = readingRate;

async function api(url, method = "GET", data) {
  const response = await fetch(url, {
    method,
    ...(data !== undefined ? {headers: {"Content-Type": "application/json"}, body: JSON.stringify(data)} : {}),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    if (response.status === 401 && url !== "/api/session") loginView("会话已过期，请重新登录。");
    throw new Error(body?.error || "请求失败（" + response.status + "）");
  }
  return body;
}

function loginView() {
  loggedIn = false;
  clearCharts();
  location.replace("/login?next="+encodeURIComponent(location.pathname+location.hash));
}

function route() {
  const [page, id = ""] = location.hash.slice(1).split("/");
  return [["overview", "nodes", "network", "groups", "sources"].includes(page) ? page : "overview", id];
}

function applyNav(page) {
  document.querySelector("#section-name").textContent=["network","sources"].includes(page)?"网络监控":"监控管理";
  document.querySelector("#crumb").textContent=({overview:"监控总览",nodes:"服务器列表",network:"监控目标",groups:"分组管理",sources:"探测节点"})[page]||"监控总览";
  for (const link of topbar.querySelectorAll("[data-page]")) {
    if (link.dataset.page === page) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
}

async function refresh(quiet = false) {
  if (refreshing || !loggedIn) return;
  refreshing = true;
  try {
    const payload = await api("/api/overview");
    document.querySelector("#admin-connection").hidden=true;
    Object.assign(state, payload);
    const known = new Set(state.nodes.map(n => n.id));
    for (const id of state.selected) if (!known.has(id)) state.selected.delete(id);
    if (!quiet || !modal.open) render();
  } catch (err) {
    if(loggedIn&&state.now_ms){const warn=document.querySelector("#admin-connection");warn.textContent="实时更新暂时失败，显示上次成功读取的数据（"+timestamp(state.now_ms)+"）。";warn.hidden=false}
    if (loggedIn && !quiet) {
      if (!state.now_ms) main.replaceChildren(h("p", {class: "empty error"}, err.message));
      else notice(err.message, true);
    }
  } finally { refreshing = false; }
}

function pageHeader(title, subtitle, actions = [], back = null) {
  return h("header", {class: "page-header"},
    h("div", {}, back, h("h1", {}, title), subtitle ? h("p", {}, subtitle) : null),
    h("div", {class: "actions"}, actions));
}

function panelHeader(title, actions = null, subtitle = null) {
  return h("header", {class: "panel-header"},
    h("div", {class: "subhead"}, h("h2", {}, title), subtitle ? h("small", {class: "note"}, subtitle) : null), actions);
}

function stat(label, value, hint, className = "") {
  return h("div", {class: "stat " + className}, h("dt", {}, label), h("dd", {}, value),
    h("small", {class: "hint", title: hint}, hint));
}

function badge(label, style = "") {
  return h("span", {class: "badge " + style}, h("span", {class: "dot " + style, "aria-hidden": true}), label);
}

function nodeState(n) {
  if (!n.enabled) return badge("停用");
  if (!n.last_seen_ms) return badge("待接入", "pending");
  return n.online ? badge("在线", "online") : badge("离线", "offline");
}

function nodeLink(n) {
  return h("a", {href: "#nodes/" + n.id, class: "node-link"}, flag(n.country_override||n.host.country_code), " ", n.name);
}

function stats(...items) {
  return h("dl", {class: "stats"}, items);
}

function warnings() {
  return state.nodes.flatMap(n => {
    const result = [];
    if (n.enabled && n.last_seen_ms && !n.online) result.push({n, title: "节点离线", text: timestamp(n.last_seen_ms), style: "offline"});
    if(n.online&&!n.sample_fresh)result.push({n,title:"资源采样过期",text:timestamp(n.latest?.at_ms),style:"warning"});
    return result;
  }).sort((a, b) => a.style.localeCompare(b.style));
}

function rangePicker(selected, maxDays, change) {
  const choices = [[1, "1 小时"], [6, "6 小时"], [24, "24 小时"], [168, "7 天"], [720, "30 天"]];
  return h("div", {class: "pills", "aria-label": "历史范围"}, choices.filter(([hours]) => hours <= maxDays * 24).map(([hours, label]) =>
    btn(label, () => change(hours), "pill", {"aria-pressed": String(hours === selected)})));
}

function chartPanel(title, actions, subtitle, className = "") {
  const chart = h("div", {class: "chart"}, h("p", {class: "loading"}, "正在读取曲线…"));
  const root = h("section", {class: "panel chart-panel " + className}, panelHeader(title, actions, subtitle), chart);
  return {root, chart};
}

function chart(root, dataset, series, options = {}) {
  if (root.isConnected) plot(root, dataset, series, {...options, timezone: state.timezone});
}

async function loadTrend(root, node, hours, metric) {
  if (!node) {
    root.replaceChildren(h("p", {class: "empty"}, "添加节点后显示资源曲线"));
    return;
  }
  try {
    const dataset = await api(path("nodes", node.id, "history") + "?hours=" + hours);
    const [label,,keys,format,max] = resourceSeries[metric];
    const [visible,series]=resourceChart(dataset,keys);
    chart(root, visible, series, {max,format,label,source:node.id,empty:metric==="temp"?"所选时段没有温度读数":"所选时段暂无采样"});
  } catch (err) {
    if (root.isConnected) root.replaceChildren(h("p", {class: "empty error"}, err.message));
  }
}

function meter(n, danger = 85) {
  if (!Number.isFinite(n)) return "—";
  return h("span", {class: "inline-metric"}, h("strong", {}, percent(n)),
    h("meter", {value: Math.min(n, 100), min: 0, max: 100, low: danger, high: 100, optimum: 0,
      "aria-label": "使用率 " + percent(n)}));
}

function dashboard() {
  const live = state.nodes.filter(n => n.online);
  const cpu=n=>primary(active(n),"cpu",n.aggregations);
  const peaks=live.filter(n=>Number.isFinite(cpu(n))).sort((a,b)=>cpu(b)-cpu(a));
  const alerts = warnings();
  const focus = state.nodes.find(n => n.id === state.focus) || peaks[0] || state.nodes[0];
  const pick = focus ? h("select", {"aria-label": "资源趋势节点", onchange: event => { state.focus = event.target.value; render(); }},
    state.nodes.map(n => h("option", {value: n.id, selected: n.id === focus.id}, n.name))) : null;
  const metric=state.dashboardMetric;
  const metricPick=h("select",{"aria-label":"资源趋势指标",onchange:e=>{state.dashboardMetric=e.target.value;render()}},Object.entries(resourceSeries).map(([k,[title]])=>h("option",{value:k,selected:k===metric},title)));
  const trend = chartPanel("资源趋势", h("div", {class: "actions"}, pick,metricPick,
    rangePicker(state.hours, state.metric_days, hours => { state.hours = hours; render(); })), focus ? (metric==="cpu"?"CPU · "+cpuModeText(choice(focus.aggregations,"cpu")):resourceSeries[metric][0]) : null);
  const watch=h("section",{class:"panel"});
  function paintWatch(list,loading=false,error=false){
    if(!watch.isConnected)return;
    const label=loading?"检查线路…":error?"线路读取失败":list.length+" 项";
    watch.replaceChildren(panelHeader("需关注",h("span",{class:"note"},label)),h("div",{class:"panel-body"},
      list.length?h("ul",{class:"watch-list"},list.slice(0,6).map(item=>h("li",{},h("a",{href:item.to||"#nodes/"+item.n.id,onclick:()=>{if(item.to)state.probeSource=item.n.id}},
       h("span",{class:"dot "+item.style,"aria-hidden":true}),h("span",{class:"watch-label"},item.n.name,h("small",{},item.title)),h("span",{class:"watch-detail"},item.text))))):
       h("p",{class:"empty compact"},loading?"正在检查最近一轮探测…":error?"暂时无法核对线路状态。":"暂无待处理状态"),
      list.length>6?h("a",{href:"#network",class:"button small"},"查看监控目标"):null));
  }
  const root = [
    pageHeader("监控总览", timestamp(state.now_ms) + " 更新 · " + state.timezone, [btn("＋ 添加节点", () => nodeForm(), "primary")]),
    stats(stat("在线节点", live.length + " / " + state.nodes.length, "按最近一次上报判定", "good"),
      stat("最高 CPU 使用率节点", peaks[0]?pair(peaks[0].latest,"cpu",percent,peaks[0].aggregations):"—", peaks[0]?.name||"当前没有有效采样","peak"),
      stat("当前下载",readingRows(totalRows(state.nodes,"rx_bps"),rate),"在线节点各自窗口的读数之和"),
      stat("当前上传",readingRows(totalRows(state.nodes,"tx_bps"),rate),"在线节点各自窗口的读数之和"),
      trafficStat()),
    h("div", {class: "dashboard-grid"}, trend.root, watch),
    h("section", {class: "panel"}, panelHeader("节点状态", h("a", {href: "#nodes", class: "button"}, "管理节点")),
      nodeTable(state.nodes, false)),
  ];
  main.replaceChildren(root[0], root[1], root[2], root[3]);
  loadTrend(trend.chart, focus, state.hours, metric);
  paintWatch(alerts,true);
  Promise.all([api("/api/targets"),api("/api/probes/latest")]).then(([targets,points])=>{
    if(!watch.isConnected)return;
    const by=new Map(points.map(p=>[p.target_id+"/"+p.node_id,p])),issues=[];
    for(const t of targets.filter(t=>t.enabled))for(const n of state.nodes.filter(n=>n.online&&t.node_ids?.includes(n.id))){
      const p=by.get(t.id+"/"+n.id),s=probeStatus(n,t,p,state.now_ms);
      if(!["不可用","部分失败","高延迟","数据过期"].includes(s.label))continue;
      const text=s.live?(fixed(p.mean_ms," ms")+" · 失败 "+percent(100*(p.sent-p.ok)/p.sent)):"最近探测 "+shortTime(p.at_ms);
      issues.push({n,title:t.name+" · "+s.label,style:s.style,text,to:"#network/"+t.id});
    }
    issues.sort((a,b)=>Number(b.style==="offline")-Number(a.style==="offline"));
    paintWatch([...alerts,...issues]);
  }).catch(()=>paintWatch(alerts,false,true));
}

function withTraffic(nodes){return nodes.map(n=>({...n,traffic:state.traffic?.[n.id]}))}
function trafficStat(){
  const t=trafficTotals(withTraffic(state.nodes));
  return stat("今日流量",trafficBytes(trafficTotal(t.today)),"本月 "+trafficBytes(trafficTotal(t.month))+(t.cycle?" · "+cycleLabel(t.cycle):" · 按各节点重置日"),"traffic");
}

function nodeTable(nodes, manage) {
  const selected = state.selected;
  const headers = [manage ? h("input", {type: "checkbox", "aria-label": "选中当前筛选节点",
    checked: nodes.length > 0 && nodes.every(n => selected.has(n.id)), onchange: e => {
      for (const n of nodes) e.target.checked ? selected.add(n.id) : selected.delete(n.id);
      updateNodeRows();
    }}) : null,
    "节点 / 分组", "状态", "CPU 使用率", "内存", "下载", "上传", "今日流量", "本月流量", manage ? "操作" : "上次上报"].filter(Boolean);
  const rows = nodes.map(n => {
    const value = active(n);
    return h("tr", {},
      manage ? cell(h("input", {type: "checkbox", "aria-label": "选择 " + n.name, checked: selected.has(n.id),
        onchange: e => {
          if (e.target.checked) selected.add(n.id);
          else selected.delete(n.id);
          updateNodeRows();
        }})) : null,
      cell([nodeLink(n), h("small", {}, groupName(n))]),
      cell(nodeState(n)), cell(pair(value,"cpu",percent,n.aggregations),"numeric"),
      cell(pair(value,"mem",percent,n.aggregations)), cell(pair(value,"rx_bps",rate,n.aggregations),"numeric"), cell(pair(value,"tx_bps",rate,n.aggregations),"numeric"),
      cell(trafficCell(state.traffic?.[n.id]?.today),"numeric"),cell(trafficCell(state.traffic?.[n.id]?.month),"numeric"),
      manage ? cell(h("div",{class:"actions"},btn("编辑", () => nodeForm(n), "small"),btn("安装",()=>installDialog(n.id),"small",{disabled:!n.enabled}))) : cell(shortTime(n.last_seen_ms), "numeric"));
  });
  return table(headers, rows, manage && state.nodes.length ? "没有匹配的节点" : "还没有节点。添加节点后即可连接 Agent。");
}

function groupOptions() {
  return [["", "未分组"], ...state.groups.map(g => [String(g.id), g.name])];
}

function nodeList() {
  const group = h("select", {"aria-label": "筛选分组", onchange: event => {
    state.group = event.target.value;
    state.selected.clear();
    updateNodeRows();
  }}, [["", "全部分组"], ["none", "未分组"], ...state.groups.map(g => [String(g.id), g.name])]
    .map(([key, label]) => h("option", {value: key, selected: state.group === key}, label)));
  const field = h("input", {class: "search", type: "search", placeholder: "搜索节点或备注", "aria-label": "搜索节点",
    value: state.search, oninput: event => {
      state.search = event.target.value;
      state.selected.clear();
      updateNodeRows();
    }});
  main.replaceChildren(
    pageHeader("节点", state.nodes.length + " 个节点 · " + state.groups.length + " 个分组",
      [h("a",{href:"#groups",class:"button"},"分组管理"), btn("＋ 添加节点", () => nodeForm(), "primary")]),
    h("section", {class: "panel"}, panelHeader("节点列表", h("div", {id: "batch-actions", class: "actions"})),
      h("div", {class: "toolbar"}, h("div", {class: "filter"}, field, group)),
      h("div", {id: "node-rows"})));
  updateNodeRows();
}

function updateNodeRows() {
  const root = document.querySelector("#node-rows");
  if (!root) return;
  const query = state.search.trim().toLowerCase();
  const rows = state.nodes.filter(n =>
    (!state.group || (state.group === "none" ? n.group_id == null : String(n.group_id) === state.group)) &&
    (!query || [n.name, n.note, n.host.hostname, groupName(n)].some(value => value?.toLowerCase().includes(query))));
  root.replaceChildren(nodeTable(rows, true));
  const count = state.selected.size;
  document.querySelector("#batch-actions").replaceChildren(
    btn(count ? "批量设置（" + count + "）" : "批量设置", batchDialog, "", {disabled: count === 0}));
}

function groupsPage() {
  const rows=state.groups.map(g=>h("tr",{},cell(g.name),cell(state.nodes.filter(n=>n.group_id===g.id).length),cell(h("div",{class:"actions"},
    btn("查看节点",()=>{state.group=String(g.id);state.search="";state.selected.clear();location.hash="nodes"},"small"),
    btn("重命名",()=>groupForm(g),"small"),btn("删除",async()=>{
      if(!confirm("删除分组「"+g.name+"」？所属节点将归入未分组。"))return;
      try{await api(path("groups",g.id),"DELETE");if(state.group===String(g.id))state.group="";await refresh()}catch(err){notice(err.message,true)}
    },"small danger")))));
  main.replaceChildren(pageHeader("分组管理",state.groups.length+" 个分组",[btn("＋ 新建分组",()=>groupForm(),"primary")]),
    h("section",{class:"panel"},panelHeader("节点分组"),table(["分组名称","所属节点","操作"],rows,"暂无分组")));
}

function groupForm(group) {
  showDialog(group ? "重命名分组" : "新建分组", field("分组名称", "name", {value: group?.name, maxlength: 80, required: true}),
    async data => {
      await api(group ? path("groups", group.id) : path("groups"), group ? "PUT" : "POST", {name: data.get("name")});
      await refresh();
      notice("分组已保存");
    });
}

function batchDialog() {
  const ids = Array.from(state.selected);
  showDialog("批量设置 " + ids.length + " 个节点",
    h("div", {}, h("p", {class: "note"}, "留空的字段保持原值。"),
      fieldset("间隔", field("监控上报（秒）", "report", {type: "number", min: 10, max: 3600}),
        field("任务轮询（秒）", "poll", {type: "number", min: 10, max: 3600}),
        ...advanced(null,true)), aggregationFields(null,true)),
    async form => {
      const result = await api("/api/nodes/settings", "PATCH", {ids, report_seconds: integer(form.get("report")), poll_seconds: integer(form.get("poll")),
        ...advancedValues(form),aggregations:aggregationValues(form,true)});
      state.selected.clear();
      await refresh();
      notice("已保存 " + result.updated + " 个节点的设置");
    });
}

const policyFields=[
  ["cpu_sample_seconds","CPU 采集间隔（秒）",1,1,3600],
  ["system_sample_seconds","其他资源采集间隔（秒）",1,1,3600],
  ["process_sample_seconds","进程排行采集间隔（秒，0 关闭）",1,0,3600],
  ["task_batch","每批最多派发的探测任务",20,1,64],
  ["probe_concurrency","最多同时探测的目标",15,1,32],
];
const advanced=(n,batch=false)=>policyFields.map(([key,label,def,min,max])=>field(label,key,{type:"number",min,max,value:batch?"":n?.[key]??def,required:!batch}));
const advancedValues=form=>Object.fromEntries(policyFields.map(([key])=>[key,integer(form.get(key))]));
async function installDialog(id){
  try {
    if(location.protocol!=="https:"){showDialog("一键安装",h("p", {class:"note"},"请通过 HTTPS 管控入口签发安装命令。"));return;}
    const grant=await api(path("nodes",id,"enrollment"),"POST");
    const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
    const cmd=`(set -eu; f=$(mktemp); trap 'rm -f "$f"' EXIT; curl --proto '=https' -fsS ${quote(location.origin+'/install.sh')} -o "$f"; printf '%s\\n' ${quote(grant.grant)} | sh "$f" ${quote(location.origin)} ${quote(id)})`;
    showDialog("一键安装 Rust Agent",[
       h("p",{class:"note"},"在目标 Linux 主机以 root 执行。授权仅限此节点，15 分钟有效。已有相同节点配置可以安全重试。"),
       h("div",{class:"secret-box"},h("code",{},cmd),btn("复制安装命令",async()=>{try{await navigator.clipboard.writeText(cmd);notice("已复制安装命令");}catch{notice("请选中文本复制",true);}})),
       h("p",{class:"note"},"脚本验证下载文件，安装系统服务并设置开机启动。"),
    ]);
  }catch(e){notice(e.message,true);}
}
function nodeForm(n) {
  const content = [
    h("div", {class: "form-grid"}, field("节点名称", "name", {value: n?.name, maxlength: 80, required: true}),
      field("分组", "group_id", {value: n?.group_id ?? ""}, groupOptions()),
      field("默认排序（数字小的在前）","sort_order",{value:n?.sort_order??0,type:"number",min:0,required:true})),
    field("备注", "note", {value: n?.note, maxlength: 500, rows: 2}),
    toggle("启用此节点", "enabled", n?.enabled ?? true),
    fieldset("上报与接口",
      field("监控上报（秒）", "report_seconds", {value: n?.report_seconds ?? 30, type: "number", min: 10, max: 3600, required: true}),
      field("任务轮询（秒）", "poll_seconds", {value: n?.poll_seconds ?? 60, type: "number", min: 10, max: 3600, required: true}),
      field("网速接口（逗号分隔）", "interfaces", {value: n?.interfaces?.join(", ") || "", placeholder: "自动选择默认路由接口"}),
      field("流量重置日（每月几号）", "traffic_reset_day", {value: n?.traffic_reset_day ?? 1, type: "number", min: 1, max: 31, required: true})),
    h("p",{class:"note"},"CPU 和其他资源在本机分别采集，默认每秒一次。监控上报单独设置，默认每 30 秒上传一个窗口。流量按所选网卡的累计计数器统计，重置日超过当月天数时取月末。"),
    fieldset("采集与任务", ...advanced(n)),
    aggregationFields(n?.aggregations),
    fieldset("国家与可见范围",field("国家或地区代码", "country", {value:n?.country_override, maxlength:2,placeholder:"自动识别，可手动填写 CN、HK 等"}),
      field("定位 IP（经中转或 NAT 时可选）","location_ip",{value:n?.location_ip,placeholder:"留空自动定位"}),
      toggle("在未登录的前台公开此节点", "public", n?.public ?? false)),
  ];
  showDialog(n ? "编辑节点" : "添加节点", content, async form => {
    const p = {
      name: form.get("name"), group_id: integer(form.get("group_id")), note: form.get("note"),
      enabled: form.has("enabled"), report_seconds: integer(form.get("report_seconds")), poll_seconds: integer(form.get("poll_seconds")),
      aggregations:aggregationValues(form), cpu_mode:form.has("stat_cpu_average")&&!form.has("stat_cpu_peak")?"average":"peak", interfaces: form.get("interfaces").split(/[,，]/).map(value => value.trim()).filter(Boolean),
      ...advancedValues(form),sort_order:integer(form.get("sort_order")), traffic_reset_day:integer(form.get("traffic_reset_day")), location_ip:form.get("location_ip").trim(),country_override:form.get("country").trim().toUpperCase(),public:form.has("public"),
    };
    const out = await api(n ? path("nodes", n.id) : path("nodes"), n ? "PUT" : "POST", p);
    await refresh();
    if (!n) await installDialog(out.id);
    else notice("节点设置已保存");
  }, n ? "保存" : "创建节点");
}

function credential(result) {
  const cmd = "mfstatus-agent init -server " + location.origin + " -node " + result.id +
    (location.protocol === "http:" ? " -allow-http" : "");
  const copy = value => async () => {
    try { await navigator.clipboard.writeText(value); notice("已复制"); }
    catch { notice("请选中文本后复制", true); }
  };
  showDialog("Agent 接入", [
    h("p", {class: "note"}, "运行接入命令后粘贴节点密钥，再启动 Agent。密钥只显示这一次。"),
    h("div", {class: "secret-box"}, h("strong", {}, "接入命令"), h("code", {}, cmd),
      btn("复制命令", copy(cmd))),
    h("div", {class: "secret-box"}, h("strong", {}, "节点密钥"), h("code", {}, result.token),
      btn("复制密钥", copy(result.token))),
  ]);
}

function detail(id) {
  const n = state.nodes.find(item => item.id === id);
  if (!n) {
    main.replaceChildren(pageHeader("节点", "找不到此节点。", [h("a", {href: "#nodes", class: "button"}, "返回列表")]));
    return;
  }
  const last = n.latest;
  const mounted = table(["挂载点", "文件系统", "已用", "可用", "容量", "使用率"], (last?.volumes || []).map(v => h("tr", {},
    cell([h("strong", {}, v.mount), h("small", {}, v.device)]), cell(v.fs), cell(bytes(v.used), "numeric"), cell(bytes(v.available), "numeric"),
    cell(bytes(v.total), "numeric"), cell(meter(v.used + v.available > 0 ? 100 * v.used / (v.used + v.available) : null)))), "暂无挂载点数据");
  const interfaces = table(["网卡", "累计接收", "累计发送", "计量"], (last?.interfaces || []).map(i => h("tr", {},
    cell(i.name), cell(bytes(i.rx_counter), "numeric"), cell(bytes(i.tx_counter), "numeric"), cell(i.selected ? "用于网速" : "—"))),
  "暂无网卡数据");
  const range = rangePicker(state.hours, state.metric_days, hours => { state.hours = hours; render(); });
  const charts = Object.entries(resourceSeries).map(([k,[title,,keys,format,max]])=>{
    const item=chartPanel(title);item.root.dataset.metric=k;
    return {...item,title,keys,
      options:{format,max,empty:k==="temp"?"所选时段没有温度读数":"所选时段暂无采样"}};
  });
  main.replaceChildren(
    pageHeader(n.name, region(n.country_override||n.host.country_code)+" · "+(n.country_override?"手动指定":"自动识别")+" · "+groupName(n) + " · " + timestamp(n.last_seen_ms), [nodeState(n), h("a",{href:"/#node/"+n.id,class:"button"},"前台详情"),btn("编辑节点", () => nodeForm(n)),
      btn("一键安装",()=>installDialog(n.id),"",{disabled:!n.enabled}), btn("轮换密钥", async () => {
        if (!window.confirm("轮换密钥后，旧 Agent 凭据立即失效。继续？")) return;
        try {
          const result = await api(path("nodes", n.id, "token"), "POST");
          await refresh();
          credential(result);
        } catch (err) { notice(err.message, true); }
      }), btn("删除", async () => {
        if (!window.confirm("删除节点「" + n.name + "」及其历史数据？此操作不可撤销。")) return;
        try {
          await api(path("nodes", n.id), "DELETE");
          location.hash = "nodes";
          await refresh();
        } catch (err) { notice(err.message, true); }
      }, "danger")], h("a", {href: "#nodes", class: "back"}, icon("left"), "节点列表")),
    ...(n.latest&&!n.sample_fresh?[h("p",{class:"offline-note"},(n.online?"资源采样已过期":"节点"+(!n.enabled?"停用":"离线"))+"，下方显示最后采样及历史。")]:[]),
    h("div", {class: "detail-meta"},
      h("span", {}, "系统 ", h("strong", {}, n.host.system || "—")),
      h("span", {}, "内核 ", h("strong", {}, n.host.kernel || "—")),
      h("span", {}, "架构 ", h("strong", {}, n.host.arch || "—")),
      h("span", {}, "Agent ", h("strong", {}, n.host.version || "—")),
      h("span", {}, "策略 ", h("strong", {}, "v" + n.applied_version + " / v" + n.config_version)),
      h("span", {}, "CPU / 其他资源采集 ", h("strong", {}, n.cpu_sample_seconds+" s / "+n.system_sample_seconds+" s")),
      h("span", {}, "上报 / 轮询 ", h("strong", {}, n.report_seconds + " s / " + n.poll_seconds + " s"))),
    stats(stat("CPU 使用率",pair(last,"cpu",percent,n.aggregations),
      (last?.cpu_covered_ms / 1000 || 0).toFixed(0) + " 秒有效采样", "peak"),
      stat("CPU 上报方式", cpuModeText(choice(n.aggregations,"cpu")), n.applied_version === n.config_version ? "策略已应用" : "等待 Agent 应用"),
      stat("内存",pair(last,"mem",percent,n.aggregations),bytes(last?.mem_total)+" 总容量"),
      stat("已建立 TCP",pair(last,"tcp_established",v=>fixed(v),n.aggregations),"最近一次上报窗口")),
    trafficPanel(days=>api(path("nodes", n.id, "traffic")+"?days="+days),state.timezone),
    h("section", {class: "panel"}, panelHeader("资源历史", range)),
    h("div", {class: "chart-grid"}, charts.map(item => item.root)),
    processPanel(n.id,()=>api(path("nodes",n.id)),state.timezone),
    h("div", {class: "detail-grid"}, h("section", {class: "panel"}, panelHeader("磁盘与挂载点"), mounted),
      h("section", {class: "panel"}, panelHeader("网络接口"), interfaces)));
  api(path("nodes", id, "history") + "?hours=" + state.hours).then(dataset => {
    for (const item of charts){
      const [visible,series]=resourceChart(dataset,item.keys);
      chart(item.chart,visible,series,{...item.options,label:item.title,source:id});
    }
  }).catch(err => {
    for (const item of charts) if (item.chart.isConnected) item.chart.replaceChildren(h("p", {class: "empty error"}, err.message));
  });
}

function networkTabs(selected) {
  return h("div",{class:"route-tabs admin-network-tabs"},[["network","监控目标","pulse"],["sources","探测节点","server"]].map(([id,title,k])=>h("a",{href:"#"+id,class:id===selected?"active":""},icon(k),title)));
}
function opName(t){return t.operator||["电信","联通","移动"].find(op=>t.name.includes(op))||"其他"}
async function sourcesPage(){
  const root=h("section",{class:"panel"},h("p",{class:"loading"},"读取探测分配…"));
  main.replaceChildren(networkTabs("sources"),root);
  try{
    const [targets,latest]=await Promise.all([api("/api/targets"),api("/api/probes/latest")]);if(!root.isConnected)return;
    root.replaceChildren(panelHeader("来源节点",h("span",{class:"note"},state.nodes.length+" 台")),table(["来源节点","分组","节点状态","启用目标 / 已分配","最近探测","操作"],state.nodes.map(n=>{
      const assigned=targets.filter(t=>t.node_ids?.includes(n.id)),active=assigned.filter(t=>t.enabled);
      const last=latest.filter(p=>p.node_id===n.id&&active.some(t=>t.id===p.target_id)).reduce((max,p)=>Math.max(max,p.at_ms),0);
      return h("tr",{},cell(nodeLink(n)),cell(groupName(n)),cell(nodeState(n)),cell(active.length+" / "+assigned.length),cell(shortTime(last)),
        cell(assigned.length?h("a",{href:"/#node/"+n.id+"/network",class:"button small"},"查看线路"):"未分配"));
    })));
  }catch(e){if(root.isConnected)root.replaceChildren(h("p",{class:"empty error"},e.message))}
}
async function network(id) {
  const content = h("div", {}, h("p", {class: "loading"}, "正在读取探测目标…"));
  main.replaceChildren(networkTabs("network"), content);
  const actions=()=>h("div",{class:"actions"},h("a",{class:"button",href:"/#network"},icon("link"),"查看状态页"),btn("＋ 添加探测目标",()=>targetForm(),"primary"));
  try {
    const [targets, latest] = await Promise.all([api("/api/targets"), api("/api/probes/latest")]);
    if (!content.isConnected) return;
    if (!id) {
      const records=targets.map(t=>{
        const recent=latest.filter(p=>p.target_id===t.id);
        const states=state.nodes.filter(n=>t.node_ids?.includes(n.id)).map(n=>{const p=recent.find(v=>v.node_id===n.id);return {p,s:probeStatus(n,t,p,state.now_ms)}});
        const q=combineProbes(states.filter(v=>v.s.live).map(v=>v.p)),{sent,ok,latency:mean}=q;
        const agg=targetStatus(t,states.map(v=>v.s)),status=agg.label;
        const last=recent.reduce((v,p)=>Math.max(v,p.at_ms),0),success=sent?100*ok/sent:null;
        const address=(t.host.includes(":")?"["+t.host+"]":t.host)+":"+t.port;
        const addressCell=h("span",{class:"address-cell"},h("span",{class:"mono",title:address},address),btn(icon("copy"),async()=>{try{await navigator.clipboard.writeText(address);notice("已复制目标地址")}catch{notice("可选中地址复制",true)}},"copy-address",{"aria-label":"复制 "+t.name+" 的地址"}));
        return {t,status,name:t.name,mean,success,last,row:h("tr",{},cell(h("a",{href:"#network/"+t.id},t.name)),cell(h("span",{class:"operator-cell"},opName(t),t.operator?null:h("small",{},"自动"))),cell(addressCell),cell(t.region),cell(h("span",{class:"tag"},"TCPing")),cell((t.node_ids?.length||0)+" 节点"),
          cell(h("span",{title:probeCounts(states.map(v=>v.s))},badge(status,agg.style))),cell(fixed(mean," ms")),cell(percent(success)),cell(shortTime(last)),cell(h("div",{class:"actions"},btn("编辑",()=>targetForm(t),"small"),h("a",{href:"#network/"+t.id,class:"button small"},"查看"))))};
      });
      const grid=h("div"),counter=h("span",{class:"tag"}),pages=h("footer",{class:"table-pages"});
      const draw=()=>{
        const q=state.targetSearch.trim().toLowerCase();
        const visible=records.filter(({t,status})=>(!q||(t.name+" "+t.host+":"+t.port).toLowerCase().includes(q))&&(!state.targetRegion||state.targetRegion===t.region)&&(!state.targetState||state.targetState===status)&&(!state.targetOperator||opName(t)===state.targetOperator));
        if(state.targetSort)visible.sort((a,b)=>{const x=a[state.targetSort],y=b[state.targetSort];if(x==null||y==null)return x==null?(y==null?0:1):-1;return (typeof x==="string"?x.localeCompare(y,"zh-CN"):x-y)*state.targetDir});
        const col=(title,key)=>btn(title+(state.targetSort===key?(state.targetDir===1?" ↑":" ↓"):" ↕"),()=>{state.targetDir=state.targetSort===key?-state.targetDir:1;state.targetSort=key;draw()},"table-sort",{"aria-label":"按"+title+"排序"});
        const count=visible.length,totalPages=Math.max(1,Math.ceil(count/state.targetPageSize));state.targetPage=Math.max(1,Math.min(totalPages,state.targetPage));
        const start=(state.targetPage-1)*state.targetPageSize,end=Math.min(start+state.targetPageSize,count);
        counter.textContent=String(count);
        pages.replaceChildren(h("span",{},count?(start+1)+"–"+end+" / "+count+" · 第 "+state.targetPage+" 页，共 "+totalPages+" 页":"0 个目标"),
          h("span",{class:"actions"},btn(icon("left"),()=>{state.targetPage--;draw()},"small",{"aria-label":"上一页",disabled:state.targetPage<=1}),
            h("strong",{},state.targetPage),btn(icon("right"),()=>{state.targetPage++;draw()},"small",{"aria-label":"下一页",disabled:state.targetPage>=totalPages})));
        grid.replaceChildren(table([col("名称","name"),"运营商","地址","分组","类型","节点","状态",col("响应时间","mean"),col("成功率","success"),col("最近检测","last"),"操作"],visible.slice(start,end).map(v=>v.row),targets.length?"没有符合筛选条件的目标":"还没有 TCPing 目标。添加后可分配来源节点。"));
      };
      const filter=(label,options,key)=>h("select",{"aria-label":label,onchange:e=>{state[key]=e.target.value;state.targetPage=1;draw()}},["",...options].map(v=>h("option",{value:v,selected:v===state[key]},v||label)));
      const bar=h("div",{class:"target-filter"},h("input",{type:"search",value:state.targetSearch,"aria-label":"搜索目标",placeholder:"搜索目标名称或地址…",oninput:e=>{state.targetSearch=e.target.value;state.targetPage=1;draw()}}),
        filter("全部分组",[...new Set(targets.map(t=>t.region))].filter(Boolean),"targetRegion"),filter("全部运营商",[...new Set(targets.map(opName))],"targetOperator"),filter("全部状态",["正常","高延迟","部分失败","不可用","部分无数据","数据过期","节点离线","待采样","待接入","无当前数据","未分配","停用"],"targetState"),
        h("select",{"aria-label":"每页目标数",onchange:e=>{state.targetPageSize=Number(e.target.value);state.targetPage=1;draw()}},[5,20,50,100].map(n=>h("option",{value:n,selected:n===state.targetPageSize},n+" 条/页"))));
      content.replaceChildren(h("section",{class:"panel target-panel"},panelHeader("监控目标列表",actions()),
        h("div",{class:"target-counts"},h("strong",{},"全部",counter),h("span",{},"TCPing",h("small",{class:"tag"},targets.length))),bar,grid,pages));draw();return;
    }
    const chosen = id?targets.find(t => t.id === id):targets[0];
    if (!chosen) {
      content.replaceChildren(h("section", {class: "panel"}, h("p", {class: "empty"}, id?"此目标不存在或已删除。":"添加 TCPing 目标后分配探测来源节点。")));
      return;
    }
    const sampleNodes = state.nodes.filter(n => chosen.node_ids?.includes(n.id));
    const source = sampleNodes.find(n => n.id === state.probeSource) || sampleNodes[0];
    const results = new Map(latest.filter(p => p.target_id === chosen.id).map(p => [p.node_id, p]));
    const sourceSelect = source ? h("select", {"aria-label": "探测来源节点", onchange: e => {
      state.probeSource = e.target.value;
      render();
    }}, sampleNodes.map(n => h("option", {value: n.id, selected: n.id === source.id}, n.name))) : null;
    const picks = h("section", {class: "panel"}, panelHeader("探测目标", h("span", {class: "note"}, targets.length + " 项")),
      h("div", {class: "panel-body target-list"}, targets.map(t => btn(h("span", {}, t.name,
        h("small", {}, [t.region, t.host + ":" + t.port, t.enabled ? "" : "停用"].filter(Boolean).join(" · "))),
      () => { location.hash = "network/" + t.id; }, "", {"aria-pressed": String(t.id === chosen.id)}))));
    const chartActions = h("div", {class: "actions"}, sourceSelect, rangePicker(state.probeHours, state.probe_days,
      hours => { state.probeHours = hours; render(); }));
    const timing = chartPanel("延迟与抖动", chartActions, chosen.name + " · " + chosen.interval_seconds + " 秒周期");
    const loss = chartPanel("连接失败率");
    const rows = sampleNodes.map(n => {
      const p = results.get(n.id);
      const st=probeStatus(n,chosen,p,state.now_ms),current=st.live?p:null;
      return h("tr", {}, cell(nodeLink(n)), cell(badge(st.label,st.style)), cell(fixed(current?.mean_ms, " ms"), "numeric"),
        cell(fixed(current?.jitter_ms, " ms"), "numeric"), cell(current ? percent(100 * (current.sent - current.ok) / current.sent) : "—", "numeric"),
        cell(p ? timestamp(p.at_ms) : "—", "numeric"));
    });
    content.replaceChildren(
      h("div", {class: "dashboard-grid"}, timing.root, picks),
      h("div", {class: "dashboard-grid"}, h("section", {class: "panel"}, panelHeader("各来源最近一次探测",
        btn("编辑目标", () => targetForm(chosen))), table(["来源", "状态", "平均延迟", "抖动", "失败率", "探测时间"], rows, "尚未分配来源节点")),
      loss.root));
    if (!source) {
      for (const item of [timing, loss]) item.chart.replaceChildren(h("p", {class: "empty"}, "分配来源节点后显示曲线"));
      return;
    }
    try {
      const dataset = await api(path("targets", chosen.id, "history") + "?node=" + encodeURIComponent(source.id) + "&hours=" + state.probeHours);
      chart(timing.chart, dataset, [{key: "mean_ms", label: "平均延迟", color: "blue", fill: true},
        {key: "max_ms", label: "最高延迟", color: "violet"}, {key: "jitter_ms", label: "抖动", color: "teal"}], {format: n => fixed(n, " ms"),label:"延迟与抖动",source:chosen.id+"/"+source.id});
      chart(loss.chart, dataset, [{key: "loss", label: "连接失败率", color: "amber", fill: true}], {max: 100, format: percent,label:"连接失败率",source:chosen.id+"/"+source.id});
    } catch (err) {
      if (content.isConnected) {
        for (const item of [timing, loss]) item.chart.replaceChildren(h("p", {class: "empty error"}, err.message));
      }
    }
  } catch (err) {
    if (content.isConnected) content.replaceChildren(h("p", {class: "empty error"}, err.message));
  }
}

function targetForm(t) {
  if (!state.nodes.length) {
    notice("请先添加来源节点。", true);
    return;
  }
  const fields = [
    h("div", {class: "form-grid"}, field("目标名称", "name", {value: t?.name, maxlength: 80, required: true}),
      field("目标分组", "region", {value: t?.region, maxlength: 80, placeholder: "例如 东亚"}),
      field("默认排序（数字小的在前）","sort_order",{value:t?.sort_order??0,type:"number",min:0,required:true}),
      field("运营商", "operator", {value:t?.operator||""},[["","根据目标名称识别"],["电信","电信"],["联通","联通"],["移动","移动"],["其他","其他"]]),
      field("域名或 IP", "host", {value: t?.host, maxlength: 253, required: true}),
      field("TCP 端口", "port", {value: t?.port ?? 443, type: "number", min: 1, max: 65535, required: true}),
      field("地址族", "family", {value: t?.family ?? "auto"}, [["auto", "自动"], ["ipv4", "IPv4"], ["ipv6", "IPv6"]]),
      field("周期（秒）", "interval", {value: t?.interval_seconds ?? 60, type: "number", min: 10, max: 3600, required: true}),
      field("每轮尝试次数", "attempts", {value: t?.attempts ?? 8, type: "number", min: 1, max: 20, required: true}),
      field("轮内尝试间隔（毫秒）","gap",{value:t?.attempt_gap_ms??200,type:"number",min:0,max:10000,required:true}),
      field("单次超时（毫秒）", "timeout", {value: t?.timeout_ms ?? 5000, type: "number", min: 100, max: 10000, required: true})),
    fieldset("来源节点", state.nodes.map(n => toggle(n.name, "node_ids", t?.node_ids?.includes(n.id) || false, n.id))),
    h("div", {class: "toolbar"}, toggle("启用探测目标", "enabled", t?.enabled ?? true),
      t ? btn("删除目标", async () => {
        if (!window.confirm("删除目标「" + t.name + "」及其探测历史？")) return;
        try {
          await api(path("targets", t.id), "DELETE");
          modal.close();
          location.hash = "network";
          render();
        } catch (err) { notice(err.message, true); }
      }, "danger") : null),
  ];
  showDialog(t ? "编辑探测目标" : "添加探测目标", fields, async form => {
    const args = {
      name: form.get("name"), sort_order:integer(form.get("sort_order")),region: form.get("region"), operator:form.get("operator"), host: form.get("host"), port: integer(form.get("port")),
      family: form.get("family"), enabled: form.has("enabled"), interval_seconds: integer(form.get("interval")),
      attempt_gap_ms:integer(form.get("gap")), attempts: integer(form.get("attempts")), timeout_ms: integer(form.get("timeout")), node_ids: form.getAll("node_ids"),
    };
    const out = await api(t ? path("targets", t.id) : path("targets"), t ? "PUT" : "POST", args);
    location.hash = "network/" + out.id;
    await refresh();
    notice("探测目标已保存");
  });
}

function render() {
  if (!loggedIn || !state.now_ms) return;
  clearCharts();
  const [page, id] = route();
  applyNav(page);
  switch (page) {
    case "nodes":
      if (id) detail(id);
      else nodeList();
      break;
    case "network": network(id); break;
    case "groups": groupsPage(); break;
    case "sources": sourcesPage(); break;
    default: dashboard();
  }
}

for(const el of document.querySelectorAll("[data-ic]"))el.append(icon(el.dataset.ic));
window.addEventListener("mf-theme",render);
document.querySelector("#refresh").addEventListener("click", () => refresh());
document.querySelector("#logout").addEventListener("click", async () => {
  try {
    await api("/api/session", "DELETE");
    state.nodes = [];
    state.groups = [];
    state.now_ms = 0;
    state.selected.clear();
    loginView();
  } catch (err) { notice(err.message, true); }
});
window.addEventListener("hashchange", () => {
  window.scrollTo(0, 0);
  render();
});
setInterval(() => {
  if (!document.hidden && !modal.open && !["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) refresh(true);
}, 15000);

try {
  const session = await api("/api/session");
  if (session.logged_in) {
    loggedIn = true;
    topbar.hidden = false; document.body.classList.remove("signed-out");
    await refresh();
  } else loginView();
} catch (err) {
  loginView(err.message);
}
