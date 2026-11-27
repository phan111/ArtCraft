// "Match look": take the colour look of a reference photo and turn it into
//  - a rough preset (exposure, contrast, tone, white balance, saturation, split toning) that is
//    sent to LightCraft (develop sliders + a saved preset) or FilmCraft (Lumetri on the clips),
//  - a .cube 3D LUT (a full colour transfer, MKL in Lab) and an .xmp preset to download for other
//    programs (Lightroom, Camera Raw, Resolve, PhotoCraft…).
// Everything runs in the browser.

const HUB = window.CraftHub;
const $ = (s, el = document) => el.querySelector(s);
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const round = (v, d = 0) => { const k = 10 ** d; return Math.round(v * k) / k; };

// ------------------------------------------------------------------ colour math (sRGB D65 ↔ Lab)
const toLin = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = c => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const Xn = 0.95047, Zn = 1.08883;
const f = t => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
const fi = t => (t ** 3 > 216 / 24389 ? t ** 3 : (116 * t - 16) / (24389 / 27));
function rgb2lab(r, g, b) { // 0..1
  r = toLin(r); g = toLin(g); b = toLin(b);
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / Xn;
  const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
  const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / Zn;
  const fx = f(x), fy = f(y), fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}
function lab2rgb(L, a, b) {
  const fy = (L + 16) / 116, fx = fy + a / 500, fz = fy - b / 200;
  const x = fi(fx) * Xn, y = fi(fy), z = fi(fz) * Zn;
  const r = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const g = -0.9692660 * x + 1.8760108 * y + 0.0415560 * z;
  const bb = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [clamp(toSrgb(clamp(r, 0, 1)), 0, 1), clamp(toSrgb(clamp(g, 0, 1)), 0, 1), clamp(toSrgb(clamp(bb, 0, 1)), 0, 1)];
}
const Yof = L => ((L + 16) / 116) ** 3;

// ------------------------------------------------------------------ small 3×3 linear algebra
function eigSym(m) { // Jacobi: returns {vals, vecs (columns)}
  const a = m.map(r => r.slice()), v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let it = 0; it < 50; it++) {
    let p = 0, q = 1, max = Math.abs(a[0][1]);
    if (Math.abs(a[0][2]) > max) { p = 0; q = 2; max = Math.abs(a[0][2]); }
    if (Math.abs(a[1][2]) > max) { p = 1; q = 2; max = Math.abs(a[1][2]); }
    if (max < 1e-10) break;
    const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
    const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
    for (let k = 0; k < 3; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
    for (let k = 0; k < 3; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
    for (let k = 0; k < 3; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
  }
  return { vals: [a[0][0], a[1][1], a[2][2]], vecs: v };
}
const mul = (A, B) => A.map((r, i) => [0, 1, 2].map(j => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
function powSym(m, p) { // m^p for a symmetric positive matrix
  const { vals, vecs } = eigSym(m);
  const d = vals.map(x => Math.max(x, 1e-4) ** p);
  return [0, 1, 2].map(i => [0, 1, 2].map(j => vecs[i][0] * d[0] * vecs[j][0] + vecs[i][1] * d[1] * vecs[j][1] + vecs[i][2] * d[2] * vecs[j][2]));
}

// ------------------------------------------------------------------ image statistics
async function loadImage(src, max = 480) {
  const img = new Image(); img.src = src; await img.decode();
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
  const g = c.getContext("2d", { willReadFrequently: true }); g.drawImage(img, 0, 0, c.width, c.height);
  return { img, data: g.getImageData(0, 0, c.width, c.height) };
}
function labPixels(id) {
  const d = id.data, n = d.length / 4, out = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { const l = rgb2lab(d[i * 4] / 255, d[i * 4 + 1] / 255, d[i * 4 + 2] / 255); out[i * 3] = l[0]; out[i * 3 + 1] = l[1]; out[i * 3 + 2] = l[2]; }
  return out;
}
function stats(lab) {
  const n = lab.length / 3, mean = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) mean[c] += lab[i * 3 + c];
  mean.forEach((_, c) => (mean[c] /= n));
  const cov = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  const Ls = new Float32Array(n); let chroma = 0;
  for (let i = 0; i < n; i++) {
    const d0 = lab[i * 3] - mean[0], d1 = lab[i * 3 + 1] - mean[1], d2 = lab[i * 3 + 2] - mean[2], dd = [d0, d1, d2];
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) cov[r][c] += dd[r] * dd[c];
    Ls[i] = lab[i * 3]; chroma += Math.hypot(lab[i * 3 + 1], lab[i * 3 + 2]);
  }
  cov.forEach(r => r.forEach((_, c) => (r[c] /= n)));
  const sorted = Float32Array.from(Ls).sort(), pct = q => sorted[Math.min(n - 1, Math.floor(q * n))];
  // average colour of the darkest and brightest thirds (split toning)
  const lo = pct(0.33), hi = pct(0.67); const sh = [0, 0, 0], hl = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const L = lab[i * 3];
    if (L <= lo) { sh[0] += lab[i * 3 + 1]; sh[1] += lab[i * 3 + 2]; sh[2]++; }
    if (L >= hi) { hl[0] += lab[i * 3 + 1]; hl[1] += lab[i * 3 + 2]; hl[2]++; }
  }
  return { mean, cov, sd: Math.sqrt(cov[0][0]), chroma: chroma / n, p: { 2: pct(0.02), 10: pct(0.1), 50: pct(0.5), 90: pct(0.9), 98: pct(0.98) },
    shadow: [sh[0] / Math.max(1, sh[2]), sh[1] / Math.max(1, sh[2])], highlight: [hl[0] / Math.max(1, hl[2]), hl[1] / Math.max(1, hl[2])] };
}
// A typical, neutral photo: used when no target photo is given.
const NEUTRAL = { mean: [50, 0, 6], cov: [[480, 0, 0], [0, 90, 0], [0, 0, 160]], sd: 22, chroma: 16, p: { 2: 5, 10: 15, 50: 50, 90: 82, 98: 94 }, shadow: [0, 2], highlight: [0, 8] };

// ------------------------------------------------------------------ the look
function colourTransfer(src, ref) { // MKL in Lab: x' = T(x − μs) + μr
  const As = powSym(src.cov, 0.5), Asi = powSym(src.cov, -0.5);
  const T = mul(mul(Asi, powSym(mul(mul(As, ref.cov), As), 0.5)), Asi);
  return { T, ms: src.mean, mr: ref.mean };
}
function applyLab(tr, L, a, b, k) {
  const d = [L - tr.ms[0], a - tr.ms[1], b - tr.ms[2]];
  const o = [0, 1, 2].map(i => tr.T[i][0] * d[0] + tr.T[i][1] * d[1] + tr.T[i][2] * d[2] + tr.mr[i]);
  return [clamp(L + k * (o[0] - L), 0, 100), a + k * (o[1] - a), b + k * (o[2] - b)];
}

// Rough slider values (Lightroom-like units) from the two photos' statistics.
function presetFrom(src, ref, k) {
  const s = v => v * k;
  const ev = Math.log2(Yof(ref.p[50]) / Yof(src.p[50]));
  const hiSpread = (ref.p[98] - ref.p[50]) - (src.p[98] - src.p[50]);
  const loSpread = (ref.p[50] - ref.p[2]) - (src.p[50] - src.p[2]);
  const lift = ref.p[2] - src.p[2] - (ref.p[50] - src.p[50]) * 0.3;
  const dA = ref.mean[1] - src.mean[1], dB = ref.mean[2] - src.mean[2];
  const satRatio = (ref.chroma + 1) / (src.chroma + 1);
  const tone = (v, m) => { const off = [v[0] - m[1], v[1] - m[2]]; return { hue: (Math.atan2(off[1], off[0]) * 180 / Math.PI + 360) % 360, sat: clamp(Math.hypot(...off) * 3, 0, 60), off }; };
  const sh = tone(ref.shadow, ref.mean), hl = tone(ref.highlight, ref.mean);
  return {
    exposure: round(clamp(s(ev * 0.85), -2, 2), 2),
    contrast: round(clamp(s((ref.sd / src.sd - 1) * 120), -70, 70)),
    highlights: round(clamp(s(hiSpread * 2.5), -80, 80)),
    shadows: round(clamp(s(-loSpread * 2.5), -80, 80)),
    blacks: round(clamp(s(lift * 3), -60, 60)),
    temperature: round(clamp(s(dB * 3), -100, 100)),   // + warmer (b* = blue↔yellow)
    tint: round(clamp(s(dA * 3), -100, 100)),          // + magenta (a* = green↔magenta)
    // Gentle: a strongly negative pair (saturation + vibrance) reads as black and white.
    saturation: round(clamp(s((satRatio - 1) * 50), -50, 50)),
    vibrance: round(clamp(s((satRatio - 1) * 30), -40, 40)),
    monoReference: ref.chroma < 5,
    fade: round(clamp(s(lift * 2.5), 0, 60)),
    shadowTone: { hue: round(sh.hue), sat: round(s(sh.sat)), off: sh.off.map(v => v * k) },
    highlightTone: { hue: round(hl.hue), sat: round(s(hl.sat)), off: hl.off.map(v => v * k) },
  };
}

// ------------------------------------------------------------------ outputs
function cubeText(tr, k, name, size = 33) {
  const lines = [`TITLE "${name.replace(/"/g, "")}"`, `# Craft Hub look (MKL colour transfer in Lab, strength ${Math.round(k * 100)}%)`, `LUT_3D_SIZE ${size}`, "DOMAIN_MIN 0 0 0", "DOMAIN_MAX 1 1 1"];
  for (let b = 0; b < size; b++) for (let g = 0; g < size; g++) for (let r = 0; r < size; r++) {
    const [L, a, bb] = rgb2lab(r / (size - 1), g / (size - 1), b / (size - 1));
    const o = lab2rgb(...applyLab(tr, L, a, bb, k));
    lines.push(`${o[0].toFixed(6)} ${o[1].toFixed(6)} ${o[2].toFixed(6)}`);
  }
  return lines.join("\n") + "\n";
}
function xmpText(p, name) {
  const crs = {
    PresetType: "Normal", Exposure2012: p.exposure.toFixed(2), Contrast2012: p.contrast, Highlights2012: p.highlights, Shadows2012: p.shadows,
    Blacks2012: p.blacks, IncrementalTemperature: p.temperature, IncrementalTint: p.tint, Saturation: p.saturation, Vibrance: p.vibrance,
    SplitToningShadowHue: p.shadowTone.hue, SplitToningShadowSaturation: p.shadowTone.sat,
    SplitToningHighlightHue: p.highlightTone.hue, SplitToningHighlightSaturation: p.highlightTone.sat, SplitToningBalance: 0,
    HasSettings: "True", ProcessVersion: "11.0",
  };
  const id = crypto.randomUUID?.().toUpperCase() || String(Date.now());
  return `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="Craft Hub">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
   crs:Version="15.0" crs:UUID="${id}" crs:SupportsAmount="False" crs:SupportsColor="True" crs:SupportsMonochrome="False"
${Object.entries(crs).map(([k, v]) => `   crs:${k}="${v}"`).join("\n")}>
   <crs:Name><rdf:Alt><rdf:li xml:lang="x-default">${esc(name)}</rdf:li></rdf:Alt></crs:Name>
   <crs:Group><rdf:Alt><rdf:li xml:lang="x-default">Craft Hub</rdf:li></rdf:Alt></crs:Group>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
`;
}
function download(name, text, type) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ------------------------------------------------------------------ sending to the apps
async function appApi(app, ms = 90000) {
  HUB.openApp(app);
  const t0 = Date.now();
  for (;;) {
    let api = null; try { api = HUB.frameOf(app)?.contentWindow?.[app]; } catch {}
    if (api) return api;
    if (Date.now() - t0 > ms) throw new Error("แอปยังโหลดไม่เสร็จ");
    await new Promise(r => setTimeout(r, 400));
  }
}

async function toLightCraft(p, name, opt = {}) {
  const api = await appApi("lightcraft");
  const cmd = async (id, prm) => { const v = await api.command(id, JSON.stringify(prm)); return typeof v === "string" ? (v ? JSON.parse(v) : null) : v; };
  // Without `ids` LightCraft edits every selected photo (after an import that is all of them):
  // name the photos explicitly — the active one, or the selection when asked for.
  const sel = (await cmd("library.state", {}))?.selection || {};
  const ids = opt.allSelected ? (sel.ids || []) : (sel.active != null ? [sel.active] : []);
  if (!ids.length) throw new Error("เปิดหรือเลือกรูปใน LightCraft ก่อน แล้วกดส่งอีกครั้ง");
  const controls = await cmd("develop.controls", {});
  const now = Object.fromEntries(controls.map(c => [c.id, c.value]));
  const values = {
    "light.exposure": p.exposure, "light.contrast": p.contrast, "light.highlights": p.highlights, "light.shadows": p.shadows,
    "light.blacks": p.blacks, "wb.temp": clamp(round((now["wb.temp"] ?? 6500) * 2 ** (p.temperature / 100)), 2000, 50000), "wb.tint": clamp(p.tint, -150, 150),
    "color.saturation": p.saturation, "color.vibrance": p.vibrance,
    "grading.shadows.hue": p.shadowTone.hue, "grading.shadows.sat": p.shadowTone.sat,
    "grading.highlights.hue": p.highlightTone.hue, "grading.highlights.sat": p.highlightTone.sat,
  };
  // What each photo had before, to put back with "restore" (values and the white balance mode:
  // setting a temperature turns "As Shot" into "Custom").
  const before = [];
  for (const id of ids) {
    let g = null; try { g = await cmd("develop.get", { id }); } catch {}
    const old = g ? flattenDevelop(g) : (id === sel.active ? now : {});
    before.push({ id, wbMode: g?.wb?.mode, values: Object.fromEntries(Object.keys(values).map(k => [k, old[k] ?? defaultOf(controls, k)])) });
  }
  await cmd("develop.set", { values, ids });
  let preset = null;
  if (opt.savePreset) {
    if (sel.active != null && !ids.includes(sel.active)) await cmd("library.select", { ids: [ids[0]], active: ids[0] });
    try { preset = await cmd("preset.create", { name, group: "Craft Hub" }); } catch {}
  }
  const undo = async () => {
    const keep = (await cmd("library.state", {}))?.selection || sel;
    for (const b of before) {
      await cmd("develop.set", { values: b.values, ids: [b.id] });
      if (b.wbMode && b.wbMode !== "custom") {
        // develop.wb acts on the selection: select the photo alone for it
        await cmd("library.select", { ids: [b.id], active: b.id });
        await cmd("develop.wb", { mode: b.wbMode });
      }
    }
    if (keep.ids?.length) await cmd("library.select", { ids: keep.ids, active: keep.active ?? keep.ids[0] });
  };
  return { ids, values, preset, undo };
}
const defaultOf = (controls, id) => controls.find(c => c.id === id)?.default ?? 0;
// develop.get → {"light.exposure": …} for the controls we set
function flattenDevelop(g) {
  const out = {};
  const L = g.light || {}, C = g.color || {}, W = g.wb || {}, G = g.grading || {};
  const put = (k, v) => { if (typeof v === "number") out[k] = v; };
  put("light.exposure", L.exposure); put("light.contrast", L.contrast); put("light.highlights", L.highlights);
  put("light.shadows", L.shadows); put("light.blacks", L.blacks);
  put("wb.temp", W.temp ?? W.temperature); put("wb.tint", W.tint);
  put("color.saturation", C.saturation); put("color.vibrance", C.vibrance);
  put("grading.shadows.hue", G.shadows?.hue); put("grading.shadows.sat", G.shadows?.sat ?? G.shadows?.saturation);
  put("grading.highlights.hue", G.highlights?.hue); put("grading.highlights.sat", G.highlights?.sat ?? G.highlights?.saturation);
  return out;
}

function tintHex(off, strength = 1.6) {
  const [r, g, b] = lab2rgb(53.39, clamp(off[0] * strength, -40, 40), clamp(off[1] * strength, -40, 40));
  return "#" + [r, g, b].map(v => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
}
async function toFilmCraft(p) {
  const api = await appApi("filmcraft");
  const ins = await api.inspect();
  const seq = await api.execute("sequence.inspect", {});
  const videoClips = new Set((seq.video || []).flatMap(t => (t.items || []).map(i => i.clip)));
  let clips = (ins.selection || []).filter(id => videoClips.has(id));
  if (!clips.length) throw new Error("เลือกคลิปวิดีโอใน FilmCraft ก่อน (แตะคลิปในไทม์ไลน์ ใช้ ⇧ เลือกหลายคลิป) แล้วกดส่งอีกครั้ง");
  const params = {
    exposure: p.exposure, contrast: p.contrast, highlights: p.highlights, shadows: p.shadows, blacks: p.blacks,
    temperature: p.temperature, tint: p.tint, saturation: clamp(100 + p.saturation, 0, 200), vibrance: p.vibrance,
    faded_film: p.fade, shadow_tint: tintHex(p.shadowTone.off), highlight_tint: tintHex(p.highlightTone.off),
  };
  for (const clip of clips) {
    let s = await api.execute("sequence.inspect", {});
    let item = (s.video || []).flatMap(t => t.items || []).find(i => i.clip === clip);
    let idx = item.effects.findIndex(e => e.effect === "lumetri");
    if (idx < 0) { const r = await api.execute("effects.apply", { clips: [clip], effect: "lumetri" }); idx = r.applied?.[0]?.index ?? -1; }
    if (idx < 0) throw new Error("ใส่ Lumetri Color ให้คลิปไม่สำเร็จ");
    for (const [param, value] of Object.entries(params)) await api.execute("effects.setParam", { clip, effect: idx, param, value });
  }
  return { clips, params };
}

async function filmcraftFrame() {
  const api = await appApi("filmcraft");
  let shot = null;
  for (const panel of ["program", "Program", "monitor.program"]) { try { shot = await api.screenshot({ panel }); if (shot) break; } catch {} }
  if (!shot) shot = await api.screenshot({});
  const b64 = shot?.pngBase64 || shot?.png; if (!b64) throw new Error("ดึงภาพจาก FilmCraft ไม่ได้");
  return `data:image/png;base64,${b64}`;
}

// ------------------------------------------------------------------ UI
const ui = document.createElement("div");
ui.id = "look"; ui.hidden = true;
ui.innerHTML = `
<div class="lk-card" role="dialog" aria-label="จับโทนจากภาพ">
  <header><strong>🎨 จับโทนจากภาพ</strong><span class="sp"></span><button data-x title="ปิด">✕</button></header>
  <div class="lk-body">
    <div class="lk-inputs">
      <label class="lk-drop" data-slot="ref"><input type="file" accept="image/*" hidden><span>① ภาพต้นแบบ<br><small>โทนที่อยากได้</small></span></label>
      <label class="lk-drop" data-slot="tgt"><input type="file" accept="image/*" hidden><span>② ภาพของคุณ<br><small>ไม่ใส่ก็ได้ (ใช้ค่ากลาง)</small></span></label>
    </div>
    <div class="lk-row"><button data-fcframe class="lk-btn">🎞 ใช้เฟรมปัจจุบันจาก FilmCraft เป็นภาพ ②</button></div>
    <div class="lk-preview" hidden>
      <div class="lk-compare"><canvas></canvas><div class="lk-split"></div><span class="lk-tag l">ก่อน</span><span class="lk-tag r">หลัง (LUT)</span></div>
      <label class="lk-strength">ความแรง <input type="range" min="0" max="100" value="75"><output>75%</output></label>
      <details class="lk-values"><summary>ค่าที่ดึงได้ (preset คร่าว ๆ)</summary><div class="lk-grid"></div></details>
      <label class="lk-name">ชื่อ <input value="Craft Look" maxlength="60"></label>
      <div class="lk-opts">
        <label><input type="checkbox" data-opt="allSelected"> LightCraft: ใช้กับ<b>ทุกรูปที่เลือก</b> (ปกติใช้เฉพาะรูปที่เปิดอยู่)</label>
        <label><input type="checkbox" data-opt="savePreset"> LightCraft: บันทึกเป็น preset ด้วย</label>
      </div>
      <p class="lk-warn" hidden>⚠ ภาพต้นแบบเกือบเป็นขาวดำ: ผลจะซีดลงมาก ถ้าไม่ได้อยากได้ภาพขาวดำ ให้ลดความแรง หรือเลือกภาพต้นแบบที่มีสี</p>
      <div class="lk-actions">
        <button data-send="lightcraft" class="lk-btn primary">→ LightCraft</button>
        <button data-send="filmcraft" class="lk-btn primary">→ FilmCraft (คลิปที่เลือก)</button>
        <button data-dl="cube" class="lk-btn">⬇ .cube (LUT)</button>
        <button data-dl="xmp" class="lk-btn">⬇ .xmp (Lightroom)</button>
      </div>
      <p class="lk-msg" aria-live="polite"></p>
      <button data-undo class="lk-btn" hidden>↶ คืนค่ารูปเดิมใน LightCraft</button>
      <p class="lk-hint">LightCraft: ตั้งค่าสไลเดอร์ให้รูปที่เปิดอยู่ (หรือทุกรูปที่เลือก ถ้าติ๊กไว้) · FilmCraft: ใส่ Lumetri Color ให้คลิปที่เลือก ·
        .cube ใช้ได้กับ Lightroom (Profile), Camera Raw, Resolve, PhotoCraft (Color Lookup) · preset เป็นค่าโดยประมาณ ปรับต่อเองได้</p>
    </div>
  </div>
</div>`;
document.body.appendChild(ui);

const state = { ref: null, tgt: null, refStats: null, tgtStats: null, tr: null, preset: null, k: 0.75, split: 0.5 };
const msg = (t, err) => { const m = $(".lk-msg", ui); m.textContent = t; m.classList.toggle("err", !!err); };

async function setSlot(slot, src) {
  const { img, data } = await loadImage(src);
  state[slot] = { src, img, data };
  state[slot + "Stats"] = stats(labPixels(data));
  const drop = $(`[data-slot="${slot}"]`, ui);
  drop.style.backgroundImage = `url("${src}")`; drop.classList.add("has");
  recompute();
}
function recompute() {
  if (!state.ref) return;
  const src = state.tgtStats || NEUTRAL;
  state.tr = colourTransfer(src, state.refStats);
  state.preset = presetFrom(src, state.refStats, state.k);
  $(".lk-preview", ui).hidden = false;
  drawPreview(); renderValues();
}
let previewBase = null;
async function drawPreview() {
  const cv = $(".lk-compare canvas", ui);
  const base = state.tgt || state.ref;
  if (!previewBase || previewBase.src !== base.src) {
    const { data } = await loadImage(base.src, 900);
    previewBase = { src: base.src, data, lab: labPixels(data) };
  }
  const { data, lab } = previewBase;
  cv.width = data.width; cv.height = data.height;
  const before = !state.tgt; // no photo ②: just show the reference
  ui.querySelectorAll(".lk-tag, .lk-split").forEach(e => (e.hidden = before));
  const out = new ImageData(data.width, data.height), o = out.data, d = data.data, sx = before ? data.width : Math.round(data.width * state.split);
  for (let y = 0; y < data.height; y++) for (let x = 0; x < data.width; x++) {
    const i = y * data.width + x;
    if (x < sx) { o[i * 4] = d[i * 4]; o[i * 4 + 1] = d[i * 4 + 1]; o[i * 4 + 2] = d[i * 4 + 2]; o[i * 4 + 3] = 255; continue; }
    const rgb = lab2rgb(...applyLab(state.tr, lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2], state.k));
    o[i * 4] = rgb[0] * 255; o[i * 4 + 1] = rgb[1] * 255; o[i * 4 + 2] = rgb[2] * 255; o[i * 4 + 3] = 255;
  }
  cv.getContext("2d").putImageData(out, 0, 0);
  $(".lk-split", ui).style.left = `${state.split * 100}%`;
}
function renderValues() {
  const p = state.preset; if (!p) return;
  $(".lk-warn", ui).hidden = !p.monoReference;
  const rows = [["Exposure", p.exposure], ["Contrast", p.contrast], ["Highlights", p.highlights], ["Shadows", p.shadows], ["Blacks", p.blacks],
    ["Temperature", p.temperature], ["Tint", p.tint], ["Saturation", p.saturation], ["Vibrance", p.vibrance], ["Fade", p.fade],
    ["Shadow tone", `${p.shadowTone.hue}° / ${p.shadowTone.sat}`], ["Highlight tone", `${p.highlightTone.hue}° / ${p.highlightTone.sat}`]];
  $(".lk-grid", ui).innerHTML = rows.map(([k, v]) => `<span>${k}</span><b>${typeof v === "number" && v > 0 ? "+" : ""}${v}</b>`).join("");
}

for (const drop of ui.querySelectorAll(".lk-drop")) {
  const slot = drop.dataset.slot, inp = $("input", drop);
  inp.addEventListener("change", () => { const f = inp.files?.[0]; if (f) setSlot(slot, URL.createObjectURL(f)).catch(e => msg("เปิดภาพไม่ได้: " + e.message, true)); });
  drop.addEventListener("dragover", e => e.preventDefault());
  drop.addEventListener("drop", e => { e.preventDefault(); const f = e.dataTransfer.files?.[0]; if (f) setSlot(slot, URL.createObjectURL(f)); });
}
$("[data-fcframe]", ui).addEventListener("click", async () => {
  msg("กำลังดึงเฟรมจาก FilmCraft…");
  try { await setSlot("tgt", await filmcraftFrame()); msg("ได้เฟรมจาก FilmCraft แล้ว"); show(true); } catch (e) { msg(e.message, true); }
});
const strength = $(".lk-strength input", ui);
strength.addEventListener("input", () => { state.k = strength.value / 100; $(".lk-strength output", ui).textContent = `${strength.value}%`; if (state.ref) { state.preset = presetFrom(state.tgtStats || NEUTRAL, state.refStats, state.k); renderValues(); drawPreview(); } });
// drag the before/after divider
const cmp = $(".lk-compare", ui);
const moveSplit = e => { const r = cmp.getBoundingClientRect(); state.split = clamp((e.clientX - r.left) / r.width, 0, 1); drawPreview(); };
cmp.addEventListener("pointerdown", e => { cmp.setPointerCapture(e.pointerId); moveSplit(e); });
cmp.addEventListener("pointermove", e => { if (e.buttons) moveSplit(e); });

let lastUndo = null;
const name = () => ($(".lk-name input", ui).value.trim() || "Craft Look");
const fileName = ext => name().replace(/[^\p{L}\p{N} _-]+/gu, "").trim().replace(/\s+/g, "_") + ext;
ui.addEventListener("click", async e => {
  const b = e.target.closest("button"); if (!b) return;
  if (b.dataset.x !== undefined) return show(false);
  if (b.dataset.undo !== undefined) {
    if (!lastUndo) return;
    b.disabled = true;
    try { await lastUndo(); lastUndo = null; b.hidden = true; msg("คืนค่าเดิมให้รูปใน LightCraft แล้ว"); } catch (err) { msg("คืนค่าไม่สำเร็จ: " + (err.message || err), true); }
    finally { b.disabled = false; }
    return;
  }
  if (!state.preset) return;
  if (b.dataset.dl === "cube") return download(fileName(".cube"), cubeText(state.tr, state.k, name()), "text/plain");
  if (b.dataset.dl === "xmp") return download(fileName(".xmp"), xmpText(state.preset, name()), "application/rdf+xml");
  if (b.dataset.send) {
    b.disabled = true; msg(`กำลังส่งไป ${b.dataset.send === "lightcraft" ? "LightCraft" : "FilmCraft"}…`);
    try {
      if (b.dataset.send === "lightcraft") {
        const opt = Object.fromEntries([...ui.querySelectorAll("[data-opt]")].map(i => [i.dataset.opt, i.checked]));
        const r = await toLightCraft(state.preset, name(), opt);
        lastUndo = r.undo; $("[data-undo]", ui).hidden = false;
        msg(`ตั้งค่าให้ ${r.ids.length === 1 ? "รูปที่เปิดอยู่" : `${r.ids.length} รูป`} ใน LightCraft แล้ว${r.preset ? ` และบันทึก preset “${name()}”` : ""}`);
      } else {
        const r = await toFilmCraft(state.preset);
        msg(`ใส่ Lumetri ให้ ${r.clips.length} คลิปใน FilmCraft แล้ว · ปรับต่อได้ในแผง Lumetri Color`);
      }
    } catch (err) { msg(err.message || String(err), true); }
    finally { b.disabled = false; }
  }
});
ui.addEventListener("click", e => { if (e.target === ui) show(false); });
addEventListener("keydown", e => { if (e.key === "Escape" && !ui.hidden) show(false); });

function show(on = true) { ui.hidden = !on; }
window.CraftLook = { open: () => show(true), close: () => show(false),
  _test: { rgb2lab, lab2rgb, stats, labPixels, colourTransfer, applyLab, presetFrom, cubeText, xmpText, NEUTRAL } };
