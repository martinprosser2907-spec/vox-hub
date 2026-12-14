// @vitest-environment happy-dom
/**
 * The document store page: levels, folders and the move control.
 *
 * Needs no emulator:  npm run test:views
 *
 * Runs the SHIPPED js/views/documents.js with fb.js repointed at a stub, the
 * same way concept-view.test.mjs does. The stub's onSnapshot answers straight
 * away with whatever globalThis.__DOCS / __FOLDERS hold.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { readFileSync, writeFileSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";

let render, dir;

beforeAll(async () => {
  // Inside the project, not the system temp folder: vitest will not load
  // modules from outside it in the happy-dom environment.
  dir = mkdtempSync(join(process.cwd(), "tests", ".tmp-docs-"));
  copyFileSync("js/ui.js", join(dir, "ui.js"));
  writeFileSync(join(dir, "fb.js"), `
    export const db = {}, storage = {};
    export const doc = (_d, ...p) => p.join("/");
    export const collection = (_d, n) => n;
    export const where = (f, op, v) => ({ f, op, v });
    export const query = (c, ...w) => ({ c, w });
    export const onSnapshot = (ref, ok) => {
      globalThis.__QUERIES.push(ref);
      if (ref === "settings/documents") {
        const f = globalThis.__FOLDERS;
        ok({ exists: () => !!f, data: () => ({ folders: f }) });
      } else {
        ok({ docs: globalThis.__DOCS.map(d => ({ id: d.id, data: () => d })) });
      }
      return () => {};
    };
    export const addDoc = async () => {}, deleteDoc = async () => {};
    export const updateDoc = async (ref, data) => { globalThis.__UPDATES.push([ref, data]); };
    export const serverTimestamp = () => null;
    export const storageRef = () => null, uploadBytesResumable = () => null;
    export const getDownloadURL = async () => "", deleteObject = async () => {};`);
  writeFileSync(join(dir, "documents.mjs"),
    readFileSync("js/views/documents.js", "utf8")
      .replace('from "../fb.js"', 'from "./fb.js"')
      .replace('from "../ui.js"', 'from "./ui.js"'));
  ({ render } = await import(/* @vite-ignore */ join(dir, "documents.mjs")));
});

afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const DOCS = [
  { id: "a", title: "SG pack", folder: "Meetings and papers", subfolder: "Steering Group packs", access: "steering", kind: "file", url: "#" },
  { id: "b", title: "Grant draft", folder: "Funding and finance", access: "admin", kind: "file", url: "#" },
  { id: "c", title: "Intro deck", folder: "Presentations", access: "everyone", kind: "file", url: "#" },
  { id: "d", title: "Stray", folder: "Somewhere old", access: "steering", kind: "file", url: "#" }
];

function show(tier) {
  document.body.innerHTML = `<main id="v"></main>`;
  const view = document.getElementById("v");
  render(view, { user: { uid: "u1", tier, name: "Test" } });
  return view;
}

beforeEach(() => {
  globalThis.__DOCS = DOCS; globalThis.__FOLDERS = undefined;
  globalThis.__QUERIES = []; globalThis.__UPDATES = [];
});

const folderNames = (v) => [...v.querySelectorAll("details.d-fold")].map(d => d.dataset.folder);

describe("folders", () => {
  it("shows each folder as a box, in folder order, with an unknown folder under Other", () => {
    const v = show("admin");
    expect(folderNames(v)).toEqual(["Meetings and papers", "Funding and finance", "Presentations", "Other"]);
  });

  it("puts a document in its subfolder inside the folder", () => {
    const v = show("admin");
    const box = v.querySelector('details.d-fold[data-folder="Meetings and papers"]');
    const sub = box.querySelector("details details");
    expect(sub.querySelector("summary").textContent).toContain("Steering Group packs");
    expect(sub.textContent).toContain("SG pack");
  });

  it("has a jump button for every folder in use", () => {
    const v = show("admin");
    expect([...v.querySelectorAll("[data-jump]")].map(b => b.dataset.jump))
      .toEqual(["Meetings and papers", "Funding and finance", "Presentations", "Other"]);
  });

  it("uses the folder list from settings/documents when there is one", () => {
    globalThis.__FOLDERS = [{ name: "Presentations", subs: ["Decks"] }, "Meetings and papers"];
    const v = show("admin");
    const picker = [...v.querySelectorAll("#d-folder option")].map(o => o.textContent);
    expect(picker).toEqual(["Presentations", "Meetings and papers"]);
    const f = v.querySelector("#d-folder"); f.value = "Presentations"; f.dispatchEvent(new Event("change"));
    expect([...v.querySelectorAll("#d-sub option")].map(o => o.textContent)).toEqual(["(none)", "Decks"]);
    expect(folderNames(v)).toEqual(["Presentations", "Meetings and papers", "Other"]);
  });

  it("lets VOX move a document to another folder, clearing its subfolder", async () => {
    const v = show("admin");
    const sel = v.querySelector('[data-move="a"]');
    sel.value = "Governance";
    sel.dispatchEvent(new Event("change"));
    await new Promise(r => setTimeout(r, 0));
    expect(globalThis.__UPDATES).toContainEqual(["documents/a", { folder: "Governance", subfolder: "" }]);
  });

  it("lets VOX move a document into a subfolder", async () => {
    const v = show("admin");
    const sel = v.querySelector('[data-sub="a"]');
    sel.value = "Agendas and minutes";
    sel.dispatchEvent(new Event("change"));
    await new Promise(r => setTimeout(r, 0));
    expect(globalThis.__UPDATES).toContainEqual(["documents/a", { subfolder: "Agendas and minutes" }]);
  });
});

describe("search", () => {
  const search = (v, text) => {
    const box = v.querySelector("#d-search"); box.value = text;
    box.dispatchEvent(new Event("input"));
    return [...v.querySelectorAll("#d-list .ttl")].map(a => a.textContent);
  };

  it("finds documents by any word, across folders, and says where they live", () => {
    const v = show("admin");
    expect(search(v, "grant")).toEqual(["Grant draft"]);
    expect(v.querySelector("#d-list").textContent).toContain("Funding and finance");
  });

  it("matches folder and subfolder names, and needs every word", () => {
    const v = show("admin");
    expect(search(v, "steering packs")).toEqual(["SG pack"]);
    expect(search(v, "pack grant")).toEqual([]);
    expect(v.querySelector("#d-list").textContent).toContain("Nothing matches");
  });

  it("goes back to the folders when the search is cleared", () => {
    const v = show("admin");
    search(v, "grant");
    search(v, "");
    expect(v.querySelectorAll("details.d-fold").length).toBe(4);
  });

  it("move controls still work on a search result", async () => {
    const v = show("admin");
    search(v, "intro");
    const sel = v.querySelector('[data-move="c"]');
    sel.value = "Branding"; sel.dispatchEvent(new Event("change"));
    await new Promise(r => setTimeout(r, 0));
    expect(globalThis.__UPDATES).toContainEqual(["documents/c", { folder: "Branding", subfolder: "" }]);
  });
});

describe("levels", () => {
  it("VOX lists everything and can file at all three levels", () => {
    const v = show("admin");
    expect(globalThis.__QUERIES).toContain("documents");
    expect([...v.querySelectorAll("#d-access option")].map(o => o.value))
      .toEqual(["everyone", "steering", "admin"]);
  });

  it("steering asks only for Everyone and Steering, cannot file as Admin, and gets no move control", () => {
    const v = show("steering");
    const q = globalThis.__QUERIES.find(x => x && x.c === "documents");
    expect(q.w[0]).toEqual({ f: "access", op: "in", v: ["everyone", "steering"] });
    expect([...v.querySelectorAll("#d-access option")].map(o => o.value)).toEqual(["everyone", "steering"]);
    expect(v.querySelector("[data-move]")).toBeNull();
  });

  it("general asks only for Everyone and does not see the add form", () => {
    const v = show("general");
    const q = globalThis.__QUERIES.find(x => x && x.c === "documents");
    expect(q.w[0]).toEqual({ f: "access", op: "in", v: ["everyone"] });
    expect(v.querySelector(".card").hidden).toBe(true);
  });
});
