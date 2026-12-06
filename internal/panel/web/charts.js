import {h} from "./forms.js";

const accents = {blue:"#438bfa",teal:"#36cf99",violet:"#ac8bea",amber:"#edb164",red:"#ee7272",cyan:"#51b8da",lime:"#9dbd5d",pink:"#e18bbe",orange:"#e99c66",slate:"#90a0b8"};
const lightAccents = {blue:"#2764c3",teal:"#098060",violet:"#7953b0",amber:"#966019",red:"#b53a4e",cyan:"#187d99",lime:"#5c781b",pink:"#a74282",orange:"#a45725",slate:"#506780"};
const monitors = new Set();

export function clearCharts() {
  for (const monitor of monitors) monitor.disconnect();
  monitors.clear();
}

export function plot(root, data, series, options = {}) {
  const canvas = h("canvas", {role: "img", "aria-label": options.label || "监控历史曲线"});
  const tip = h("div", {class: "chart-tip", hidden: true});
  const colors = document.documentElement.dataset.theme === "light" ? lightAccents : accents;
  const style = getComputedStyle(root);
  const axis = style.getPropertyValue("--chart-axis").trim() || "#969696";
  const grid = style.getPropertyValue("--chart-grid").trim() || "#292929";
  if (root.previousElementSibling?.classList.contains("chart-legend")) root.previousElementSibling.remove();
  root.replaceChildren(canvas, tip);
  const ctx = canvas.getContext("2d");
  const points = data.points || [];
  const numbers = points.flatMap(p => series.map(item => p[item.key]).filter(Number.isFinite));
  root.dataset.samples = String(points.filter(p => series.some(item => Number.isFinite(p[item.key]))).length);
  canvas.dataset.series = series.map(s => s.key).join(",");
  if (!numbers.length) root.append(h("p", {class:"chart-empty",role:"status"}, options.empty || "所选时段暂无采样"));
  const value = options.format || (n => String(Math.round(n * 10) / 10));
  const times = new Intl.DateTimeFormat("zh-CN", {timeZone: options.timezone,
    ...(data.to_ms - data.from_ms > 28 * 3600000 ? {month: "numeric", day: "numeric"} : {hour: "2-digit", minute: "2-digit"})});
  const tipTime = new Intl.DateTimeFormat("zh-CN", {timeZone: options.timezone, month: "numeric", day: "numeric",
    hour: "2-digit", minute: "2-digit", second: "2-digit"});
  const legend = h("ul", {class: "chart-legend"}, series.map(item =>
    h("li", {}, h("span", {class: "swatch " + item.color, "aria-hidden": true}), item.label)));
  series.forEach((item,i) => {legend.children[i].firstChild.style.backgroundColor = colors[item.color]});
  root.before(legend);
  let cursor = null;
  function draw() {
    if (!root.isConnected) return;
    const width = root.clientWidth;
    const height = root.clientHeight;
    if (width < 2 || height < 2) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * scale;
    canvas.height = height * scale;
    ctx.scale(scale, scale);
    if (!numbers.length) {tip.hidden = true; return}
    let left = width < 420 ? 45 : 51;
    const right = width - 20;
    const top = 11;
    const bottom = height - 27;
    const range = Math.max(1000, data.to_ms - data.from_ms);
    const x = t => left + ((t - data.from_ms) / range) * (right - left);
    let upper = options.max ?? Math.max(1, ...numbers);
    const lower = options.min ?? Math.min(0, ...numbers);
    if (!options.max) {
      const magnitude = 10 ** Math.floor(Math.log10(upper));
      upper = Math.ceil(upper / magnitude * 2) / 2 * magnitude;
    }
    const y = n => bottom - ((n - lower) / Math.max(1, upper - lower)) * (bottom - top);
    ctx.font = "10px ui-monospace, monospace";
    for(let i=0;i<=4;i++)left=Math.max(left,Math.ceil(ctx.measureText(value(lower+(upper-lower)*i/4)).width)+10);
    ctx.fillStyle = axis;
    ctx.strokeStyle = grid;
    ctx.lineWidth = 1;
    ctx.textBaseline = "middle";
    ctx.textAlign = "right";
    for (let i = 0; i <= 4; i++) {
      const amount = lower + (upper - lower) * (i / 4);
      const px = y(amount);
      ctx.beginPath();
      ctx.moveTo(left, px);
      ctx.lineTo(right, px);
      ctx.stroke();
      ctx.fillText(value(amount), left - 7, px);
    }
    const marks = width > 580 ? 6 : 4;
    ctx.textAlign = "center";
    for (let i = 0; i <= marks; i++) {
      const t = data.from_ms + range * i / marks;
      ctx.fillText(times.format(t), x(t), bottom + 15);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(left, top, right - left, bottom - top + 1);
    ctx.clip();
    for (const item of series) {
      const chunks = [];
      let chunk = [];
      for (const p of points) {
        if (!Number.isFinite(p[item.key]) ||
            (chunk.length && p.at_ms - chunk[chunk.length - 1].at_ms > data.step_ms * 2.4)) {
          if (chunk.length) chunks.push(chunk);
          chunk = [];
        }
        if (Number.isFinite(p[item.key])) chunk.push(p);
      }
      if (chunk.length) chunks.push(chunk);
      ctx.strokeStyle = colors[item.color];
      ctx.lineWidth = 1.6;
      ctx.lineJoin = "round";
      for (const run of chunks) {
        if (run.length === 1) {
          ctx.fillStyle = colors[item.color];
          ctx.beginPath();
          ctx.arc(x(run[0].at_ms), y(run[0][item.key]), 2.2, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        if (item.fill) {
          const gradient = ctx.createLinearGradient(0, top, 0, bottom);
          gradient.addColorStop(0, colors[item.color] + "4b");
          gradient.addColorStop(1, colors[item.color] + "03");
          ctx.fillStyle = gradient;
          ctx.beginPath();
          ctx.moveTo(x(run[0].at_ms), bottom);
          for (const p of run) ctx.lineTo(x(p.at_ms), y(p[item.key]));
          ctx.lineTo(x(run[run.length - 1].at_ms), bottom);
          ctx.closePath();
          ctx.fill();
        }
        ctx.beginPath();
        ctx.moveTo(x(run[0].at_ms), y(run[0][item.key]));
        for (const p of run.slice(1)) ctx.lineTo(x(p.at_ms), y(p[item.key]));
        ctx.stroke();
      }
    }
    if (cursor !== null && cursor >= left && cursor <= right) {
      const at = data.from_ms + range * (cursor - left) / (right - left);
      const selected = points.reduce((chosen, p) =>
        chosen === null || Math.abs(p.at_ms - at) < Math.abs(chosen.at_ms - at) ? p : chosen, null);
      if (selected && Math.abs(selected.at_ms - at) <= Math.max(data.step_ms * 1.5, range / (right - left) * 7)) {
        ctx.strokeStyle = "#9db5d5";
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(x(selected.at_ms), top);
        ctx.lineTo(x(selected.at_ms), bottom);
        ctx.stroke();
        ctx.setLineDash([]);
        tip.replaceChildren(h("p", {}, tipTime.format(selected.at_ms)),
          series.map(item => h("p", {}, item.label + "  " + (Number.isFinite(selected[item.key]) ? value(selected[item.key]) : "—"))));
        tip.style.left = Math.min(right - 130, Math.max(left, x(selected.at_ms) + 9)) + "px";
        tip.style.top = "15px";
        tip.hidden = false;
      } else tip.hidden = true;
    } else tip.hidden = true;
    ctx.restore();
  }

  const size = new ResizeObserver(draw);
  monitors.add(size);
  size.observe(root);
  canvas.addEventListener("pointermove", event => { cursor = event.offsetX; draw(); });
  canvas.addEventListener("pointerleave", () => { cursor = null; draw(); });
  draw();
}
