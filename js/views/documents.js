// ---------------------------------------------------------------------------
// Document store — open to everyone in, with each document filed at a level.
//
// Papers, minutes and drafts. Files live in Firebase Storage under
// documents/<uid>/<timestamp>-<name>; the record of each one lives in the
// `documents` collection. Two places, deliberately: Storage holds the bytes,
// Firestore holds everything you want to search, order and show without
// downloading anything.
//
// Links are stored in the same collection with kind:"link" and no storagePath,
// so a Google Doc and a PDF sit side by side in one list. Lifted from the
// shape of EGBC's resources.html, which has been carrying this for a year.
//
// Who can do what — enforced in firestore.rules and storage.rules, not here:
//   read    depends on the document's `access`:
//             "everyone" -> everyone in (general and above)
//             "steering" -> steering and above   (the default, and what any
//                           document without the field is treated as)
//             "admin"    -> VOX only
//   add     steering and above; only VOX may file something as "admin"
//   change  only VOX may change who can see a document
//   delete  only VOX, or the person who added it
//
// The list query has to say which levels it wants. Firestore rules are not
// filters: a query that COULD return a document the reader may not see is
// refused outright. So a steering member asks for access in
// ["everyone","steering"] and VOX asks for everything.
//
// Drag and drop: this is the closest the hub gets to a shared folder, and it
// is deliberately the cheap version of one. Drop files anywhere on the page
// and they go in, several at a time, each titled from its own filename.
// ---------------------------------------------------------------------------
import {
  db, storage, collection, query, where, onSnapshot, addDoc, doc, deleteDoc, updateDoc,
  serverTimestamp, storageRef, uploadBytesResumable, getDownloadURL, deleteObject
} from "../fb.js";
import { esc, when, toast, tierOf } from "../ui.js";

// The folders and their subfolders, in the order the store shows them. This
// is only the starting list: VOX can change it without a deploy by editing
// settings/documents ({ folders: [{ name, subs: [...] }, ...] }; a plain
// string works too, for a folder with no subfolders). The page listens to
// that document and redraws. A document filed under a folder that is no
// longer on the list is shown under "Other", and one in a subfolder that no
// longer exists is shown loose in its folder — never lost.
const DEFAULT_TREE = [
  { name: "Meetings and papers",   subs: ["Steering Group packs", "Agendas and minutes"] },
  { name: "Governance",            subs: ["Terms of reference", "Agreements"] },
  { name: "The Pledge",            subs: ["Signed Pledge", "New draft", "Earlier versions"] },
  { name: "Property",              subs: ["Building terms", "Site visits"] },
  { name: "Funding and finance",   subs: ["Grant applications", "Contributions and invoices"] },
  { name: "Plans and timelines",   subs: ["Process plans", "Timelines and Gantt", "Templates"] },
  { name: "Proposals and concept", subs: ["Tenant-based proposal", "VOX proposal", "Concept brief"] },
  { name: "Presentations",         subs: ["Introductions", "Launch decks"] },
  { name: "Branding",              subs: ["Logos"] },
  { name: "Archive",               subs: [] }
];
let TREE = DEFAULT_TREE.map(f => ({ ...f, subs: [...f.subs] }));
let FOLDERS = TREE.map(f => f.name);
const OTHER = "Other";
const PLEDGE = "The Pledge";
const subsOf = (folder) => (TREE.find(f => f.name === folder) || { subs: [] }).subs;
const slug = (s) => "f-" + String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-");

// Martin's rule: anything with "pledge" in its title or file name belongs in
// The Pledge, whatever folder was picked.
const pledgeRule = (folder, ...names) =>
  names.some(n => /pledge/i.test(n || "")) && FOLDERS.includes(PLEDGE) ? PLEDGE : folder;

function setTree(list) {
  const t = Array.isArray(list) ? list.map(f =>
      typeof f === "string" ? { name: f.trim(), subs: [] }
    : f && typeof f.name === "string" ? { name: f.name.trim(),
        subs: Array.isArray(f.subs) ? f.subs.filter(x => typeof x === "string" && x.trim()).map(x => x.trim()) : [] }
    : null).filter(f => f && f.name) : [];
  TREE = t.length ? t : DEFAULT_TREE.map(f => ({ ...f, subs: [...f.subs] }));
  FOLDERS = TREE.map(f => f.name);
}

// Who can see a document. The order matters: it is the order in the picker.
const ACCESS = [
  { v: "everyone", label: "Everyone",       tier: 1 },
  { v: "steering", label: "Steering Group", tier: 2 },
  { v: "admin",    label: "Admin only",     tier: 3 }
];
const LEVEL = Object.fromEntries(ACCESS.map(a => [a.v, a.tier]));
const accessOf = (r) => (r && LEVEL[r.access]) ? r.access : "steering";
const accessLabel = (v) => (ACCESS.find(a => a.v === v) || ACCESS[1]).label;
const MAX_MB = 25;

const sizeOf = (b) => !b ? "" :
  b < 1024 ? b + " B" :
  b < 1048576 ? (b / 1024).toFixed(0) + " KB" :
  (b / 1048576).toFixed(1) + " MB";

const safeName = (n) => String(n).replace(/[^\w.\-]/g, "-").slice(0, 120);

// "Heads of terms v3.pdf" -> "Heads of terms v3". Dropping twenty files is no
// use if each one arrives called "Untitled", and nobody is going to type a
// title twenty times — so the filename becomes the title and they can rename
// later if they care.
const titleFromName = (n) => String(n).replace(/\.[^.]{1,8}$/, "").replace(/[_-]+/g, " ").trim() || n;

export function render(view, ctx) {
  const myTier  = tierOf(ctx.user.tier);
  const isAdmin = myTier >= 3;
  const canAdd  = myTier >= 2;
  // The levels this person may choose when filing, and may see in the list.
  const canFile = ACCESS.filter(a => a.tier <= myTier);
  const canSee  = ACCESS.filter(a => a.tier <= myTier).map(a => a.v);

  // The "Add a document" form starts folded away, so the store itself is the
  // first thing on the page. One button opens it and closes it again. Dragging
  // files onto the page still works while it is folded: the upload list and
  // any message sit outside the folded part, so you can always see them.
  view.innerHTML = `
    <div class="card" ${canAdd ? "" : "hidden"}>
      <div class="item-h" style="gap:12px;align-items:center">
        <h2 style="margin:0">Add a document</h2>
        <button class="vote" id="d-toggle" type="button" aria-expanded="false"
                aria-controls="d-add-body" style="margin-left:auto">+ Open</button>
      </div>
      <p class="small muted" id="d-folded-note" style="margin:8px 0 0">
        Open this to upload a file or add a link, or just drag files onto the page.
      </p>

      <div id="d-add-body" hidden style="margin-top:14px">
      <p class="small muted" style="margin-top:0">
        Choose who can see each one. Up to ${MAX_MB}&nbsp;MB a file.
        You can also drag files straight onto this page.
      </p>

      <div class="item-h" style="gap:8px;margin-bottom:16px">
        <button class="vote on" id="tab-file" type="button">Upload a file</button>
        <button class="vote" id="tab-link" type="button">Add a link</button>
      </div>

      <!-- novalidate: the browser's own validation cannot be used on this form.
           The link field and the file field swap in and out, and a hidden field
           holding an invalid value blocks submit with NO message on screen and
           "not focusable" in the console — so someone who typed a bad address,
           then switched to Upload a file, could never submit anything again and
           was told nothing. Every check below is done in the handler instead,
           in words a person can act on. -->
      <form id="d-form" novalidate>
        <div class="grid g2" style="gap:14px">
          <label class="field" style="margin:0"><span>Title</span>
            <input type="text" id="d-title" placeholder="Heads of terms, draft 3"></label>
          <label class="field" style="margin:0"><span>Folder</span>
            <select id="d-folder"></select></label>
        </div>
        <label class="field"><span>Subfolder</span>
          <select id="d-sub"></select></label>
        <label class="field"><span>Who can see it</span>
          <select id="d-access">${canFile.map(a =>
            `<option value="${a.v}"${a.v === "steering" ? " selected" : ""}>${a.label}</option>`).join("")}</select></label>
        <label class="field"><span>Note (optional)</span>
          <input type="text" id="d-note" placeholder="What it is, or what changed"></label>

        <label class="field" id="d-file-row"><span>File</span>
          <input type="file" id="d-file" multiple></label>
        <label class="field" id="d-link-row" hidden><span>Address</span>
          <input type="url" id="d-url" placeholder="https://..."></label>

        <button class="btn" id="d-add">Add it</button>
      </form>
      </div>
      <div id="d-msg" hidden></div>
      <div id="d-queue" hidden style="margin-top:16px"></div>
    </div>

    <div class="card"><h2>The store</h2>
      <label class="field" style="margin-bottom:14px"><span>Search</span>
        <input type="search" id="d-search" placeholder="Type any word: a title, a file name, a folder, a note"
               autocomplete="off"></label>
      <div id="d-list"></div></div>

    <div class="dropzone" id="d-drop" hidden aria-hidden="true">
      <div class="dropzone-inner">
        <svg class="ico" viewBox="0 0 48 48" width="52" height="52" aria-hidden="true">
          <path d="M24 4v24M24 30l-8-8M24 30l8-8" fill="none" stroke="currentColor"
                stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M8 32v6a4 4 0 0 0 4 4h24a4 4 0 0 0 4-4v-6" fill="none" stroke="currentColor"
                stroke-width="3.5" stroke-linecap="round"/>
        </svg>
        <div class="t">Drop them here</div>
        <div class="n" id="d-drop-note"></div>
      </div>
    </div>`;

  const $ = (id) => document.getElementById(id);

  // Fill the folder and subfolder pickers, keeping what was chosen if it
  // still exists.
  const drawSubPicker = () => {
    const sel = $("d-sub"), was = sel.value, subs = subsOf($("d-folder").value);
    sel.innerHTML = `<option value="">(none)</option>` +
      subs.map(x => `<option>${esc(x)}</option>`).join("");
    sel.value = subs.includes(was) ? was : "";
    sel.disabled = !subs.length;
  };
  const drawFolderPicker = () => {
    const sel = $("d-folder"), was = sel.value;
    sel.innerHTML = FOLDERS.map(f => `<option>${esc(f)}</option>`).join("");
    if (FOLDERS.includes(was)) sel.value = was;
    drawSubPicker();
  };
  drawFolderPicker();
  $("d-folder").addEventListener("change", drawSubPicker);
  $("d-search").addEventListener("input", () => drawList());
  $("d-search").addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.target.value = ""; drawList(); }
  });
  const folderNow = () => $("d-folder").value;
  const subNow = () => $("d-sub").value;
  // Anything not on this person's own list falls back to Steering Group, never up.
  const accessNow = () => canFile.some(a => a.v === $("d-access").value) ? $("d-access").value : "steering";

  /* -- file or link ------------------------------------------------------ */
  let mode = "file";
  const setMode = (m) => {
    mode = m;
    $("tab-file").classList.toggle("on", m === "file");
    $("tab-link").classList.toggle("on", m === "link");
    $("d-file-row").hidden = m !== "file";
    $("d-link-row").hidden = m !== "link";
    // Disabled, not just hidden: a hidden control is still submitted and still
    // validated, and it is the one you cannot see that causes the trouble.
    $("d-file").disabled = m !== "file";
    $("d-url").disabled  = m !== "link";
  };
  $("tab-file").addEventListener("click", () => setMode("file"));
  $("tab-link").addEventListener("click", () => setMode("link"));

  /* -- open and close the form ------------------------------------------- */
  const setOpen = (open) => {
    $("d-add-body").hidden = !open;
    $("d-folded-note").hidden = open;
    $("d-toggle").setAttribute("aria-expanded", String(open));
    $("d-toggle").textContent = open ? "− Close" : "+ Open";
    $("d-toggle").classList.toggle("on", open);
  };
  $("d-toggle").addEventListener("click", () => {
    const open = $("d-add-body").hidden;
    setOpen(open);
    if (open) $("d-title").focus();
  });

  /* -- the upload queue --------------------------------------------------
     One file at a time, on purpose. Twenty parallel uploads on a village
     broadband connection is how you get twenty that all fail at 90%. */
  const queue = [];
  let working = false;

  function drawQueue() {
    const box = $("d-queue");
    if (!queue.length) { box.hidden = true; box.innerHTML = ""; return; }
    box.hidden = false;
    box.innerHTML = `
      <div class="label" style="margin-bottom:8px">Uploading</div>
      ${queue.map((q, i) => `
        <div style="margin-bottom:10px">
          <div class="item-h" style="gap:8px">
            <span class="small" style="font-weight:600">${esc(q.file.name)}</span>
            <span class="small muted">${esc(sizeOf(q.file.size))}</span>
            <span class="small ${q.state === "failed" ? "" : "muted"}"
                  style="margin-left:auto${q.state === "failed" ? ";color:var(--vox-bad)" : ""}">
              ${q.state === "waiting" ? "waiting"
                : q.state === "done"   ? "done"
                : q.state === "failed" ? esc(q.why || "would not upload")
                : q.pct + "%"}</span>
          </div>
          <div class="bar" style="margin-top:5px;height:8px">
            <i style="width:${q.state === "done" ? 100 : q.pct}%${
                 q.state === "failed" ? ";background:var(--vox-bad)" : ""}"></i>
          </div>
        </div>`).join("")}
      ${queue.every(q => q.state === "done" || q.state === "failed")
        ? `<button class="linkish" id="d-queue-clear" style="font-size:13px">clear this list</button>` : ""}`;
    const clear = $("d-queue-clear");
    if (clear) clear.addEventListener("click", () => { queue.length = 0; drawQueue(); });
  }

  async function putOne(item) {
    const { file, folder, subfolder, note, access } = item;
    // The uid is in the PATH, not the folder name, because storage rules cannot
    // read Firestore. firestore.rules lets the person who added a document
    // delete it; storage.rules can only agree with that if it can see whose
    // file it is, and the path is the only thing it gets to look at. With the
    // folder there instead, a Steering member deleting their own paper removed
    // the listing and left the file behind. The folder is display only, and it
    // is read from Firestore, so nothing is lost by moving it out of the path.
    const path = `documents/${ctx.user.uid}/${Date.now()}-${safeName(file.name)}`;

    const task = uploadBytesResumable(storageRef(storage, path), file, {
      contentType: file.type || "application/octet-stream",
      cacheControl: "private, max-age=0"
    });
    await new Promise((resolve, reject) => {
      task.on("state_changed",
        s => { item.pct = Math.round((s.bytesTransferred / s.totalBytes) * 100); drawQueue(); },
        reject, resolve);
    });
    const url = await getDownloadURL(task.snapshot.ref);

    // Upload first, record second. A record pointing at a file that failed to
    // arrive is worse than no record: it looks available and is not.
    await addDoc(collection(db, "documents"), {
      kind: "file", title: item.title, note: note || "", folder, subfolder: subfolder || "", access, url,
      storagePath: path,
      fileName: file.name,
      size: file.size,
      contentType: file.type || "",
      uploadedBy: ctx.user.uid,
      uploadedByName: ctx.user.name || ctx.user.email,
      uploadedAt: serverTimestamp()
    });
  }

  async function runQueue() {
    if (working) return;
    working = true;
    // Count only what THIS run handled. Counting the whole queue told someone
    // who dropped a single file "4 uploaded, 1 would not" because four earlier
    // ones were still sitting in the list, which is worse than saying nothing.
    const mine = [];
    for (const item of queue) {
      if (item.state !== "waiting") continue;
      mine.push(item);
      item.state = "going"; item.pct = 0; drawQueue();
      try {
        await putOne(item);
        item.state = "done"; drawQueue();
      } catch (err) {
        console.error("upload failed:", item.file.name, err);
        item.state = "failed";
        item.why = err?.code === "storage/unauthorized"
          ? "storage refused it" : (err?.message || "would not upload");
        drawQueue();
      }
    }
    working = false;
    const done = mine.filter(q => q.state === "done").length;
    const bad  = mine.filter(q => q.state === "failed").length;
    if (done && !bad) toast(done === 1 ? "Uploaded." : `${done} files uploaded.`);
    else if (done && bad) toast(`${done} uploaded, ${bad} would not.`);
    else if (bad) toast(bad === 1 ? "That file would not upload." : `${bad} files would not upload.`);
  }

  // Everything that adds files — the Choose File button and the drop — comes
  // through here, so the size check and the directory check exist once.
  function accept(files, { folder, subfolder = "", access = "steering", note = "", title = null }) {
    // Between batches, clear out what finished. Failures stay on screen —
    // they are the ones somebody still has to do something about.
    if (!working) {
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].state === "done") queue.splice(i, 1);
    }
    const tooBig = [], ok = [];
    for (const f of files) {
      if (f.size > MAX_MB * 1024 * 1024) { tooBig.push(f); continue; }
      ok.push(f);
    }
    for (const f of ok) {
      const t = title || titleFromName(f.name);
      const into = pledgeRule(folder, t, f.name);
      queue.push({ file: f, folder: into, subfolder: into === folder ? subfolder : "", access, note,
                   title: t, state: "waiting", pct: 0 });
    }
    drawQueue();
    if (ok.length) runQueue();
    return { added: ok.length, tooBig };
  }

  /* -- adding through the form ------------------------------------------- */
  $("d-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = $("d-add"), msg = $("d-msg");
    const title = $("d-title").value.trim();
    let folder = folderNow();
    let subfolder = subNow();
    const access = accessNow();
    const note = $("d-note").value.trim();
    msg.hidden = true;

    const fail = (text) => {
      msg.className = "note note-bad"; msg.textContent = text; msg.hidden = false;
      btn.disabled = false;
    };

    if (mode === "link") {
      if (!title) return fail("Give it a title.");
      const url = $("d-url").value.trim();
      if (!/^https?:\/\//i.test(url)) return fail("A link needs to start with http:// or https://");
      btn.disabled = true;
      try {
        await addDoc(collection(db, "documents"), {
          kind: "link", title, note,
          folder: pledgeRule(folder, title), subfolder: pledgeRule(folder, title) === folder ? subfolder : "",
          access, url,
          uploadedBy: ctx.user.uid,
          uploadedByName: ctx.user.name || ctx.user.email,
          uploadedAt: serverTimestamp()
        });
        $("d-form").reset(); setMode("link"); setOpen(false);
        toast("Added.");
      } catch (err) { console.error(err); return fail("Could not save that. " + (err.message || "")); }
      btn.disabled = false;
      return;
    }

    const chosen = [...$("d-file").files];
    if (!chosen.length) return fail("Choose a file.");
    // One file and a title typed in: use it. Several files: each is titled from
    // its own name, because one title across twenty documents is worse than none.
    if (chosen.length === 1 && !title) return fail("Give it a title.");
    const { tooBig } = accept(chosen, {
      folder, subfolder, access, note, title: chosen.length === 1 ? title : null
    });
    $("d-form").reset(); setMode("file");
    // Fold the form away once the files are on their way; the upload list
    // stays in view below the button. Kept open if something was left out.
    if (!tooBig.length) setOpen(false);
    if (tooBig.length) {
      return fail(tooBig.length === 1
        ? `${tooBig[0].name} is ${sizeOf(tooBig[0].size)}. The limit is ${MAX_MB} MB.`
        : `${tooBig.length} files were over ${MAX_MB} MB and were left out.`);
    }
  });

  /* -- drag and drop ------------------------------------------------------
     The window listeners are not optional. Without them, a file dropped one
     pixel outside the target makes the browser NAVIGATE to that file — the hub
     disappears and is replaced by a PDF. They are removed on the way out. */
  const zone = $("d-drop"), note = $("d-drop-note");
  let depth = 0;

  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");

  const onDragEnter = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    note.textContent = `They will go in ${folderNow()}${subNow() ? " / " + subNow() : ""}, visible to ${accessLabel(accessNow())}.`;
    zone.hidden = false;
  };
  const onDragOver = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDragLeave = (e) => {
    if (!hasFiles(e)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) zone.hidden = true;
  };
  const onDrop = (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0; zone.hidden = true;

    // A dropped FOLDER arrives as a File with no type and a size of 0, and
    // uploading it produces an empty object with a folder's name that nobody
    // can open. Anyone who thinks of this as a shared drive will try it, so it
    // has to be caught and explained rather than silently half-working.
    const items = [...(e.dataTransfer.items || [])];
    const dirs = items.filter(i => i.kind === "file" && i.webkitGetAsEntry?.()?.isDirectory);

    const files = [...e.dataTransfer.files].filter(f => !dirs.some(d =>
      d.webkitGetAsEntry().name === f.name));

    if (!files.length && !dirs.length) { toast("Nothing came through in that drop."); return; }
    const { added, tooBig } = accept(files, { folder: folderNow(), subfolder: subNow(), access: accessNow() });

    // One note, not a stack of toasts. What was left out is something to read
    // and act on, so it stays on the page rather than fading after three
    // seconds; the toast is kept for how the upload itself went.
    const say = [];
    if (dirs.length) say.push(dirs.length === 1
      ? `The folder "${dirs[0].webkitGetAsEntry().name}" was skipped — open it and drop the files inside.`
      : `${dirs.length} folders were skipped — open them and drop the files inside.`);
    if (tooBig.length) say.push(tooBig.length === 1
      ? `${tooBig[0].name} is ${sizeOf(tooBig[0].size)}, over the ${MAX_MB} MB limit.`
      : `${tooBig.length} files were over ${MAX_MB} MB and were left out.`);

    const msg = $("d-msg");
    if (say.length) { msg.className = "note note-bad"; msg.textContent = say.join(" "); msg.hidden = false; }
    else msg.hidden = true;

    if (!added && !say.length) toast("Nothing came through in that drop.");
  };

  // Only people who can add get the drop target. Everyone else still gets the
  // window listeners that stop a stray drop from navigating away from the hub.
  const swallow = (e) => { if (hasFiles(e)) e.preventDefault(); };
  addEventListener("dragenter", canAdd ? onDragEnter : swallow);
  addEventListener("dragover",  canAdd ? onDragOver  : swallow);
  addEventListener("dragleave", canAdd ? onDragLeave : swallow);
  addEventListener("drop",      canAdd ? onDrop      : swallow);

  const stopDrop = () => {
    removeEventListener("dragenter", canAdd ? onDragEnter : swallow);
    removeEventListener("dragover",  canAdd ? onDragOver  : swallow);
    removeEventListener("dragleave", canAdd ? onDragLeave : swallow);
    removeEventListener("drop",      canAdd ? onDrop      : swallow);
  };

  /* -- the list ---------------------------------------------------------- */
  // VOX asks for everything. Anyone else asks only for the levels they may
  // see — see the note at the top for why the query has to say so. Sorted
  // here rather than in the query, so no composite index is needed.
  const q = isAdmin
    ? collection(db, "documents")
    : query(collection(db, "documents"), where("access", "in", canSee));
  const stamp = (r) => r.uploadedAt?.toMillis ? r.uploadedAt.toMillis() : Date.now();
  let rows = [], loaded = false;
  const openFolders = new Set();
  const stopSnap = onSnapshot(q, (snap) => {
    rows = snap.docs.map(d => ({ id: d.id, ...d.data() }))
      .sort((a, b) => stamp(b) - stamp(a));
    loaded = true;
    drawList();
  }, (err) => {
    $("d-list").innerHTML =
      `<p class="muted small">Could not load. ${esc(err.message || "")}</p>`;
  });

  // The folder list lives in settings/documents. If it is missing or
  // unreadable, the defaults above stand.
  const stopFolders = onSnapshot(doc(db, "settings", "documents"), (snap) => {
    setTree(snap.exists() ? snap.data().folders : null);
    drawFolderPicker();
    drawList();
  }, () => {});

  function drawList() {
    if (!loaded) return;
    const list = $("d-list");

    if (!rows.length) {
      list.innerHTML = `<div class="empty"><div class="ico">&#9637;</div>
        <div class="t">Nothing filed yet</div>
        <div class="n">Papers, minutes and drafts go here. Drag them onto the page.</div></div>`;
      return;
    }

    // Folders, in the order listed above, each one opening like a real folder
    // with its subfolders inside. A folder nobody has used does not appear.
    const bag = new Map();
    for (const r of rows) {
      const name = FOLDERS.includes(r.folder) ? r.folder : OTHER;
      if (!bag.has(name)) bag.set(name, []);
      bag.get(name).push(r);
    }
    const groups = [...FOLDERS, ...(FOLDERS.includes(OTHER) ? [] : [OTHER])]
      .filter(f => bag.has(f)).map(f => ({ name: f, items: bag.get(f) }));

    const item = (r) => {
      const mine = r.uploadedBy === ctx.user.uid;
      const fOpts = FOLDERS.includes(r.folder) ? FOLDERS : [...FOLDERS, r.folder || OTHER];
      const sOpts = subsOf(r.folder);
      return `<li>
        <div class="item-h">
          <a class="ttl" href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.title)}</a>
          <span class="tag">${r.kind === "link" ? "Link" : esc(sizeOf(r.size) || "File")}</span>
          ${myTier >= 2 ? `<span class="tag" title="Who can see it">${esc(accessLabel(accessOf(r)))}</span>` : ""}
          <time>${when(r.uploadedAt)}</time>
        </div>
        ${r.note ? `<div class="small muted" style="margin-top:4px">${esc(r.note)}</div>` : ""}
        <div class="small muted" style="margin-top:4px">
          ${r.kind === "file" && r.fileName ? esc(r.fileName) + " · " : ""}
          added by ${esc(r.uploadedByName || "someone")}
          ${isAdmin
            ? ` · <label style="font-size:13px">who can see it
                  <select data-access="${r.id}" style="font-size:13px;padding:1px 4px">${ACCESS.map(a =>
                    `<option value="${a.v}"${a.v === accessOf(r) ? " selected" : ""}>${a.label}</option>`).join("")}
                  </select></label>
               · <label style="font-size:13px">folder
                  <select data-move="${r.id}" style="font-size:13px;padding:1px 4px">${fOpts.map(f =>
                    `<option${f === r.folder ? " selected" : ""}>${esc(f)}</option>`).join("")}
                  </select></label>
               ${sOpts.length ? ` · <label style="font-size:13px">subfolder
                  <select data-sub="${r.id}" style="font-size:13px;padding:1px 4px">
                    <option value="">(none)</option>${sOpts.map(x =>
                    `<option${x === r.subfolder ? " selected" : ""}>${esc(x)}</option>`).join("")}
                  </select></label>` : ""}`
            : ""}
          ${(isAdmin || mine)
            ? ` · <button class="linkish" data-del="${r.id}"
                  data-path="${esc(r.storagePath || "")}"
                  data-title="${esc(r.title)}" style="font-size:13px">delete</button>`
            : ""}
        </div>
      </li>`;
    };

    const folderBox = (g) => {
      const subs = subsOf(g.name);
      const loose = g.items.filter(r => !subs.includes(r.subfolder));
      const inSubs = subs.map(x => ({ name: x, items: g.items.filter(r => r.subfolder === x) }))
        .filter(x => x.items.length);
      const id = slug(g.name);
      return `
        <details class="d-fold" id="${id}" data-folder="${esc(g.name)}"${openFolders.has(g.name) ? " open" : ""}
                 style="border:1px solid var(--vox-line, #e5e1dc);border-radius:10px;margin-bottom:12px;padding:0 14px">
          <summary style="cursor:pointer;padding:12px 0;font-weight:600;list-style-position:inside">
            &#128193; ${esc(g.name)} <span class="small muted" style="font-weight:400">(${g.items.length})</span>
          </summary>
          ${loose.length ? `<ul class="list">${loose.map(item).join("")}</ul>` : ""}
          ${inSubs.map(x => `
            <details open style="margin:6px 0 12px 14px">
              <summary style="cursor:pointer;padding:6px 0;font-weight:600">
                &#128194; ${esc(x.name)} <span class="small muted" style="font-weight:400">(${x.items.length})</span>
              </summary>
              <ul class="list">${x.items.map(item).join("")}</ul>
            </details>`).join("")}
        </details>`;
    };

    // Searching: every word typed must appear somewhere in the title, note,
    // file name, folder or subfolder. Results come as one flat list with
    // where each one lives, so a person looking for one thing finds it
    // without opening folders.
    const words = ($("d-search")?.value || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length) {
      const hay = (r) => [r.title, r.note, r.fileName, r.folder, r.subfolder]
        .map(x => String(x || "").toLowerCase()).join(" ");
      const hits = rows.filter(r => { const h = hay(r); return words.every(w => h.includes(w)); });
      list.innerHTML = hits.length
        ? `<p class="small muted" style="margin:0 0 10px">${hits.length} found</p>
           <ul class="list">${hits.map(r => item(r).replace("<li>",
             `<li><div class="small muted" style="margin-bottom:2px">&#128193; ${esc(FOLDERS.includes(r.folder) ? r.folder : OTHER)}${
               r.subfolder ? " &rsaquo; " + esc(r.subfolder) : ""}</div>`)).join("")}</ul>`
        : `<p class="muted">Nothing matches "${esc(words.join(" "))}".</p>`;
      wire();
      return;
    }

    list.innerHTML = `
      <div class="item-h" style="gap:8px;flex-wrap:wrap;margin-bottom:16px">
        ${groups.map(g => `<button class="vote" type="button" data-jump="${esc(g.name)}">
          ${esc(g.name)} <span class="muted">${g.items.length}</span></button>`).join("")}
        <button class="linkish" type="button" id="d-open-all" style="font-size:13px">open all</button>
        <button class="linkish" type="button" id="d-close-all" style="font-size:13px">close all</button>
      </div>
      ${groups.map(folderBox).join("")}`;

    // Remember which folders are open, so a change to one document does not
    // snap every folder shut.
    list.querySelectorAll("details.d-fold").forEach(d => d.addEventListener("toggle", () => {
      if (d.open) openFolders.add(d.dataset.folder); else openFolders.delete(d.dataset.folder);
    }));
    list.querySelectorAll("[data-jump]").forEach(b => b.addEventListener("click", () => {
      const d = list.querySelector(`#${slug(b.dataset.jump)}`);
      if (!d) return;
      d.open = true; openFolders.add(b.dataset.jump);
      d.scrollIntoView({ behavior: "smooth", block: "start" });
    }));
    const all = (open) => list.querySelectorAll("details.d-fold").forEach(d => {
      d.open = open; if (open) openFolders.add(d.dataset.folder); else openFolders.delete(d.dataset.folder);
    });
    list.querySelector("#d-open-all").addEventListener("click", () => all(true));
    list.querySelector("#d-close-all").addEventListener("click", () => all(false));

    wire();
  }

  // Hook up the controls on whatever drawList just drew.
  function wire() {
    const list = $("d-list");
    list.querySelectorAll("[data-move]").forEach(sel => sel.addEventListener("change", async () => {
      sel.disabled = true;
      try {
        await updateDoc(doc(db, "documents", sel.dataset.move), { folder: sel.value, subfolder: "" });
        openFolders.add(sel.value);
        toast(`Moved to ${sel.value}.`);
      } catch (err) { console.error(err); toast("Could not move that."); sel.disabled = false; }
    }));

    list.querySelectorAll("[data-sub]").forEach(sel => sel.addEventListener("change", async () => {
      sel.disabled = true;
      try {
        await updateDoc(doc(db, "documents", sel.dataset.sub), { subfolder: sel.value });
        toast(sel.value ? `Moved to ${sel.value}.` : "Taken out of the subfolder.");
      } catch (err) { console.error(err); toast("Could not move that."); sel.disabled = false; }
    }));

    list.querySelectorAll("[data-access]").forEach(sel => sel.addEventListener("change", async () => {
      sel.disabled = true;
      try {
        await updateDoc(doc(db, "documents", sel.dataset.access), { access: sel.value });
        toast(`Now visible to ${accessLabel(sel.value)}.`);
      } catch (err) { console.error(err); toast("Could not change who can see that."); sel.disabled = false; }
    }));

    list.querySelectorAll("[data-del]").forEach(b => b.addEventListener("click", async () => {
      if (!window.confirm(`Delete "${b.dataset.title}"? This cannot be undone.`)) return;
      b.disabled = true;
      try {
        await deleteDoc(doc(db, "documents", b.dataset.del));
        // The record is what people see, so it goes first. If the file itself
        // will not delete, say so rather than leaving a listing that lies.
        if (b.dataset.path) {
          try { await deleteObject(storageRef(storage, b.dataset.path)); }
          catch (err) {
            console.warn("file left in storage:", b.dataset.path, err?.code);
            toast("Removed from the list, but the file itself would not delete.");
            return;
          }
        }
        toast("Deleted.");
      } catch (err) { console.error(err); toast("Could not delete that."); b.disabled = false; }
    }));
  }

  return () => { stopDrop(); stopSnap(); stopFolders(); };
}
