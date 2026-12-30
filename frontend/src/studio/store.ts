// Projects and their media stay in this browser (IndexedDB), one space per account.
import { migrate, type Project } from "./types";

let db: IDBDatabase;
let account = "";

function req<T>(r: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}
function tx(stores: string | string[], mode: IDBTransactionMode = "readonly") {
  const t = db.transaction(stores, mode);
  const done = new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onabort = t.onerror = () => reject(t.error ?? Error("저장 실패 · 기기 저장 공간을 확인하세요."));
  });
  return { t, done };
}
const key = (id: string) => account + "/" + id;
const range = () => IDBKeyRange.bound(account + "/", account + "/\uffff");

export async function openStore(user: string) {
  account = user;
  const open = indexedDB.open("myworks-studio", 2);
  open.onupgradeneeded = () => {
    const d = open.result;
    for (const name of ["drafts", "projects", "media"]) if (!d.objectStoreNames.contains(name)) d.createObjectStore(name);
  };
  db = await req(open);
  // Bring over the one draft the first version kept per account.
  const { t, done } = tx(["drafts", "projects"], "readwrite");
  const old = await req(t.objectStore("drafts").get(user));
  if (old) {
    const p = migrate(old);
    t.objectStore("projects").put(p, key(p.id));
    t.objectStore("drafts").delete(user);
  }
  await done;
  try { await navigator.storage?.persist?.(); } catch { /* best effort */ }
}

export type Summary = Pick<Project, "id" | "name" | "ratio" | "updated" | "thumb"> & { clips: number };
export async function listProjects(): Promise<Summary[]> {
  const { t } = tx("projects");
  const all: Project[] = await req(t.objectStore("projects").getAll(range()));
  return all.map(migrate).map(p => ({ id: p.id, name: p.name, ratio: p.ratio, updated: p.updated, thumb: p.thumb, clips: p.main.length }))
    .sort((a, b) => b.updated - a.updated);
}
export async function loadProject(id: string) {
  const { t } = tx("projects");
  const p = await req(t.objectStore("projects").get(key(id)));
  return p ? migrate(p) : undefined;
}
export async function saveProject(p: Project) {
  const { t, done } = tx("projects", "readwrite");
  t.objectStore("projects").put(p, key(p.id));
  await done;
}
export async function deleteProject(id: string) {
  const all = (await req(tx("projects").t.objectStore("projects").getAll(range()))).map(migrate);
  const gone = all.find(p => p.id === id);
  const kept = new Set(all.filter(p => p.id !== id).flatMap(p => p.assets.map(a => a.id)));
  const { t, done } = tx(["projects", "media"], "readwrite");
  t.objectStore("projects").delete(key(id));
  for (const a of gone?.assets ?? []) if (!kept.has(a.id)) t.objectStore("media").delete(key(a.id));
  await done;
}
export async function putMedia(id: string, blob: Blob) {
  const { t, done } = tx("media", "readwrite");
  t.objectStore("media").put(blob, key(id));
  await done;
}
export async function getMedia(id: string): Promise<Blob | undefined> {
  return req(tx("media").t.objectStore("media").get(key(id)));
}
export async function usage() {
  const e = await navigator.storage?.estimate?.();
  return e ? { used: e.usage ?? 0, quota: e.quota ?? 0 } : undefined;
}
