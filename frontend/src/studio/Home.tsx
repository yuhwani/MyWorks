import { useEffect, useState } from "react";
import { Icon } from "../components/Icon";
import { deleteProject, listProjects, loadProject, saveProject, usage, type Summary } from "./store";
import { newProject, RATIOS, uid, type Project, type Ratio } from "./types";
import { bytes } from "./ui";

const RATIO_LABEL: Record<Ratio, string> = { "16:9": "가로 16:9 · 유튜브", "9:16": "세로 9:16 · 쇼츠", "1:1": "정사각 1:1", "4:5": "피드 4:5" };

export function Home({ open, username }: { open(p: Project, tab: "media" | "ai" | "create"): void; username: string }) {
  const [list, setList] = useState<Summary[]>();
  const [ratio, setRatio] = useState<Ratio>("16:9");
  const [prompt, setPrompt] = useState("");
  const [space, setSpace] = useState<{ used: number; quota: number }>();
  const [error, setError] = useState("");
  const refresh = () => { listProjects().then(setList).catch(() => setError("프로젝트를 불러오지 못했습니다.")); void usage().then(setSpace); };
  useEffect(refresh, []);

  async function start(tab: "media" | "ai" | "create") {
    const p = newProject(ratio, tab === "ai" && prompt.trim() ? prompt.trim().slice(0, 30) : "새 프로젝트");
    if (tab === "ai") p.prompt = prompt.trim();
    await saveProject(p);
    open(p, tab);
  }
  async function act(id: string, what: "open" | "rename" | "copy" | "delete") {
    const p = await loadProject(id);
    if (!p) return refresh();
    if (what === "open") return open(p, "media");
    if (what === "rename") {
      const name = prompt_("새 이름", p.name);
      if (name?.trim()) await saveProject({ ...p, name: name.trim().slice(0, 60), updated: Date.now() });
    }
    if (what === "copy") await saveProject({ ...structuredClone(p), id: uid(), name: p.name + " 사본", created: Date.now(), updated: Date.now() });
    if (what === "delete" && confirm(`‘${p.name}’ 프로젝트를 삭제할까요? 이 기기에서 지워지며 되돌릴 수 없습니다.`)) await deleteProject(id);
    refresh();
  }

  return <div className="home">
    <header className="home-top">
      <a href="/family/programs" className="ghost">‹ 프로그램</a>
      <h1><Icon name="film" size={22} /> EditingRoom</h1>
      <small>@{username}</small>
    </header>
    <section className="starts">
      <div className="start manual">
        <h2>직접 편집하기</h2>
        <p>영상·사진·음악을 타임라인에 올려 자르고, 전환·자막·색감·음악을 직접 다듬습니다.</p>
        <div className="ratios" role="radiogroup" aria-label="화면 비율">{RATIOS.map(r =>
          <button key={r} type="button" role="radio" aria-checked={ratio === r} onClick={() => setRatio(r)}>
            <i className={"shape r" + r.replace(":", "x")} />{RATIO_LABEL[r]}</button>)}</div>
        <button type="button" className="primary" onClick={() => start("media")}>새 프로젝트 만들기</button>
      </div>
      <div className="start ai">
        <h2><Icon name="sparkles" size={20} /> AI로 영상 만들기</h2>
        <p>만들고 싶은 영상을 설명하면 AI가 질문으로 기획을 다듬고, 내 사진·영상을 보고 장면 순서·자막·전환·배경음악까지 편집안을 만듭니다.</p>
        <textarea rows={3} maxLength={4000} value={prompt} onChange={e => setPrompt(e.target.value)}
          placeholder="예) 아이 첫 돌 기념 영상. 1년 동안의 사진으로 따뜻하게, 마지막엔 가족 인사." />
        <button type="button" className="primary" onClick={() => start("ai")}>AI 편집 시작 →</button>
        <small>미디어를 먼저 가져온 뒤 ‘바로 만들기’를 누르세요. 현재 계정의 Claude API 키를 사용합니다.</small>
      </div>
      <div className="start ai make">
        <h2><Icon name="kid" size={20} /> AI로 새 영상 제작</h2>
        <p>캐릭터를 만들거나 사진으로 주고, AI와 함께 스토리·배경·동작을 정하면 장면마다 캐릭터가 움직이는 영상을 생성합니다.</p>
        <div className="ratios" role="radiogroup" aria-label="화면 비율">{RATIOS.map(r =>
          <button key={r} type="button" role="radio" aria-checked={ratio === r} onClick={() => setRatio(r)}>
            <i className={"shape r" + r.replace(":", "x")} />{RATIO_LABEL[r]}</button>)}</div>
        <button type="button" className="primary" onClick={() => start("create")}>AI 제작실 열기 →</button>
        <small>fal.ai 키가 필요하며 생성한 만큼 요금이 듭니다(초안 5초 약 $0.2).</small>
      </div>
    </section>
    <section className="projects">
      <h2>내 프로젝트 {list && <small>{list.length}개{space && space.quota ? ` · 기기 저장 공간 ${bytes(space.used)} 사용` : ""}</small>}</h2>
      {error && <p role="alert">{error}</p>}
      {list && !list.length && <p className="hint">아직 프로젝트가 없습니다. 위에서 새로 시작하세요.</p>}
      <ul>{list?.map(p => <li key={p.id}>
        <button type="button" className="thumb" onClick={() => act(p.id, "open")} aria-label={p.name + " 열기"}>
          {p.thumb ? <img src={p.thumb} alt="" /> : <Icon name="film" size={28} />}<em>{p.ratio}</em></button>
        <div><strong title={p.name}>{p.name}</strong><small>{new Date(p.updated).toLocaleString("ko-KR", { dateStyle: "medium", timeStyle: "short" })} · 클립 {p.clips}개</small></div>
        <div className="row">
          <button type="button" className="ghost" onClick={() => act(p.id, "rename")}>이름</button>
          <button type="button" className="ghost" onClick={() => act(p.id, "copy")}>복제</button>
          <button type="button" className="ghost danger" onClick={() => act(p.id, "delete")}>삭제</button>
        </div>
      </li>)}</ul>
      <p className="hint">프로젝트와 미디어는 이 브라우저에 저장됩니다. 다른 기기에서 이어서 하려면 영상을 내보내 UVideo에 올리세요.</p>
    </section>
  </div>;
}
const prompt_ = (q: string, v: string) => window.prompt(q, v);
