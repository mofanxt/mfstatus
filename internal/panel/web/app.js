import {h, btn, field, toggle, fieldset, showDialog, table, cell, notice, integer} from "./forms.js";
import {plot, clearCharts} from "./charts.js";

const main = document.querySelector("#main");
const topbar = document.querySelector("#topbar");
const modal = document.querySelector("#modal");
const state = {
  nodes: [], groups: [], now_ms: 0, timezone: "Asia/Taipei", hours: 1, probeHours: 1,
  group: "", search: "", selected: new Set(), focus: "", probeSource: "",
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
const active = n => n.online ? n.latest : null;
const cpuValue = sample => sample?.cpu_peak ?? sample?.cpu_avg ?? null;
const cpuModeText = mode => mode === "average" ? "平均值" : "峰值";
const observedMode = (sample, configured) => sample?.cpu_peak != null ? "peak" : sample?.cpu_avg != null ? "average" : configured;
const cpuModes = [["peak", "峰值（1 秒采样）"], ["average", "平均值（上报周期）"]];
let refreshing = false;
let loggedIn = false;

function bytes(n) {
  if (!Number.isFinite(n)) return "—";
  let value = n;
  for (const label of ["B", "KB", "MB", "GB", "TB", "PB"]) {
    if (value < 1000 || label === "PB") {
      return value.toFixed(value < 10 && label !== "B" ? 2 : value < 100 && label !== "B" ? 1 : 0) + " " + label;
    }
    value /= 1000;
  }
}

function rate(n) {
  if (!Number.isFinite(n)) return "—";
  let value = n * 8;
  for (const label of ["b/s", "Kb/s", "Mb/s", "Gb/s", "Tb/s"]) {
    if (value < 1000 || label === "Tb/s") return value.toFixed(value < 10 && label !== "b/s" ? 1 : 0) + " " + label;
    value /= 1000;
  }
}

function amount(value, currency) {
  return Number.isSafeInteger(value) && currency ? currency + " " + (value / 100).toFixed(2) : "—";
}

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

function loginView(message = "") {
  loggedIn = false;
  topbar.hidden = true;
  if (modal.open) modal.close();
  clearCharts();
  const input = field("管理员密码", "password", {type: "password", autocomplete: "current-password", required: true});
  const error = h("p", {class: "error", role: "alert", hidden: !message}, message);
  const submit = h("button", {type: "submit", class: "primary"}, "登录");
  const form = h("form", {onsubmit: async event => {
    event.preventDefault();
    submit.disabled = true;
    error.hidden = true;
    try {
      await api("/api/session", "POST", {password: new FormData(form).get("password")});
      loggedIn = true;
      topbar.hidden = false;
      await refresh();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    } finally { submit.disabled = false; }
  }}, input, error, submit);
  main.replaceChildren(h("div", {class: "login"}, h("section", {class: "panel login-card"},
    h("div", {class: "brand"}, h("span", {class: "mark", "aria-hidden": true}, h("i"), h("i"), h("i")), "mfstatus"),
    h("h1", {}, "登录控制台"), form)));
}

function route() {
  const [page, id = ""] = location.hash.slice(1).split("/");
  return [["overview", "nodes", "network", "billing"].includes(page) ? page : "overview", id];
}

function applyNav(page) {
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
    Object.assign(state, payload);
    const known = new Set(state.nodes.map(n => n.id));
    for (const id of state.selected) if (!known.has(id)) state.selected.delete(id);
    if (!quiet || !modal.open) render();
  } catch (err) {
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
  return h("a", {href: "#nodes/" + n.id, class: "node-link"}, n.name);
}

function stats(...items) {
  return h("dl", {class: "stats"}, items);
}

function sumAvailable(rows, key) {
  const values = rows.map(n => active(n)?.[key]).filter(Number.isFinite);
  return values.length ? values.reduce((a, b) => a + b, 0) : null;
}

function dueLabel(n) {
  return n.days_due == null ? "未设置" : n.days_due < 0 ? "逾期 " + -n.days_due + " 天" :
    n.days_due === 0 ? "今天到期" : n.days_due + " 天后到期";
}

function dueSoon(n) {
  return n.days_due != null && n.days_due <= (n.billing_period === "yearly" ? 15 : 7);
}

function quotaRatio(n) {
  return n.quota_bytes > 0 ? 100 * n.traffic.used_bytes / n.quota_bytes : null;
}

function warnings() {
  return state.nodes.flatMap(n => {
    const result = [];
    if (n.enabled && n.last_seen_ms && !n.online) result.push({n, title: "节点离线", text: timestamp(n.last_seen_ms), style: "offline"});
    if (quotaRatio(n) >= n.traffic_warn) result.push({n, title: "流量告警", text: percent(quotaRatio(n)), style: "warning"});
    if (dueSoon(n)) result.push({n, title: "续费提醒", text: dueLabel(n), style: "warning"});
    return result;
  }).sort((a, b) => a.style.localeCompare(b.style));
}

const cpuSeries = [
  {key: "cpu_avg", label: "CPU 平均", color: "blue", fill: true},
  {key: "cpu_peak", label: "CPU 峰值", color: "violet", fill: true},
];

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

async function loadCPU(root, node, hours) {
  if (!node) {
    root.replaceChildren(h("p", {class: "empty"}, "添加节点后显示 CPU 曲线"));
    return;
  }
  try {
    const dataset = await api(path("nodes", node.id, "history") + "?hours=" + hours);
    chart(root, dataset, visibleCPU(dataset, node), {max: 100, format: percent, label: "CPU 使用率"});
  } catch (err) {
    if (root.isConnected) root.replaceChildren(h("p", {class: "empty error"}, err.message));
  }
}

function visibleCPU(dataset, node) {
  const chosen = cpuSeries.filter(item => dataset.points.some(point => Number.isFinite(point[item.key])));
  return chosen.length ? chosen : [cpuSeries[node.cpu_mode === "average" ? 0 : 1]];
}

function meter(n, danger = 85) {
  if (!Number.isFinite(n)) return "—";
  return h("span", {class: "inline-metric"}, h("strong", {}, percent(n)),
    h("meter", {value: Math.min(n, 100), min: 0, max: 100, low: danger, high: 100, optimum: 0,
      "aria-label": "使用率 " + percent(n)}));
}

function dashboard() {
  const live = state.nodes.filter(n => n.online);
  const peaks = live.filter(n => Number.isFinite(cpuValue(n.latest))).sort((a, b) => cpuValue(b.latest) - cpuValue(a.latest));
  const alerts = warnings();
  const focus = state.nodes.find(n => n.id === state.focus) || peaks[0] || state.nodes[0];
  const pick = focus ? h("select", {"aria-label": "资源趋势节点", onchange: event => { state.focus = event.target.value; render(); }},
    state.nodes.map(n => h("option", {value: n.id, selected: n.id === focus.id}, n.name))) : null;
  const trend = chartPanel("CPU 资源趋势", h("div", {class: "actions"}, pick,
    rangePicker(state.hours, state.metric_days, hours => { state.hours = hours; render(); })), focus ? "当前上报方式 · " + cpuModeText(focus.cpu_mode) : null);
  const watch = h("section", {class: "panel"}, panelHeader("需关注", h("span", {class: "note"}, alerts.length + " 项")),
    h("div", {class: "panel-body"}, alerts.length ? h("ul", {class: "watch-list"}, alerts.slice(0, 6).map(item =>
      h("li", {}, h("a", {href: "#nodes/" + item.n.id}, h("span", {class: "dot " + item.style, "aria-hidden": true}),
        h("span", {class: "watch-label"}, item.n.name, h("small", {}, item.title)),
        h("span", {class: "watch-detail"}, item.text))))) : h("p", {class: "empty compact"}, "暂无待处理状态")));
  const root = [
    pageHeader("监控总览", timestamp(state.now_ms) + " 更新 · " + state.timezone, [btn("＋ 添加节点", () => nodeForm(), "primary")]),
    stats(stat("在线节点", live.length + " / " + state.nodes.length, "按最近一次上报判定", "good"),
      stat("最高 CPU 使用率", percent(cpuValue(peaks[0]?.latest)), peaks[0] ? peaks[0].name + " · " +
        cpuModeText(observedMode(peaks[0].latest, peaks[0].cpu_mode)) : "当前没有有效采样", "peak"),
      stat("当前下载", rate(sumAvailable(live, "rx_bps")), "在线节点总计"),
      stat("当前上传", rate(sumAvailable(live, "tx_bps")), "在线节点总计")),
    h("div", {class: "dashboard-grid"}, trend.root, watch),
    h("section", {class: "panel"}, panelHeader("节点状态", h("a", {href: "#nodes", class: "button"}, "管理节点")),
      nodeTable(state.nodes, false)),
  ];
  main.replaceChildren(root[0], root[1], root[2], root[3]);
  loadCPU(trend.chart, focus, state.hours);
}

function nodeTable(nodes, manage) {
  const selected = state.selected;
  const headers = [manage ? h("input", {type: "checkbox", "aria-label": "选中当前筛选节点",
    checked: nodes.length > 0 && nodes.every(n => selected.has(n.id)), onchange: e => {
      for (const n of nodes) e.target.checked ? selected.add(n.id) : selected.delete(n.id);
      updateNodeRows();
    }}) : null,
    "节点 / 分组", "状态", "CPU 使用率", "内存", "下载", "上传", manage ? "操作" : "上次上报"].filter(Boolean);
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
      cell(nodeState(n)), cell([percent(cpuValue(value)), h("small", {}, cpuModeText(observedMode(value, n.cpu_mode)))], "numeric"),
      cell(meter(value?.mem)), cell(rate(value?.rx_bps), "numeric"), cell(rate(value?.tx_bps), "numeric"),
      manage ? cell(btn("编辑", () => nodeForm(n), "small")) : cell(shortTime(n.last_seen_ms), "numeric"));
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
      [btn("分组管理", groupDialog), btn("＋ 添加节点", () => nodeForm(), "primary")]),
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

function groupDialog() {
  const rows = state.groups.map(g => h("tr", {}, cell(g.name), cell(h("div", {class: "actions"},
    btn("重命名", () => groupForm(g), "small"),
    btn("删除", async () => {
      if (!window.confirm("删除分组「" + g.name + "」？所属节点将归入未分组。")) return;
      try {
        await api(path("groups", g.id), "DELETE");
        if (state.group === String(g.id)) state.group = "";
        await refresh();
        groupDialog();
      } catch (err) { notice(err.message, true); }
    }, "small danger")))));
  showDialog("分组管理", h("div", {}, h("div", {class: "actions"}, btn("＋ 新建分组", () => groupForm(), "primary")),
    table(["分组", "操作"], rows, "暂无分组")));
}

function groupForm(group) {
  showDialog(group ? "重命名分组" : "新建分组", field("分组名称", "name", {value: group?.name, maxlength: 80, required: true}),
    async data => {
      await api(group ? path("groups", group.id) : path("groups"), group ? "PUT" : "POST", {name: data.get("name")});
      await refresh();
      groupDialog();
    });
}

function batchDialog() {
  const ids = Array.from(state.selected);
  showDialog("批量设置 " + ids.length + " 个节点",
    h("div", {}, h("p", {class: "note"}, "留空的字段保持原值。"),
      fieldset("间隔", field("监控上报（秒）", "report", {type: "number", min: 10, max: 3600}),
        field("任务轮询（秒）", "poll", {type: "number", min: 10, max: 3600}),
        field("CPU 上报方式", "cpu_mode", {value: ""}, [["", "保持原值"], ...cpuModes]))),
    async form => {
      const result = await api("/api/nodes/settings", "PATCH", {ids, report_seconds: integer(form.get("report")), poll_seconds: integer(form.get("poll")),
        cpu_mode: form.get("cpu_mode") || null});
      state.selected.clear();
      await refresh();
      notice("已保存 " + result.updated + " 个节点的设置");
    });
}

function nodeForm(n) {
  const content = [
    h("div", {class: "form-grid"}, field("节点名称", "name", {value: n?.name, maxlength: 80, required: true}),
      field("分组", "group_id", {value: n?.group_id ?? ""}, groupOptions())),
    field("备注", "note", {value: n?.note, maxlength: 500, rows: 2}),
    toggle("启用此节点", "enabled", n?.enabled ?? true),
    fieldset("上报与接口",
      field("监控上报（秒）", "report_seconds", {value: n?.report_seconds ?? 30, type: "number", min: 10, max: 3600, required: true}),
      field("任务轮询（秒）", "poll_seconds", {value: n?.poll_seconds ?? 60, type: "number", min: 10, max: 3600, required: true}),
      field("CPU 上报方式", "cpu_mode", {value: n?.cpu_mode || "peak"}, cpuModes),
      field("计量接口（逗号分隔）", "interfaces", {value: n?.interfaces?.join(", ") || "", placeholder: "自动选择默认路由接口"})),
    fieldset("流量与续费",
      field("流量配额（GB）", "quota", {value: n?.quota_bytes ? n.quota_bytes / 1e9 : "", type: "number", min: 0, step: "any", placeholder: "留空表示不限"}),
      field("每月重置日", "reset_day", {value: n?.reset_day ?? 1, type: "number", min: 1, max: 31, required: true}),
      field("计量方向", "direction", {value: n?.direction ?? "sum"}, [["sum", "收发合计"], ["rx", "仅下载"], ["tx", "仅上传"], ["max", "单向较大值"]]),
      field("配额告警阈值（%）", "traffic_warn", {value: n?.traffic_warn ?? 80, type: "number", min: 1, max: 100, required: true}),
      field("到期日", "due_date", {value: n?.due_date, type: "date"}),
      field("付款周期", "billing_period", {value: n?.billing_period ?? ""}, [["", "未设置"], ["monthly", "月付"], ["yearly", "年付"], ["other", "其他"]]),
      field("续费金额", "cost", {value: n?.cost_minor != null ? n.cost_minor / 100 : "", type: "number", min: 0, step: "0.01"}),
      field("币种", "currency", {value: n?.currency, maxlength: 3, placeholder: "USD"})),
  ];
  showDialog(n ? "编辑节点" : "添加节点", content, async form => {
    const p = {
      name: form.get("name"), group_id: integer(form.get("group_id")), note: form.get("note"),
      enabled: form.has("enabled"), report_seconds: integer(form.get("report_seconds")), poll_seconds: integer(form.get("poll_seconds")),
      cpu_mode: form.get("cpu_mode"), interfaces: form.get("interfaces").split(/[,，]/).map(value => value.trim()).filter(Boolean),
      due_date: form.get("due_date"), billing_period: form.get("billing_period"), currency: form.get("currency"),
      cost_minor: integer(form.get("cost"), 100), quota_bytes: integer(form.get("quota"), 1e9) ?? 0,
      reset_day: integer(form.get("reset_day")), direction: form.get("direction"), traffic_warn: integer(form.get("traffic_warn")),
    };
    const out = await api(n ? path("nodes", n.id) : path("nodes"), n ? "PUT" : "POST", p);
    await refresh();
    if (!n) credential(out);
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
    cell(bytes(v.total), "numeric"), cell(meter(v.total > 0 ? 100 * v.used / v.total : null)))), "暂无挂载点数据");
  const interfaces = table(["网卡", "累计接收", "累计发送", "计量"], (last?.interfaces || []).map(i => h("tr", {},
    cell(i.name), cell(bytes(i.rx_counter), "numeric"), cell(bytes(i.tx_counter), "numeric"), cell(i.selected ? "计入配额" : "—"))),
  "暂无网卡数据");
  const range = rangePicker(state.hours, state.metric_days, hours => { state.hours = hours; render(); });
  const charts = [
    ["CPU 使用率", cpuSeries, {max: 100, format: percent}],
    ["内存与交换分区", [{key: "mem", label: "内存", color: "teal", fill: true}, {key: "swap", label: "Swap", color: "amber"}],
      {max: 100, format: percent}],
    ["网络速率", [{key: "rx_bps", label: "下载", color: "blue", fill: true}, {key: "tx_bps", label: "上传", color: "teal"}], {format: rate}],
    ["磁盘读写", [{key: "disk_read_bps", label: "读取", color: "violet", fill: true}, {key: "disk_write_bps", label: "写入", color: "amber"}],
      {format: n => bytes(n) + "/s"}],
    ["平均负载", [{key: "load1", label: "1 分钟", color: "blue"}, {key: "load5", label: "5 分钟", color: "teal"},
      {key: "load15", label: "15 分钟", color: "violet"}], {}],
    ["TCP 连接", [{key: "tcp", label: "总数", color: "blue", fill: true},
      {key: "tcp_established", label: "已建立", color: "teal"}], {format: decimal}],
    ["最高传感器温度", [{key: "temp_c", label: "温度", color: "amber"}], {format: n => fixed(n, "°")}],
  ].map(([title, series, options]) => ({...chartPanel(title), title, series, options}));
  main.replaceChildren(
    pageHeader(n.name, groupName(n) + " · " + timestamp(n.last_seen_ms), [nodeState(n), btn("编辑节点", () => nodeForm(n)),
      btn("轮换密钥", async () => {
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
      }, "danger")], h("a", {href: "#nodes", class: "back"}, "← 节点列表")),
    h("div", {class: "detail-meta"},
      h("span", {}, "系统 ", h("strong", {}, n.host.system || "—")),
      h("span", {}, "内核 ", h("strong", {}, n.host.kernel || "—")),
      h("span", {}, "架构 ", h("strong", {}, n.host.arch || "—")),
      h("span", {}, "Agent ", h("strong", {}, n.host.version || "—")),
      h("span", {}, "策略 ", h("strong", {}, "v" + n.applied_version + " / v" + n.config_version)),
      h("span", {}, "上报 / 轮询 ", h("strong", {}, n.report_seconds + " s / " + n.poll_seconds + " s"))),
    stats(stat("CPU · " + cpuModeText(observedMode(last, n.cpu_mode)), percent(cpuValue(last)),
      (last?.cpu_covered_ms / 1000 || 0).toFixed(0) + " 秒有效采样", "peak"),
      stat("CPU 上报方式", cpuModeText(n.cpu_mode), n.applied_version === n.config_version ? "策略已应用" : "等待 Agent 应用"),
      stat("内存", percent(last?.mem), bytes(last?.mem_total) + " 总容量"),
      stat("已建立 TCP", decimal(last?.tcp_established), "总连接 " + decimal(last?.tcp))),
    h("section", {class: "panel"}, panelHeader("资源历史", range)),
    h("div", {class: "chart-grid"}, charts.map(item => item.root)),
    h("div", {class: "detail-grid"}, h("section", {class: "panel"}, panelHeader("磁盘与挂载点"), mounted),
      h("section", {class: "panel"}, panelHeader("网络接口"), interfaces)));
  api(path("nodes", id, "history") + "?hours=" + state.hours).then(dataset => {
    for (const item of charts) chart(item.chart, dataset, item.series === cpuSeries ? visibleCPU(dataset, n) : item.series,
      {...item.options, label: item.title});
  }).catch(err => {
    for (const item of charts) if (item.chart.isConnected) item.chart.replaceChildren(h("p", {class: "empty error"}, err.message));
  });
}

async function network(id) {
  const content = h("div", {}, h("p", {class: "loading"}, "正在读取探测目标…"));
  main.replaceChildren(pageHeader("网络质量", "各节点主动 TCPing 的延迟、抖动和失败率",
    [btn("＋ 添加探测目标", () => targetForm(), "primary")]), content);
  try {
    const [targets, latest] = await Promise.all([api("/api/targets"), api("/api/probes/latest")]);
    if (!content.isConnected) return;
    const chosen = targets.find(t => t.id === id) || targets[0];
    if (!chosen) {
      content.replaceChildren(h("section", {class: "panel"}, h("p", {class: "empty"}, "添加 TCPing 目标后分配探测来源节点。")));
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
      const fresh = p && state.now_ms - p.at_ms <= Math.max(180, chosen.interval_seconds * 3 + n.report_seconds) * 1000;
      const status = chosen.enabled ? !p ? badge("待采样", "pending") : !fresh ? badge("数据过期", "warning") :
        p.ok === p.sent ? badge("正常", "online") : p.ok > 0 ? badge("部分失败", "warning") : badge("失败", "offline") : badge("停用");
      return h("tr", {}, cell(nodeLink(n)), cell(status), cell(fixed(p?.mean_ms, " ms"), "numeric"),
        cell(fixed(p?.jitter_ms, " ms"), "numeric"), cell(p ? percent(100 * (p.sent - p.ok) / p.sent) : "—", "numeric"),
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
        {key: "max_ms", label: "最高延迟", color: "violet"}, {key: "jitter_ms", label: "抖动", color: "teal"}], {format: n => fixed(n, " ms")});
      chart(loss.chart, dataset, [{key: "loss", label: "连接失败率", color: "amber", fill: true}], {max: 100, format: percent});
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
      field("域名或 IP", "host", {value: t?.host, maxlength: 253, required: true}),
      field("TCP 端口", "port", {value: t?.port ?? 443, type: "number", min: 1, max: 65535, required: true}),
      field("地址族", "family", {value: t?.family ?? "auto"}, [["auto", "自动"], ["ipv4", "IPv4"], ["ipv6", "IPv6"]]),
      field("周期（秒）", "interval", {value: t?.interval_seconds ?? 60, type: "number", min: 10, max: 3600, required: true}),
      field("每轮尝试次数", "attempts", {value: t?.attempts ?? 3, type: "number", min: 1, max: 5, required: true}),
      field("单次超时（毫秒）", "timeout", {value: t?.timeout_ms ?? 1500, type: "number", min: 100, max: 5000, required: true})),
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
      name: form.get("name"), region: form.get("region"), host: form.get("host"), port: integer(form.get("port")),
      family: form.get("family"), enabled: form.has("enabled"), interval_seconds: integer(form.get("interval")),
      attempts: integer(form.get("attempts")), timeout_ms: integer(form.get("timeout")), node_ids: form.getAll("node_ids"),
    };
    const out = await api(t ? path("targets", t.id) : path("targets"), t ? "PUT" : "POST", args);
    location.hash = "network/" + out.id;
    await refresh();
    notice("探测目标已保存");
  });
}

function billing() {
  const quotas = state.nodes.filter(n => n.quota_bytes > 0);
  const due = state.nodes.filter(n => n.days_due != null).sort((a, b) => a.days_due - b.days_due);
  const quotaRows = quotas.map(n => h("tr", {},
    cell([nodeLink(n), h("small", {}, n.traffic.start + " 至 " + n.traffic.end + " 前")]),
    cell(bytes(n.traffic.rx_bytes), "numeric"), cell(bytes(n.traffic.tx_bytes), "numeric"),
    cell([bytes(n.traffic.used_bytes) + " / " + bytes(n.quota_bytes), h("small", {}, directionText(n.direction))], "numeric"),
    cell(meter(quotaRatio(n), n.traffic_warn)), cell(btn("校准", () => calibrationDialog(n), "small"))));
  const leaseRows = due.map(n => h("tr", {}, cell([nodeLink(n), h("small", {}, groupName(n))]), cell(n.due_date, "numeric"),
    cell(dueSoon(n) ? badge(dueLabel(n), n.days_due < 0 ? "offline" : "warning") : dueLabel(n)),
    cell([amount(n.cost_minor, n.currency), h("small", {}, ({monthly: "月付", yearly: "年付", other: "其他"})[n.billing_period] || "—")], "numeric"),
    cell(h("div", {class: "actions"}, btn("登记续费", () => paymentForm(n), "small"), btn("记录", () => paymentHistory(n), "small")))));
  main.replaceChildren(
    pageHeader("流量与续费", "账期和到期日按 " + state.timezone + " 计算", [h("a", {href: "#nodes", class: "button"}, "节点设置")]),
    stats(stat("已配置配额", quotas.length + " 个", "按节点账期累计"),
      stat("配额告警", quotas.filter(n => quotaRatio(n) >= n.traffic_warn).length + " 个", "达到配置的告警阈值", "warning"),
      stat("追踪续费", due.length + " 个", "已填写到期日"),
      stat("即将到期", due.filter(dueSoon).length + " 个", "月付 7 天 · 年付 15 天", "warning")),
    h("section", {class: "panel section"}, panelHeader("账期流量"), table(["节点 / 账期", "接收", "发送", "已用 / 配额", "使用率", "操作"],
      quotaRows, "给节点设置流量配额后即可查看账期用量。")),
    h("section", {class: "panel section"}, panelHeader("续费清单"), table(["节点", "到期日", "状态", "续费费用", "操作"],
      leaseRows, "在节点设置中填写到期日。")));
}

function directionText(key) {
  return ({rx: "仅下载", tx: "仅上传", max: "单向较大值", sum: "收发合计"})[key];
}

function calibrationDialog(n) {
  showDialog("校准账期用量", [
    h("p", {class: "note"}, n.name + " · " + n.traffic.start + " 至 " + n.traffic.end + " 前 · " + directionText(n.direction)),
    field("当前账期实际已用（GB）", "used", {value: n.traffic.used_bytes / 1e9, type: "number", min: 0, step: "any", required: true}),
  ], async form => {
    await api(path("nodes", n.id, "calibration"), "POST", {used_bytes: integer(form.get("used"), 1e9), period_start: n.traffic.start});
    await refresh();
    notice("已校准本期流量");
  });
}

function localDate(at) {
  return new Intl.DateTimeFormat("en-CA", {timeZone: state.timezone, year: "numeric", month: "2-digit", day: "2-digit"}).format(at);
}

function suggestedDate(n) {
  if (!n.due_date || !["monthly", "yearly"].includes(n.billing_period)) return "";
  const [year, month, day] = n.due_date.split("-").map(Number);
  const months = n.billing_period === "yearly" ? 12 : 1;
  const last = new Date(Date.UTC(year, month - 1 + months + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1 + months, Math.min(day, last))).toISOString().slice(0, 10);
}

function paymentForm(n) {
  showDialog("登记续费", [
    h("p", {class: "note"}, n.name + " · 当前到期日 " + n.due_date),
    h("div", {class: "form-grid"},
      field("付款日", "paid", {type: "date", value: localDate(state.now_ms), required: true}),
      field("续费后到期日", "due", {type: "date", value: suggestedDate(n), required: true}),
      field("金额", "amount", {type: "number", min: 0, step: "0.01", value: n.cost_minor == null ? "" : n.cost_minor / 100, required: true}),
      field("币种", "currency", {value: n.currency, maxlength: 3, required: true})),
    field("备注", "note", {rows: 2, maxlength: 500}),
  ], async form => {
    await api(path("nodes", n.id, "payments"), "POST", {
      paid_date: form.get("paid"), due_date: form.get("due"), amount: integer(form.get("amount"), 100),
      currency: form.get("currency"), note: form.get("note"),
    });
    await refresh();
    notice("已登记续费并更新到期日");
  });
}

async function paymentHistory(n) {
  try {
    const records = await api(path("nodes", n.id, "payments"));
    showDialog(n.name + " · 续费记录", table(["付款日", "续费后到期日", "金额", "备注"], records.map(p =>
      h("tr", {}, cell(p.paid_date, "numeric"), cell(p.due_date, "numeric"), cell(amount(p.amount, p.currency), "numeric"), cell(p.note || "—"))),
    "暂时没有付款记录"));
  } catch (err) { notice(err.message, true); }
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
    case "billing": billing(); break;
    default: dashboard();
  }
}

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
    topbar.hidden = false;
    await refresh();
  } else loginView();
} catch (err) {
  loginView(err.message);
}
