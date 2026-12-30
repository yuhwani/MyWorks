import { createContext, useContext, useId, type ReactNode } from "react";
import type { Player } from "./player";
import type { Slot } from "./timing";
import type { Project } from "./types";

export type Kind = "main" | "text" | "overlay" | "audio" | "subtitle";
export interface Selection { kind: Kind; id: string; focus?: "transition" }
export type Change = Project | ((p: Project) => Project);

export interface Editor {
  project: Project; slots: Slot[]; player: Player;
  /** key: consecutive changes with the same key (typing, dragging) become one undo step */
  commit(change: Change, key?: string): void;
  selection: Selection | null; select(s: Selection | null): void;
  /** Runs a long task with a status line and a cancel button. */
  task(label: string, run: (signal: AbortSignal, status: (label: string) => void) => Promise<void>): Promise<void>;
  busy: string; notify(message: string, tone?: "error" | "ok"): void;
  account: string; username: string;
}
export const EditorContext = createContext<Editor>(null!);
export const useEditor = () => useContext(EditorContext);

export function Section({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return <section className="sec"><header><h3>{title}</h3>{actions}</header>{children}</section>;
}

export function Slider({ label, value, min, max, step = 0.01, onChange, format = v => v.toFixed(2), reset }: {
  label: string; value: number; min: number; max: number; step?: number; onChange(v: number): void; format?: (v: number) => string; reset?: number;
}) {
  const id = useId();
  return <div className="slider">
    <label htmlFor={id}>{label}<output>{format(value)}</output></label>
    <input id={id} type="range" min={min} max={max} step={step} value={value} onChange={e => onChange(+e.target.value)}
      title={reset !== undefined ? "두 번 눌러 기본값" : undefined} onDoubleClick={() => reset !== undefined && onChange(reset)} />
  </div>;
}

export function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Record<T, string>; onChange(v: T): void }) {
  return <label className="field">{label}
    <select value={value} onChange={e => onChange(e.target.value as T)}>
      {(Object.entries(options) as [T, string][]).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
    </select>
  </label>;
}

export function Chips<T extends string>({ value, options, onChange, label }: { value: T; options: Record<T, string>; onChange(v: T): void; label: string }) {
  return <div className="chips" role="radiogroup" aria-label={label}>
    {(Object.entries(options) as [T, string][]).map(([k, v]) =>
      <button key={k} type="button" role="radio" aria-checked={value === k} onClick={() => onChange(k)}>{v}</button>)}
  </div>;
}

export function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange(v: boolean): void }) {
  return <label className="toggle"><input type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} /><span>{label}</span></label>;
}

export function Color({ label, value, onChange }: { label: string; value: string; onChange(v: string): void }) {
  return <label className="color">{label}<input type="color" value={value} onChange={e => onChange(e.target.value)} /></label>;
}

export function Num({ label, value, min, max, step = 0.1, onChange, suffix = "초" }: {
  label: string; value: number; min: number; max: number; step?: number; onChange(v: number): void; suffix?: string;
}) {
  return <label className="num">{label}
    <span><input type="number" min={min} max={max} step={step} value={Math.round(value * 100) / 100}
      onChange={e => { const v = +e.target.value; if (isFinite(v)) onChange(Math.min(max, Math.max(min, v))); }} />{suffix}</span>
  </label>;
}

export const bytes = (n: number) => n > 1e9 ? (n / 1e9).toFixed(1) + "GB" : n > 1e6 ? Math.round(n / 1e6) + "MB" : Math.round(n / 1e3) + "KB";

export function download(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
