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
  { id: "a", title: "SG pack", folder: "Meetings and papers", access: "steering", kind: "file", url: "#" },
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

describe("folders", () => {
  it("groups documents in folder order, and puts an unknown folder under Other", () => {
    const v = show("admin");
    const labels = [...v.querySelectorAll("#d-list .label")].map(e => e.textContent.trim());
    expect(labels).toEqual(["Meetings and papers", "Funding and finance", "Presentations", "Other"]);
  });

  it("uses the folder list from settings/documents when there is one", () => {
    globalThis.__FOLDERS = ["Presentations", "Meetings and papers"];
    const v = show("admin");
    const picker = [...v.querySelectorAll("#d-folder option")].map(o => o.textContent);
    expect(picker).toEqual(["Presentations", "Meetings and papers"]);
    const labels = [...v.querySelectorAll("#d-list .label")].map(e => e.textContent.trim());
    expect(labels).toEqual(["Presentations", "Meetings and papers", "Other"]);
  });

  it("lets VOX move a document to another folder", async () => {
    const v = show("admin");
    const sel = v.querySelector('[data-move="a"]');
    sel.value = "Governance";
    sel.dispatchEvent(new Event("change"));
    await new Promise(r => setTimeout(r, 0));
    expect(globalThis.__UPDATES).toContainEqual(["documents/a", { folder: "Governance" }]);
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
