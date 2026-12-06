import {h} from "./forms.js";
import {chartReadout} from "./chart-readout.js";

const accents = {blue:"#438bfa",teal:"#36cf99",violet:"#ac8bea",amber:"#edb164",red:"#ee7272",cyan:"#51b8da",lime:"#9dbd5d",pink:"#e18bbe",orange:"#e99c66",slate:"#90a0b8"};
const lightAccents = {blue:"#2764c3",teal:"#098060",violet:"#7953b0",amber:"#966019",red:"#b53a4e",cyan:"#187d99",lime:"#5c781b",pink:"#a74282",orange:"#a45725",slate:"#506780"};
const monitors = new Map();

export function clearCharts() {
  for (const dispose of monitors.values()) dispose();
  monitors.clear();
}

export function plot(root, data, series, options = {}) {
  monitors.get(root)?.();
  const label = options.label || root.closest("section")?.querySelector("h2")?.textContent || "监控历史曲线";
  const canvas = h("canvas", {role: "img", "aria-label": label});
  const colors = document.documentElement.dataset.theme === "light" ? lightAccents : accents;
  const style = getComputedStyle(root);
  const axis = style.getPropertyValue("--chart-axis").trim() || "#969696";
  const grid = style.getPropertyValue("--chart-grid").trim() || "#292929";
  if (root.previousElementSibling?.classList.contains("chart-legend")) root.previousElementSibling.remove();
  root.replaceChildren(canvas);
  const ctx = canvas.getContext("2d");
  const points = data.points || [];
  let samples=0,minimum=0,maximum=1;
  for(const point of points){
    let valid=false;
    for(const {key} of series)if(Number.isFinite(point[key])){minimum=Math.min(minimum,point[key]);maximum=Math.max(maximum,point[key]);valid=true}
    if(valid)samples++;
  }
  root.dataset.samples = String(samples);
  canvas.dataset.series = series.map(s => s.key).join(",");
  const allFailed=!samples&&points.length>0&&points.every(p=>(series.some(s=>s.key==="mean_ms")&&p.sent>0&&p.ok===0)||series.some(s=>p.failed_keys?.includes(s.key)));
  if (!samples) {
    root.append(h("p",{class:"chart-empty",role:"status"},allFailed?"所选时段 TCP 连接均失败，没有延迟读数":options.empty||"所选时段暂无采样"));
  }
  const value = options.format || (n => String(Math.round(n * 10) / 10));
  const times = new Intl.DateTimeFormat("zh-CN", {timeZone: options.timezone,
    ...(data.to_ms - data.from_ms > 28 * 3600000 ? {month: "numeric", day: "numeric"} : {hour: "2-digit", minute: "2-digit"})});

  const legend = h("ul", {class: "chart-legend"}, series.map(item =>
    h("li", {}, h("span", {class: "swatch " + item.color + (item.dash ? " dashed" : ""), "aria-hidden": true}), item.label)));
  series.forEach((item,i) => {legend.children[i].firstChild.style.backgroundColor = colors[item.color]});
  root.before(legend);
  const readout = samples || allFailed ? chartReadout(root,canvas,data,series,colors,value,options) : null;
  let geometry=null,drag=null;
  const band=h("div",{class:"chart-zoom-band",hidden:true});
  if(options.onZoom){root.append(band);canvas.classList.add("zoom-enabled")}
  const xAt=e=>Math.max(geometry.left,Math.min(geometry.right,e.clientX-canvas.getBoundingClientRect().left));
  const stopDrag=()=>{drag=null;band.hidden=true};
  canvas.addEventListener("pointerdown",e=>{if(!options.onZoom||!geometry||e.button!==0)return;e.preventDefault();drag={id:e.pointerId,start:xAt(e)};canvas.setPointerCapture(e.pointerId)});
  canvas.addEventListener("pointermove",e=>{if(drag?.id!==e.pointerId)return;const x=xAt(e);band.hidden=false;band.style.left=Math.min(x,drag.start)+"px";band.style.width=Math.abs(x-drag.start)+"px";band.style.top=geometry.top+"px";band.style.height=geometry.bottom-geometry.top+"px"});
  canvas.addEventListener("pointerup",e=>{if(drag?.id!==e.pointerId)return;const start=drag.start,end=xAt(e);stopDrag();if(Math.abs(end-start)<8)return;
    const time=px=>Math.round(data.from_ms+(px-geometry.left)*(data.to_ms-data.from_ms)/(geometry.right-geometry.left));options.onZoom(time(Math.min(start,end)),time(Math.max(start,end)))});
  canvas.addEventListener("pointercancel",stopDrag);
  canvas.addEventListener("keydown",e=>{if(e.key==="Escape")stopDrag()});
  function draw() {
    if (!root.isConnected) return;
    const width = root.clientWidth;
    const height = root.clientHeight;
    if (width < 2 || height < 2) return;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = width * scale;
    canvas.height = height * scale;
    ctx.scale(scale, scale);
    if (!samples && !allFailed) return;
    let left = width < 420 ? 45 : 51;
    const right = width - 20;
    const top = 11;
    const bottom = height - 27;
    const range = Math.max(1000, data.to_ms - data.from_ms);
    const x = t => left + ((t - data.from_ms) / range) * (right - left);
    let upper = options.max ?? maximum;
    const lower = options.min ?? minimum;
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
      if(samples)ctx.fillText(value(amount), left - 7, px);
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
      if(options.connectGaps&&chunks.length>1){
        ctx.setLineDash([3,4]);ctx.strokeStyle=colors[item.color];ctx.lineWidth=1;
        for(let i=1;i<chunks.length;i++){const a=chunks[i-1].at(-1),b=chunks[i][0];ctx.beginPath();ctx.moveTo(x(a.at_ms),y(a[item.key]));ctx.lineTo(x(b.at_ms),y(b[item.key]));ctx.stroke()}
        ctx.setLineDash([]);
      }
      ctx.strokeStyle = colors[item.color];
      ctx.setLineDash(item.dash || []);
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
    ctx.setLineDash([]);
    for(const mark of options.guides||[]){
      if(!Number.isFinite(mark.value)||mark.value<lower||mark.value>upper)continue;
      const pos=y(mark.value);ctx.setLineDash([3,4]);ctx.lineWidth=1;ctx.strokeStyle=colors[mark.color];ctx.beginPath();ctx.moveTo(left,pos);ctx.lineTo(right,pos);ctx.stroke();ctx.setLineDash([]);
      ctx.fillStyle=colors[mark.color];ctx.textAlign="right";ctx.fillText(mark.name,right-3,pos-5);
    }
    ctx.restore();
    geometry={width,height,left,right,top,bottom};readout?.resize(geometry);
  }

  const size = new ResizeObserver(draw);
  monitors.set(root,()=>{size.disconnect();readout?.dispose()});
  size.observe(root);
  draw();
}
