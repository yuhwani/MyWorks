import { matchLoudness } from "./actions";
import { speechParts } from "./audio";
import { clipLength } from "./timing";
import {
  ANIMS_IN, ANIMS_OUT, FILTERS, FONT_NAMES, labelOf, MOTIONS, RATIOS, TEXT_STYLES, THEME_NAMES, THEMES, TRANSITIONS, uid,
  type AudioItem, type MainClip, type Overlay, type Project, type Subtitle, type TextItem,
} from "./types";
import { Chips, Choice, Color, Num, Section, Slider, Toggle, useEditor } from "./ui";

const pct = (v: number) => Math.round(v * 100) + "%";
const sec = (v: number) => v.toFixed(1) + "초";

export function Inspector({ actions }: { actions: { split(): void; remove(): void; duplicate(): void } }) {
  const { project: p, selection } = useEditor();
  if (!selection) return <ProjectSettings />;
  const tools = <div className="row tools">
    <button type="button" onClick={actions.split} title="재생 헤드에서 자르기 (S)">자르기</button>
    <button type="button" onClick={actions.duplicate} title="복제 (Ctrl+D)">복제</button>
    <button type="button" className="danger" onClick={actions.remove} title="삭제 (Delete)">삭제</button>
  </div>;
  const find = <T extends { id: string }>(l: T[]) => l.find(x => x.id === selection.id);
  switch (selection.kind) {
    case "main": { const c = find(p.main); return c ? <ClipPanel c={c} tools={tools} /> : <ProjectSettings />; }
    case "text": { const t = find(p.texts); return t ? <TextPanel t={t} tools={tools} /> : <ProjectSettings />; }
    case "overlay": { const o = find(p.overlays); return o ? <OverlayPanel o={o} tools={tools} /> : <ProjectSettings />; }
    case "audio": { const a = find(p.audio); return a ? <AudioPanel a={a} tools={tools} /> : <ProjectSettings />; }
    case "subtitle": { const s = find(p.subtitles); return s ? <SubtitleItem s={s} tools={tools} /> : <ProjectSettings />; }
  }
}

function useUpdate<T extends { id: string }>(list: "main" | "texts" | "overlays" | "audio" | "subtitles", item: T) {
  const { commit } = useEditor();
  return (patch: Partial<T>, key = Object.keys(patch).join(",")) =>
    commit(q => ({ ...q, [list]: (q[list] as unknown as T[]).map(x => x.id === item.id ? { ...x, ...patch } : x) }), item.id + ":" + key);
}

function ClipPanel({ c, tools }: { c: MainClip; tools: React.ReactNode }) {
  const { project: p, commit, task, notify, selection, slots } = useEditor();
  const set = useUpdate<MainClip>("main", c);
  const asset = c.asset ? p.assets.find(a => a.id === c.asset) : undefined;
  const video = asset?.kind === "video", last = slots.at(-1)?.clip.id === c.id;
  const look = (patch: Partial<MainClip["look"]>) => set({ look: { ...c.look, ...patch } }, "look:" + Object.keys(patch));

  async function smartCut() {
    await task("무음 구간 찾는 중", async () => {
      const parts = await speechParts(c);
      if (!parts.length) throw Error("말소리를 찾지 못했습니다.");
      const removed = (c.out - c.in) - parts.reduce((n, [a, b]) => n + b - a, 0);
      if (removed < 0.3) { notify("잘라낼 무음 구간이 없습니다.", "ok"); return; }
      commit(q => {
        const i = q.main.findIndex(x => x.id === c.id);
        const pieces = parts.map(([a, b], k): MainClip => ({ ...c, id: k ? uid() : c.id, in: a, out: b, fadeIn: 0, fadeOut: 0,
          transition: k === parts.length - 1 ? c.transition : { type: "none", duration: 0 } }));
        const main = [...q.main]; main.splice(i, 1, ...pieces);
        return { ...q, main };
      });
      notify(`무음 ${removed.toFixed(1)}초를 잘라 ${parts.length}개 클립으로 나눴습니다.`, "ok");
    });
  }

  return <>
    <h2 className="insp-title">{c.kind === "card" ? "타이틀 화면" : asset?.kind === "image" ? "사진 클립" : "영상 클립"}<small>{asset?.name}</small></h2>
    {tools}
    {selection?.focus === "transition" || <>
      {c.card && <Section title="타이틀">
        <label className="field">제목<input maxLength={60} value={c.card.title} onChange={e => set({ card: { ...c.card!, title: e.target.value } }, "title")} /></label>
        <label className="field">부제<textarea rows={2} maxLength={120} value={c.card.caption} onChange={e => set({ card: { ...c.card!, caption: e.target.value } }, "caption")} /></label>
        <div className="swatches">{(Object.keys(THEMES) as (keyof typeof THEMES)[]).map(k =>
          <button key={k} type="button" aria-pressed={c.card!.theme === k} title={THEME_NAMES[k]} style={{ background: `linear-gradient(120deg,${THEMES[k][0]},${THEMES[k][1]},${THEMES[k][2]})` }}
            onClick={() => set({ card: { ...c.card!, theme: k } })} />)}</div>
      </Section>}
      <Section title="길이와 속도">
        {video ? <>
          <div className="row">
            <Num label="시작(원본)" value={c.in} min={0} max={c.out - 0.1} onChange={v => set({ in: v })} />
            <Num label="끝(원본)" value={c.out} min={c.in + 0.1} max={asset!.duration} onChange={v => set({ out: v })} />
          </div>
          <div className="chips" role="radiogroup" aria-label="속도">{[0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3].map(v =>
            <button key={v} type="button" role="radio" aria-checked={c.speed === v} onClick={() => set({ speed: v })}>{v}×</button>)}</div>
          <Slider label="속도 직접 조절" value={c.speed} min={0.25} max={4} step={0.05} reset={1} format={v => v.toFixed(2) + "×"} onChange={v => set({ speed: v })} />
          <small className="hint">재생 길이 {clipLength(c).toFixed(1)}초 · 원본 {asset!.duration.toFixed(1)}초</small>
        </> : <Num label="재생 길이" value={c.out - c.in} min={0.3} max={600} onChange={v => set({ in: 0, out: v })} />}
      </Section>
      {c.kind === "media" && <Section title="화면">
        <Chips label="화면 맞춤" value={c.fit} options={{ cover: "꽉 채우기", contain: "전체 보기", blur: "흐린 배경" }} onChange={v => set({ fit: v })} />
        <Slider label="확대" value={c.zoom} min={1} max={3} reset={1} format={v => v.toFixed(2) + "×"} onChange={v => set({ zoom: v })} />
        <div className="row">
          <Slider label="가로 위치" value={c.panX} min={-1} max={1} reset={0} format={v => v.toFixed(2)} onChange={v => set({ panX: v })} />
          <Slider label="세로 위치" value={c.panY} min={-1} max={1} reset={0} format={v => v.toFixed(2)} onChange={v => set({ panY: v })} />
        </div>
        <Choice label="움직임 (켄 번즈)" value={c.motion} options={MOTIONS} onChange={v => set({ motion: v })} />
        <div className="row">
          <button type="button" title="90도 회전 (옆으로 찍힌 영상 세우기)" onClick={() => set({ rotate: (((c.rotate ?? 0) + 90) % 360) as MainClip["rotate"] })}>↻ 회전 {c.rotate ? c.rotate + "°" : ""}</button>
          <button type="button" aria-pressed={!!c.flipH} onClick={() => set({ flipH: !c.flipH })}>⇋ 좌우 반전</button>
        </div>
        <label className="field">미디어 바꾸기 (편집 설정은 유지)
          <select value={c.asset} onChange={e => {
            const a = p.assets.find(x => x.id === e.target.value);
            if (!a) return;
            const len = c.out - c.in;
            set(a.kind === "video" ? { asset: a.id, in: 0, out: Math.min(a.duration, len * (asset?.kind === "video" ? 1 : c.speed)) } : { asset: a.id, in: 0, out: len, speed: 1 });
          }}>{p.assets.filter(a => a.kind !== "audio").map(a => <option key={a.id} value={a.id}>#{labelOf(p.assets, a)} {a.name}</option>)}</select>
        </label>
      </Section>}
      <Section title="색감">
        <div className="filters">{(Object.entries(FILTERS) as [keyof typeof FILTERS, string][]).map(([k, v]) =>
          <button key={k} type="button" aria-pressed={c.look.filter === k} className={"f-" + k} onClick={() => look({ filter: k })}>
            {asset?.thumbs[0] && <img src={asset.thumbs[Math.min(1, asset.thumbs.length - 1)]} alt="" />}<span>{v}</span></button>)}</div>
        <Slider label="밝기" value={c.look.brightness} min={0.5} max={1.6} reset={1} format={pct} onChange={v => look({ brightness: v })} />
        <Slider label="대비" value={c.look.contrast} min={0.5} max={1.8} reset={1} format={pct} onChange={v => look({ contrast: v })} />
        <Slider label="채도" value={c.look.saturation} min={0} max={2} reset={1} format={pct} onChange={v => look({ saturation: v })} />
        <Toggle label="비네트 (가장자리 어둡게)" checked={c.look.vignette} onChange={v => look({ vignette: v })} />
        <button type="button" className="link" onClick={() => commit(q => ({ ...q, main: q.main.map(x => x.kind === c.kind ? { ...x, look: { ...c.look } } : x) }))}>이 색감을 모든 클립에 적용</button>
      </Section>
      {video && <Section title="소리">
        <Toggle label="음소거" checked={c.muted} onChange={v => set({ muted: v })} />
        <Slider label="볼륨" value={c.volume} min={0} max={2} reset={1} format={pct} onChange={v => set({ volume: v })} />
        <div className="row">
          <Slider label="페이드 인" value={c.fadeIn} min={0} max={5} step={0.1} reset={0} format={sec} onChange={v => set({ fadeIn: v })} />
          <Slider label="페이드 아웃" value={c.fadeOut} min={0} max={5} step={0.1} reset={0} format={sec} onChange={v => set({ fadeOut: v })} />
        </div>
        <button type="button" disabled={asset?.audio === false} onClick={smartCut} title="말이 없는 구간을 찾아 잘라냅니다">✂ 스마트 컷 · 무음 구간 자동 제거</button>
      </Section>}
    </>}
    <Section title={last ? "전환 (마지막 클립)" : "다음 클립으로 전환"}>
      {last ? <small className="hint">마지막 클립 뒤에는 전환이 없습니다. 끝을 부드럽게 하려면 검정 페이드 타이틀을 추가하세요.</small> : <>
        <div className="transitions">{(Object.entries(TRANSITIONS) as [MainClip["transition"]["type"], string][]).map(([k, v]) =>
          <button key={k} type="button" aria-pressed={c.transition.type === k} onClick={() => set({ transition: { type: k, duration: c.transition.duration || 0.5 } })}>
            <i className={"tr-" + k} />{v}</button>)}</div>
        {c.transition.type !== "none" && <Slider label="전환 길이" value={c.transition.duration} min={0.2} max={2} step={0.1} reset={0.5} format={sec}
          onChange={v => set({ transition: { ...c.transition, duration: v } })} />}
        <button type="button" className="link" onClick={() => commit(q => ({ ...q, main: q.main.map(x => ({ ...x, transition: { ...c.transition } })) }))}>모든 클립에 같은 전환 적용</button>
      </>}
    </Section>
  </>;
}

function TextPanel({ t, tools }: { t: TextItem; tools: React.ReactNode }) {
  const set = useUpdate<TextItem>("texts", t);
  return <>
    <h2 className="insp-title">텍스트</h2>
    {tools}
    <Section title="내용">
      <textarea id="text-editor" rows={3} maxLength={300} value={t.text} onChange={e => set({ text: e.target.value }, "text")} />
      <div className="text-styles">{(Object.entries(TEXT_STYLES) as [TextItem["style"], string][]).map(([k, v]) =>
        <button key={k} type="button" aria-pressed={t.style === k} className={"ts-" + k} onClick={() => set({ style: k })}>{v}</button>)}</div>
      <div className="row">
        <Choice label="글꼴" value={t.font} options={FONT_NAMES} onChange={v => set({ font: v })} />
        <Chips label="정렬" value={t.align} options={{ left: "왼쪽", center: "가운데", right: "오른쪽" }} onChange={v => set({ align: v })} />
      </div>
      <Slider label="크기" value={t.size} min={2} max={20} step={0.1} reset={8} format={v => v.toFixed(1)} onChange={v => set({ size: v })} />
      <div className="row"><Color label="글자색" value={t.color} onChange={v => set({ color: v })} /><Color label="강조색" value={t.accent} onChange={v => set({ accent: v })} /></div>
    </Section>
    <Section title="위치">
      <div className="positions">{[[0.5, 0.15, "위"], [0.5, 0.5, "가운데"], [0.5, 0.8, "아래"]].map(([x, y, l]) =>
        <button key={l} type="button" onClick={() => set({ x: x as number, y: y as number, align: "center" })}>{l}</button>)}</div>
      <div className="row">
        <Slider label="가로" value={t.x} min={0} max={1} reset={0.5} format={pct} onChange={v => set({ x: v })} />
        <Slider label="세로" value={t.y} min={0} max={1} reset={0.5} format={pct} onChange={v => set({ y: v })} />
      </div>
      <small className="hint">미리보기 화면에서 끌어서 옮길 수도 있습니다.</small>
    </Section>
    <Section title="애니메이션과 시간">
      <div className="row">
        <Choice label="등장" value={t.animIn} options={ANIMS_IN} onChange={v => set({ animIn: v })} />
        <Choice label="퇴장" value={t.animOut} options={ANIMS_OUT} onChange={v => set({ animOut: v })} />
      </div>
      <div className="row">
        <Num label="시작" value={t.start} min={0} max={3600} onChange={v => set({ start: v })} />
        <Num label="길이" value={t.duration} min={0.2} max={3600} onChange={v => set({ duration: v })} />
      </div>
    </Section>
  </>;
}

function OverlayPanel({ o, tools }: { o: Overlay; tools: React.ReactNode }) {
  const { project: p } = useEditor();
  const set = useUpdate<Overlay>("overlays", o);
  const asset = p.assets.find(a => a.id === o.asset);
  return <>
    <h2 className="insp-title">화면 속 화면<small>{asset?.name}</small></h2>
    {tools}
    <Section title="배치">
      <div className="positions">{[[0.25, 0.28, "왼쪽 위"], [0.75, 0.28, "오른쪽 위"], [0.25, 0.72, "왼쪽 아래"], [0.75, 0.72, "오른쪽 아래"], [0.5, 0.5, "가운데"]].map(([x, y, l]) =>
        <button key={l} type="button" onClick={() => set({ x: x as number, y: y as number })}>{l}</button>)}</div>
      <Slider label="크기" value={o.scale} min={0.05} max={1} reset={0.36} format={pct} onChange={v => set({ scale: v })} />
      <Slider label="모서리 둥글게" value={o.radius} min={0} max={1} reset={0.12} format={pct} onChange={v => set({ radius: v })} />
      <Slider label="투명도" value={o.opacity} min={0} max={1} reset={1} format={pct} onChange={v => set({ opacity: v })} />
    </Section>
    <Section title="시간">
      <div className="row">
        <Num label="시작" value={o.start} min={0} max={3600} onChange={v => set({ start: v })} />
        <Num label="길이" value={o.duration} min={0.2} max={asset?.kind === "video" ? asset.duration - o.in : 3600} onChange={v => set({ duration: v })} />
      </div>
    </Section>
    {asset?.kind === "video" && <Section title="소리">
      <Toggle label="음소거" checked={o.muted} onChange={v => set({ muted: v })} />
      <Slider label="볼륨" value={o.volume} min={0} max={2} reset={1} format={pct} onChange={v => set({ volume: v })} />
    </Section>}
  </>;
}

function AudioPanel({ a, tools }: { a: AudioItem; tools: React.ReactNode }) {
  const { project: p } = useEditor();
  const set = useUpdate<AudioItem>("audio", a);
  const asset = p.assets.find(x => x.id === a.asset);
  return <>
    <h2 className="insp-title">{a.role === "voice" ? "내레이션" : a.role === "music" ? "배경음악" : "효과음"}<small>{asset?.name}</small></h2>
    {tools}
    <Section title="소리">
      <Chips label="종류" value={a.role} options={{ music: "음악", voice: "내레이션", sfx: "효과음" }} onChange={v => set({ role: v, duck: v === "music" })} />
      <Slider label="볼륨" value={a.volume} min={0} max={2} reset={1} format={pct} onChange={v => set({ volume: v })} />
      <div className="row">
        <Slider label="페이드 인" value={a.fadeIn} min={0} max={8} step={0.1} reset={0} format={sec} onChange={v => set({ fadeIn: v })} />
        <Slider label="페이드 아웃" value={a.fadeOut} min={0} max={8} step={0.1} reset={0} format={sec} onChange={v => set({ fadeOut: v })} />
      </div>
      {a.role === "music" && <Toggle label="말할 때 자동으로 줄이기 (오토 더킹)" checked={a.duck} onChange={v => set({ duck: v })} />}
    </Section>
    <Section title="시간">
      <div className="row">
        <Num label="시작" value={a.start} min={0} max={3600} onChange={v => set({ start: v })} />
        <Num label="길이" value={a.duration} min={0.2} max={asset ? asset.duration - a.in : 3600} onChange={v => set({ duration: v })} />
      </div>
      <Num label="원본에서 시작" value={a.in} min={0} max={asset ? Math.max(0, asset.duration - 0.2) : 0} onChange={v => set({ in: v, duration: Math.min(a.duration, (asset?.duration ?? 0) - v) })} />
    </Section>
  </>;
}

function SubtitleItem({ s, tools }: { s: Subtitle; tools: React.ReactNode }) {
  const set = useUpdate<Subtitle>("subtitles", s);
  return <>
    <h2 className="insp-title">자막 한 줄</h2>
    {tools}
    <Section title="내용">
      <textarea rows={2} maxLength={200} value={s.text} onChange={e => set({ text: e.target.value }, "text")} />
      <div className="row">
        <Num label="시작" value={s.start} min={0} max={s.end - 0.1} onChange={v => set({ start: v })} />
        <Num label="끝" value={s.end} min={s.start + 0.1} max={36000} onChange={v => set({ end: v })} />
      </div>
      <small className="hint">자막 모양은 왼쪽 ‘자막’ 탭에서 한 번에 바꿉니다.</small>
    </Section>
  </>;
}

function ProjectSettings() {
  const { project: p, commit } = useEditor();
  const set = (patch: Partial<Project>, key?: string) => commit(q => ({ ...q, ...patch }), "project:" + (key ?? Object.keys(patch).join()));
  return <>
    <h2 className="insp-title">프로젝트<small>클립을 선택하면 속성이 여기에 나옵니다.</small></h2>
    <Section title="화면">
      <Chips label="화면 비율" value={p.ratio} options={Object.fromEntries(RATIOS.map(r => [r, r + (r === "16:9" ? " 유튜브" : r === "9:16" ? " 쇼츠" : r === "4:5" ? " 피드" : " 정사각")])) as Record<Project["ratio"], string>}
        onChange={v => set({ ratio: v })} />
      <Color label="배경색" value={p.background} onChange={v => set({ background: v })} />
    </Section>
    <Section title="오디오">
      <Slider label="말할 때 음악 크기 (오토 더킹)" value={p.ducking} min={0} max={1} reset={0.3} format={pct} onChange={v => set({ ducking: v })} />
      <LoudnessButton />
    </Section>
    <Section title="단축키">
      <dl className="keys">
        <dt>Space</dt><dd>재생 / 일시정지</dd><dt>S</dt><dd>재생 헤드에서 자르기</dd><dt>Delete</dt><dd>선택 삭제</dd>
        <dt>Ctrl+D</dt><dd>복제</dd><dt>Ctrl+C / Ctrl+V</dt><dd>복사 / 재생 헤드에 붙여넣기</dd><dt>Ctrl+Z / Ctrl+Y</dt><dd>실행 취소 / 다시 실행</dd><dt>← →</dt><dd>한 프레임 (Shift: 1초)</dd>
        <dt>Ctrl+휠, + −</dt><dd>타임라인 확대 / 축소</dd>
      </dl>
    </Section>
  </>;
}

export function LoudnessButton() {
  const { project: p, commit, task, notify } = useEditor();
  return <button type="button" title="기기마다 다른 소리 크기를 비슷하게 맞추고, 음악은 말소리 아래로 둡니다"
    onClick={() => task("소리 크기 맞추는 중", async signal => {
      const r = await matchLoudness(p, signal);
      if (!r.changed) { notify("맞출 소리가 없습니다.", "ok"); return; }
      commit(q => ({ ...q, main: q.main.map(c => r.project.main.find(x => x.id === c.id) ?? c),
        overlays: q.overlays.map(o => r.project.overlays.find(x => x.id === o.id) ?? o), audio: q.audio.map(a => r.project.audio.find(x => x.id === a.id) ?? a) }));
      notify(`${r.changed}개 소리의 크기를 맞췄습니다.`, "ok");
    })}>🔊 소리 크기 자동 맞추기</button>;
}
