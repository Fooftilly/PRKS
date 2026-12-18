"use strict";
const SVG = "http://www.w3.org/2000/svg";
const COLORS = ["var(--series-1)", "var(--series-2)", "var(--series-3)", "var(--series-4)"];
// The top margin holds the unit and, below it, the change labels, clear of the bars.
const W = 960, H = 284, M = { top: 36, right: 12, bottom: 28, left: 48 };
const tooltip = document.getElementById("tooltip");

function el(tag, attrs, parent, ns) {
  const node = ns ? document.createElementNS(SVG, tag) : document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (key === "text") node.textContent = value; else node.setAttribute(key, value);
  }
  if (parent) parent.appendChild(node);
  return node;
}
const svgEl = (tag, attrs, parent) => el(tag, attrs, parent, true);
const fmt = (value, digits) => value === null || value === undefined ? "–"
  : Number(value).toLocaleString("en", { maximumFractionDigits: digits === undefined ? 1 : digits });

function showTip(event, title, rows) {
  tooltip.replaceChildren();
  el("div", { text: title }, tooltip);
  for (const [label, value] of rows) {
    const line = el("div", {}, tooltip);
    el("strong", { text: value }, line);
    line.appendChild(document.createTextNode(" " + label));
  }
  tooltip.style.display = "block";
  const x = Math.min(event.clientX + 14, window.innerWidth - tooltip.offsetWidth - 8);
  let y = event.clientY + 14;
  if (y + tooltip.offsetHeight > window.innerHeight - 8) y = event.clientY - 14 - tooltip.offsetHeight;
  tooltip.style.left = Math.max(8, x) + "px";
  tooltip.style.top = Math.max(8, Math.min(y, window.innerHeight - tooltip.offsetHeight - 8)) + "px";
}
const hideTip = () => { tooltip.style.display = "none"; };

// Four gridline steps of 1, 2 or 5 times a power of ten keep tick labels whole.
function niceMax(value) {
  if (!value) return 4;
  const raw = value / 4, power = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 5, 10]) if (m * power >= raw) return 4 * Math.max(1, m * power);
  return 40 * power;
}

function frame(svg, max, labels, unit, scale = 1) {
  const plotH = H - M.top - M.bottom;
  for (let i = 0; i <= 4; i++) {
    const y = M.top + plotH - plotH * i / 4;
    svgEl("line", { x1: M.left, x2: W - M.right, y1: y, y2: y, class: i ? "gridline" : "baseline" }, svg);
    svgEl("text", { x: M.left - 6, y: y + 4, "text-anchor": "end", text: fmt(max * i / 4 / scale, 0) }, svg);
  }
  svgEl("text", { x: 0, y: 10, text: unit }, svg);
  const every = Math.max(1, Math.ceil(labels.length / 10));
  labels.forEach((label, i) => {
    if (i % every) return;
    svgEl("text", { x: xAt(i, labels.length), y: H - 8, "text-anchor": "middle", text: /^\d{4}-/.test(label) ? label.slice(5) : label }, svg);
  });
}
function xAt(i, n) { return M.left + (W - M.left - M.right) * (n === 1 ? 0.5 : (i + 0.5) / n); }
function yAt(value, max) { const plotH = H - M.top - M.bottom; return M.top + plotH - plotH * value / max; }

// Drawn last, above the marks; the hover targets below stay reachable.
function markChanges(parent, svg, days, changes) {
  const layer = svgEl("g", { "pointer-events": "none" }, svg);
  // One numbered key per date, in two rows of the top margin: keys of consecutive dates alternate rows.
  const dates = [...new Set(changes.map(change => change.date))].filter(date => days.includes(date)).sort((a, b) => days.indexOf(a) - days.indexOf(b));
  const rows = [[], []];
  dates.forEach((date, k) => {
    const x = xAt(days.indexOf(date), days.length);
    svgEl("line", { x1: x, x2: x, y1: M.top - 20, y2: H - M.bottom, class: "change" }, layer);
    const key = svgEl("text", { x, y: M.top - 4, "text-anchor": "middle", class: "change-key", text: String(k + 1) }, layer);
    const half = key.getBBox().width / 2 + 2;
    const free = rows.findIndex(row => row.every(([from, to]) => x + half < from || x - half > to));
    const row = free < 0 ? 0 : free;
    rows[row].push([x - half, x + half]);
    key.setAttribute("y", M.top - 4 - row * 11);
  });
  if (!dates.length) return;
  const list = el("ol", { class: "change-list" }, parent);
  dates.forEach(date => el("li", {
    text: `${date}: ${changes.filter(change => change.date === date).map(change => change.label).join("; ")}`,
  }, list));
}

function chartName(parent, unit) {
  const heading = parent.closest("section").querySelector("h2");
  return `${heading.textContent}, in ${unit}. The table below the chart has the values.`;
}

function legend(parent, series) {
  if (series.length < 2) return;
  const box = el("div", { class: "legend" }, parent);
  series.forEach((s, i) => {
    const item = el("span", {}, box);
    // A style attribute needs 'unsafe-inline' in the page's CSP; a CSSOM property does not.
    el("i", {}, item).style.background = s.color || COLORS[i];
    item.appendChild(document.createTextNode(s.label));
  });
}

function table(parent, header, rows) {
  const details = el("details", {}, parent);
  el("summary", { text: "Table" }, details);
  const t = el("table", {}, el("div", { class: "table-scroll" }, details));
  const head = el("tr", {}, el("thead", {}, t));
  header.forEach(h => el("th", { text: h }, head));
  const body = el("tbody", {}, t);
  rows.forEach(row => { const tr = el("tr", {}, body); row.forEach(c => el("td", { text: c }, tr)); });
}

function lineChart(parent, days, series, unit, changes, first = "Day") {
  legend(parent, series);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": chartName(parent, unit) }, parent);
  const max = niceMax(Math.max(0, ...series.flatMap(s => s.values.filter(v => v !== null))));
  frame(svg, max, days, unit);
  series.forEach((s, k) => {
    let d = "";
    s.values.forEach((v, i) => {
      if (v === null) return;
      d += (d && s.values[i - 1] !== null ? "L" : "M") + xAt(i, days.length) + " " + yAt(v, max);
    });
    svgEl("path", { d, fill: "none", stroke: s.color || COLORS[k], "stroke-width": 2, "stroke-linejoin": "round" }, svg);
    const alone = i => (i === 0 || s.values[i - 1] === null) && (i === s.values.length - 1 || s.values[i + 1] === null);
    s.values.forEach((v, i) => { if (v !== null && (days.length <= 31 || alone(i))) svgEl("circle", { cx: xAt(i, days.length), cy: yAt(v, max), r: 3, fill: s.color || COLORS[k], stroke: "var(--surface-1)", "stroke-width": 2 }, svg); });
  });
  const cross = svgEl("line", { y1: M.top, y2: H - M.bottom, class: "crosshair", visibility: "hidden" }, svg);
  const hit = svgEl("rect", { x: M.left, y: M.top, width: W - M.left - M.right, height: H - M.top - M.bottom, fill: "transparent" }, svg);
  hit.addEventListener("pointermove", event => {
    const box = svg.getBoundingClientRect();
    const x = (event.clientX - box.left) * W / box.width;
    const i = Math.max(0, Math.min(days.length - 1, Math.round((x - M.left) / ((W - M.left - M.right) / days.length) - 0.5)));
    cross.setAttribute("x1", xAt(i, days.length)); cross.setAttribute("x2", xAt(i, days.length));
    cross.setAttribute("visibility", "visible");
    showTip(event, days[i], series.map(s => [s.label, fmt(s.values[i])]));
  });
  hit.addEventListener("pointerleave", () => { cross.setAttribute("visibility", "hidden"); hideTip(); });
  markChanges(parent, svg, days, changes);
  table(parent, [first, ...series.map(s => s.label)], days.map((d, i) => [d, ...series.map(s => fmt(s.values[i]))]));
}

function stackRows(series, i, total, extra, scale, digits) {
  return [
    ...series.filter(s => s.values[i]).map(s => [s.label, fmt(s.values[i] / scale, digits)]),
    ["total", fmt(total === null ? null : total / scale, digits)],
    ...(extra && extra.values[i] != null ? [[extra.label, fmt(extra.values[i], 0)]] : []),
  ];
}

// extra: { label, values } shown in the tooltip and the table, outside the stack.
// scale: units of the values per unit shown, so values stay exact until the text rounds them.
function stackedBars(parent, days, series, unit, changes, { labels, extra, digits = 0, scale = 1 } = {}) {
  legend(parent, series);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": chartName(parent, unit) }, parent);
  const totals = days.map((_, i) => series.every(s => s.values[i] === null) ? null : series.reduce((sum, s) => sum + (s.values[i] || 0), 0));
  const max = niceMax(Math.max(0, ...totals) / scale) * scale;
  frame(svg, max, labels || days, unit, scale);
  const slot = (W - M.left - M.right) / days.length;
  const width = Math.max(2, Math.min(28, slot * 0.7));
  days.forEach((day, i) => {
    let base = 0;
    series.forEach((s, k) => {
      const v = s.values[i] || 0;
      if (!v) return;
      const y0 = yAt(base, max), y1 = yAt(base + v, max);
      // The surface gap must not hide a small value.
      const height = Math.max(2, y0 - y1 - 2);
      svgEl("rect", { x: xAt(i, days.length) - width / 2, y: y1, width, height, fill: s.color || COLORS[k] }, svg);
      base += v;
    });
  });
  // One target per day: small segments can share pixels, so no segment has its own tooltip.
  days.forEach((day, i) => {
    if (totals[i] === null && !(extra && extra.values[i])) return;
    const hit = svgEl("rect", { x: xAt(i, days.length) - slot / 2, y: M.top, width: slot, height: H - M.top - M.bottom, fill: "transparent" }, svg);
    hit.addEventListener("pointermove", event => showTip(event, (labels || days)[i], stackRows(series, i, totals[i], extra, scale, digits)));
    hit.addEventListener("pointerleave", hideTip);
  });
  markChanges(parent, svg, days, changes);
  table(parent, [labels ? "Hour (UTC)" : "Day", ...series.map(s => s.label), "Total", ...(extra ? [extra.label] : [])],
    days.map((d, i) => [(labels || days)[i], ...series.map(s => fmt(s.values[i] === null ? null : s.values[i] / scale, digits)),
      fmt(totals[i] === null ? null : totals[i] / scale, digits),
      ...(extra ? [fmt(extra.values[i], 0)] : [])]));
}

function section(title, subtitle) {
  const box = el("section", {}, document.getElementById("views"));
  el("h2", { text: title }, box);
  el("p", { class: "sub", text: subtitle }, box);
  return box;
}

function tile(label, value) {
  const box = el("div", { class: "tile" }, document.getElementById("tiles"));
  el("div", { class: "label", text: label }, box);
  el("div", { class: "value", text: value }, box);
}

function dayRange(first, last) {
  const days = [];
  for (let d = new Date(first + "T00:00:00Z"); d <= new Date(last + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + 1)) {
    days.push(d.toISOString().slice(0, 10));
  }
  return days;
}

function render(data) {
  const days = dayRange(data.first, data.last);
  document.getElementById("range").textContent = !data.stored_days ? `No stored days from ${data.first} to ${data.last}` :
    `${data.first} to ${data.last}, ${data.stored_days} stored days` +
    (data.incomplete_days.length ? `, ${data.incomplete_days.length} incomplete` : "");

  const recent = data.waits.recent;
  tile(`Median wait per push, last ${recent.days} days`, recent.pushes ? fmt(recent.p50) + " min" : "–");
  tile("Test Gate runs per pull request (median / p90)", `${fmt(data.pushes_per_pr.p50, 0)} / ${fmt(data.pushes_per_pr.p90, 0)}`);
  const lastGate = data.waits.last_gate;
  const leaders = lastGate.filter(([, count]) => lastGate.length && count === lastGate[0][1]);
  tile("Gate that finishes last most often", leaders.length ? leaders.map(([name]) => name.replace(".yml", "")).join(" / ") : "–");

  let box = section("Wait per push", "A pull request push until its last gate finished, first attempts that ran to the end only.");
  lineChart(box, days, [
    { label: "median", values: days.map(d => data.waits.days[d] ? data.waits.days[d].p50 : null) },
    { label: "p90", values: days.map(d => data.waits.days[d] ? data.waits.days[d].p90 : null) },
  ], "minutes", data.changes);

  box = section("Gate runner-minutes", "Job minutes of the gate workflows by how the run ended. Waste is superseded, cancelled, deferred or unread; failures are failed, flaky, infrastructure or regression; unclassified is measured time of runs whose class is not known. Runs whose jobs were not read have no minutes here: the table counts them.");
  const filters = el("label", { class: "filters", text: "Gate " }, box);
  const select = el("select", {}, filters);
  ["all", ...data.gates].forEach(g => el("option", { value: g, text: g === "all" ? "All gates" : g }, select));
  const holder = el("div", {}, box);
  const draw = () => {
    holder.replaceChildren();
    const rows = data.runner_seconds[select.value] || {};
    stackedBars(holder, days, ["useful", "waste", "failures", "unclassified"].map((key, k) => ({
      label: ["passed", "waste", "failures", "unclassified"][k], values: days.map(d => rows[d] ? rows[d][key] : null),
      color: key === "unclassified" ? "var(--unknown)" : undefined,
    })), "runner-minutes", data.changes, {
      extra: { label: "runs not measured", values: days.map(d => rows[d] ? rows[d].unmeasured : null) },
      digits: 1, scale: 60,
    });
  };
  select.addEventListener("change", draw);
  draw();

  box = section("Queue time by hour", `Gate jobs of the last ${data.queue.days} days: seconds from job creation to start, by the UTC hour it started. Long queues at busy hours point to the concurrent-job limit.`);
  const hours = data.queue.hours;
  lineChart(box, hours.map(h => String(h.hour).padStart(2, "0") + ":00"), [
    { label: "median", values: hours.map(h => h.p50) },
    { label: "p90", values: hours.map(h => h.p90) },
  ], "seconds", [], "Hour (UTC)");

  box = section("E2E plan mix", "Passed pull request runs of the Full E2E Gate by what they ran. Unknown runs had no job read, or were re-runs that kept an earlier attempt's plan, so their plan is not known.");
  stackedBars(box, days, ["full", "affected", "docs-only", "other", "unknown"].map(key => ({
    label: key, values: days.map(d => data.plans[d] ? data.plans[d][key] : null),
    color: key === "unknown" ? "var(--unknown)" : undefined,
  })), "runs", data.changes);

  box = section("Gate triggers", "Gate runs per day by event. Manual dispatches compete with pull request runs for runner slots.");
  lineChart(box, days, [
    { label: "pull request", values: days.map(d => data.triggers[d] ? data.triggers[d].pull_request : null) },
    { label: "manual dispatch", values: days.map(d => data.triggers[d] ? data.triggers[d].workflow_dispatch : null) },
    { label: "other", values: days.map(d => data.triggers[d] ? data.triggers[d].other : null) },
  ], "runs", data.changes);

  box = section("Flaky and infrastructure failures", "Gate runs per day that failed and then passed on a re-run or in a later run of the same SHA and scope, or failed in setup, on a timeout or at startup.");
  lineChart(box, days, [
    { label: "flaky", values: days.map(d => data.reliability[d] ? data.reliability[d].flaky : null) },
    { label: "infrastructure", values: days.map(d => data.reliability[d] ? data.reliability[d].infrastructure : null) },
  ], "runs", data.changes);
}

fetch("data.json").then(r => r.json()).then(render).catch(error => {
  document.getElementById("range").textContent = "Could not load data.json: " + error;
});
