// LightCraft library care.
//
// LightCraft (web) keeps its catalog in the browser's storage (OPFS): library/catalog.snap plus a
// journal, and the photos in originals/<hash>. If the page goes away while it is writing the
// snapshot (a tab closed, the browser killed in the background), catalog.snap can be left empty,
// and LightCraft then stops at "Your library couldn't be opened", which on a tablet looks like a
// hang. The photos themselves are still in originals/.
//
// This module
//  - checks the catalog before LightCraft opens and offers a repair when it is broken: the broken
//    files are kept in library-broken-<time>/, a fresh library is started and every photo in
//    originals/ is imported again (through LightCraft's own ?host=parent channel);
//  - lets the hub wait for LightCraft to finish saving before it closes or reloads its tab.

const HUB = window.CraftHub;

async function opfs() { try { return await navigator.storage.getDirectory(); } catch { return null; } }
async function fileIn(dir, name) { try { return await (await dir.getFileHandle(name)).getFile(); } catch { return null; } }
async function dirIn(dir, name) { try { return await dir.getDirectoryHandle(name); } catch { return null; } }

// "ok" | "missing" (no library yet, or not in OPFS) | "broken"
export async function catalogState() {
  const root = await opfs(); if (!root) return "missing";
  const lib = await dirIn(root, "library"); if (!lib) return "missing";
  const snap = await fileIn(lib, "catalog.snap"); if (!snap) return "missing";
  if (snap.size === 0) return "broken";
  try { JSON.parse(await snap.text()); return "ok"; } catch { return "broken"; }
}

async function originals() {
  const root = await opfs(); const dir = root && await dirIn(root, "originals");
  const out = [];
  if (dir) for await (const [name, h] of dir.entries()) if (h.kind === "file") out.push({ name, handle: h });
  return out;
}

// The format from the first bytes (the stored originals have no extension).
function extOf(b) {
  const s = (i, n) => String.fromCharCode(...b.subarray(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8) return ".jpg";
  if (b[0] === 0x89 && s(1, 3) === "PNG") return ".png";
  if (s(4, 4) === "ftyp") {
    const brand = s(8, 4);
    if (brand === "crx ") return ".cr3";
    if (/hei|mif1|msf1|hev/.test(brand)) return ".heic";
    if (/avif/.test(brand)) return ".avif";
    return ".heic";
  }
  if (s(0, 4) === "RIFF" && s(8, 4) === "WEBP") return ".webp";
  if (s(0, 4) === "FUJI") return ".raf";
  if ((b[0] === 0x49 && b[1] === 0x49) || (b[0] === 0x4d && b[1] === 0x4d)) return ".dng"; // TIFF-based raws read as DNG/TIFF
  return ".jpg";
}

// Wait until LightCraft has written everything (web.stats: dirty/flushing false), up to `ms`.
export async function flushLightCraft(frame, ms = 6000) {
  let api; try { api = frame?.contentWindow?.lightcraft; } catch { return; }
  if (!api) return;
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try {
      const v = await api.command("web.stats", "{}");
      const st = typeof v === "string" ? JSON.parse(v) : v;
      if (!st?.dirty && !st?.flushing) return;
    } catch { return; }
    await new Promise(r => setTimeout(r, 200));
  }
}

// ------------------------------------------------------------------ the repair dialog
const box = document.createElement("div");
box.id = "lcrepair"; box.hidden = true;
box.innerHTML = `<div class="lr-card">
  <h3>คลังรูปของ LightCraft เสีย</h3>
  <p class="lr-text"></p>
  <progress hidden></progress>
  <div class="lr-actions"><button data-act="fix" class="primary">ซ่อมคลังรูป</button><button data-act="later">ไม่ตอนนี้</button></div>
</div>`;
document.body.appendChild(box);
const text = t => (box.querySelector(".lr-text").innerHTML = t);

let checkedThisSession = false, repairing = false;

async function offerRepair() {
  const list = await originals();
  text(`ไฟล์บันทึกคลังรูป (catalog) เสียหาย น่าจะเพราะหน้าเว็บถูกปิดระหว่างที่ LightCraft กำลังบันทึก
    แอปจึงเปิดคลังไม่ได้ (ดูเหมือนค้าง)<br><br>
    <b>รูปต้นฉบับยังอยู่ครบ ${list.length} รูป</b> · ซ่อมแล้วจะเริ่มคลังใหม่และนำรูปทั้งหมดกลับเข้าไป
    แต่ <b>การแต่งรูป คะแนนดาว อัลบั้ม และชื่อไฟล์เดิมจะหาย</b> (ไฟล์คลังเดิมเก็บสำรองไว้ในเครื่อง)`);
  box.querySelector('[data-act="fix"]').disabled = false;
  box.querySelector(".lr-actions").hidden = false;
  box.hidden = false; window.craftHubBusy = true;
  return new Promise(resolve => {
    box.onclick = async e => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.act === "later") { box.hidden = true; window.craftHubBusy = false; resolve(false); return; }
      if (b.dataset.act === "close") { box.hidden = true; window.craftHubBusy = false; resolve(true); return; }
      if (b.dataset.act === "fix") {
        b.disabled = true;
        try { await repair(list); } catch (err) { repairing = false; text(`ซ่อมไม่สำเร็จ: ${err.message || err}<br>ลองโหลดหน้าเว็บใหม่แล้วซ่อมอีกครั้ง`); box.querySelector(".lr-actions").innerHTML = `<button data-act="later">ปิด</button>`; }
      }
    };
  });
}

const log = (...a) => console.info("[lcrepair]", ...a);
async function repair(list) {
  repairing = true; window.craftHubBusy = true;
  log("repair start,", list.length, "originals");
  box.querySelector(".lr-actions").hidden = true;
  // 1. LightCraft must not be open while its files are replaced.
  HUB.closeApp?.("lightcraft", true);
  await new Promise(r => setTimeout(r, 300));
  log("app closed");
  // 2. Keep the broken catalog, then remove it so LightCraft starts a fresh library.
  const root = await opfs(), lib = await dirIn(root, "library");
  const keep = await root.getDirectoryHandle(`library-broken-${new Date().toISOString().replace(/[:.]/g, "-")}`, { create: true });
  for (const n of ["catalog.snap", "catalog.log"]) {
    const f = await fileIn(lib, n); if (!f) continue;
    const w = await (await keep.getFileHandle(n, { create: true })).createWritable(); await w.write(await f.arrayBuffer()); await w.close();
    await lib.removeEntry(n).catch(() => {});
  }
  log("broken catalog moved aside");
  // 3. Import every original again through LightCraft's own channel.
  const prog = box.querySelector("progress"); prog.hidden = false; prog.max = list.length || 1; prog.value = 0;
  text(`กำลังเปิด LightCraft…`);
  const fr = document.createElement("iframe");
  fr.src = "lightcraft/?host=parent"; fr.title = "LightCraft (ซ่อมคลังรูป)";
  // On screen (behind the dialog): LightCraft runs its commands on the next frame it draws, and
  // the browser draws nothing for a frame placed off screen.
  fr.style.cssText = "position:fixed;inset:0;width:100%;height:100%;border:0;z-index:44;opacity:0.02;pointer-events:none;";
  const ready = new Promise((ok, bad) => {
    const t = setTimeout(() => bad(new Error("LightCraft ไม่ตอบ")), 120000);
    addEventListener("message", function on(e) {
      if (e.source !== fr.contentWindow) return;
      if (e.data?.type === "lightcraft:ready") { clearTimeout(t); removeEventListener("message", on); ok(); }
      if (e.data?.type === "lightcraft:failed") { clearTimeout(t); removeEventListener("message", on); bad(new Error(e.data.error || "LightCraft เปิดไม่ได้")); }
    });
  });
  document.body.appendChild(fr);
  await ready;
  log("LightCraft ready");
  const api = () => fr.contentWindow.lightcraft;
  const count = async () => { try { const v = await api().command("library.info", "{}"); return (typeof v === "string" ? JSON.parse(v) : v).photos ?? 0; } catch { return 0; } };
  let n = await count(), done = 0, failed = 0;
  for (const o of list) {
    text(`กำลังนำรูปกลับเข้าคลัง ${done + 1}/${list.length}…`);
    const bytes = new Uint8Array(await (await o.handle.getFile()).arrayBuffer());
    const name = `Recovered_${String(done + 1).padStart(4, "0")}${extOf(bytes)}`;
    fr.contentWindow.postMessage({ type: "lightcraft:open", name, bytes: bytes.buffer }, location.origin, [bytes.buffer]);
    const t0 = Date.now(); let now = n;
    while (Date.now() - t0 < 60000 && (now = await count()) <= n) await new Promise(r => setTimeout(r, 300));
    if (now > n) n = now; else failed++;
    log("imported", done + 1, "of", list.length, "photos now", now);
    prog.value = ++done;
  }
  text("กำลังบันทึกคลังรูป…");
  await flushLightCraft(fr, 20000);
  fr.remove();
  repairing = false; window.craftHubBusy = false;
  text(`ซ่อมเสร็จแล้ว: นำรูปกลับเข้าคลัง ${done - failed} รูป${failed ? ` (เปิดไม่ได้ ${failed} รูป)` : ""}<br>
    ชื่อรูปจะเป็น Recovered_0001… · แต่งรูปใหม่ได้ตามปกติ · แนะนำ File ▸ Back Up Library… เป็นระยะ`);
  prog.hidden = true;
  const acts = box.querySelector(".lr-actions"); acts.hidden = false;
  acts.innerHTML = `<button data-act="close" class="primary">เปิด LightCraft</button>`;
}

// Check before LightCraft opens (once per page load, and again after a repair is declined only on reload).
HUB.beforeOpen?.("lightcraft", async () => {
  if (checkedThisSession || repairing) return true;
  checkedThisSession = true;
  if ((await catalogState()) !== "broken") return true;
  return offerRepair();
});
HUB.beforeClose?.("lightcraft", frame => flushLightCraft(frame));

window.CraftLightCraftRepair = { catalogState, offerRepair, flushLightCraft };
