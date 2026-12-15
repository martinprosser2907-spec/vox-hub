// ---------------------------------------------------------------------------
// Photo gallery — photographs from viewings, Copenhagen and our own sessions.
//
// Each record in the `gallery` collection is { url, caption, date, storagePath }.
// `date` is an ISO string ("2026-11-19T10:01"), so newest-first sorting works
// in the query and photos from one day keep the order they were added in.
// The photos themselves live in Storage under gallery/. Only VOX uploads;
// everyone signed in may look (firestore.rules and storage.rules).
//
// The frames are all CSS (.gallery in assets/app.css). Clicking a photo opens
// it full size in a new tab.
// ---------------------------------------------------------------------------
import { db, collection, query, orderBy, getDocs } from "../fb.js";
import { esc, when, empty } from "../ui.js";

export async function render(view) {
  let rows = [];
  try {
    const snap = await getDocs(query(collection(db, "gallery"), orderBy("date", "desc")));
    rows = snap.docs.map(d => d.data());
  } catch {}

  view.innerHTML = rows.length
    ? `<div class="card"><h2>Photo gallery</h2><div class="gallery">${rows.map(g => `
         <figure>
           <a href="${esc(g.url)}" target="_blank" rel="noopener" title="Open full size">
             <img src="${esc(g.url)}" alt="${esc(g.caption || "VOX London")}" loading="lazy"></a>
           <figcaption>${esc(g.caption || "")}${
             g.date ? `<span class="d">${esc(when(g.date))}</span>` : ""}</figcaption>
         </figure>`).join("")}</div></div>`
    : empty("▣", "No photographs yet",
            "Pictures from Copenhagen, Stockholm and our own sessions will appear here.");
}
