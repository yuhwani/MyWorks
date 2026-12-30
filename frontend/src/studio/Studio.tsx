import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { setAccount } from "./ai";
import { Editor } from "./Editor";
import { Home } from "./Home";
import { loadProject, openStore } from "./store";
import type { Project } from "./types";
import "./studio.css";

type View = { project: Project; tab: "media" | "ai" | "create" } | null;

function App({ account, username }: { account: string; username: string }) {
  const [view, setView] = useState<View>(null);
  const [ready, setReady] = useState(false);
  // #/p/<id> keeps the open project across reloads.
  useEffect(() => {
    const id = location.hash.match(/^#\/p\/(\w+)/)?.[1];
    (id ? loadProject(id) : Promise.resolve(undefined)).then(p => { if (p) setView({ project: p, tab: "media" }); }).finally(() => setReady(true));
    const onHash = () => { if (!location.hash) setView(null); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (!ready) return null;
  if (!view) return <Home username={username} open={(project, tab) => { location.hash = "/p/" + project.id; setView({ project, tab }); }} />;
  return <Editor key={view.project.id} initial={view.project} startTab={view.tab} account={account} username={username}
    back={() => { history.replaceState(null, "", location.pathname); setView(null); }} />;
}

document.title = "EditingRoom · MyWorks";
const root = createRoot(document.getElementById("root")!);
async function start() {
  const res = await fetch("/api/auth/me");
  if (res.status === 401) { location.replace("/"); return; }
  if (!res.ok) throw Error();
  const { id, username } = await res.json();
  setAccount(id);
  try { await openStore(id); }
  catch { root.render(<p className="fatal">브라우저 저장소를 사용할 수 없습니다. 시크릿 창이 아닌 일반 창에서 열어 주세요.</p>); return; }
  root.render(<App account={id} username={username} />);
}
window.addEventListener("storage", e => { if (e.key === "classrecording-account-event") location.reload(); });
void start().catch(() => root.render(<p className="fatal">로그인 상태를 확인할 수 없습니다. 새로고침해 주세요.</p>));
