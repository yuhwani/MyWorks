// EditingRoom project model. Times are seconds on the timeline unless the name says "source".
export type Ratio = "16:9" | "9:16" | "1:1" | "4:5";
export const RATIOS: Ratio[] = ["16:9", "9:16", "1:1", "4:5"];
export type AssetKind = "video" | "image" | "audio";

export interface Asset {
  id: string; kind: AssetKind; name: string; mime: string;
  duration: number; width: number; height: number;
  audio: boolean | null;     // null: not analysed yet
  thumbs: string[];          // small JPEG data URLs (video: spread over the clip)
  peaks?: number[];          // loudness 0..1, PEAK_RATE values per source second
  origin: "local" | "album" | "generated" | "recorded";
  label?: number;            // #n, how the user and the AI refer to it
  role?: AssetRole; note?: string;               // instructions for AI editing
  transcript?: { start: number; end: number; text: string }[];   // what is said in it (Whisper)
}
export const ROLES = { auto: "AI가 판단", lead: "주인공", must: "꼭 사용", reference: "참고만", skip: "사용 안 함" } as const;
export type AssetRole = keyof typeof ROLES;
export const labelOf = (assets: Asset[], a: Asset) => a.label ?? assets.indexOf(a) + 1;
export const nextLabel = (assets: Asset[]) => Math.max(0, ...assets.map((a, i) => a.label ?? i + 1)) + 1;
export const PEAK_RATE = 20;

export const FILTERS = {
  none: "원본", vivid: "비비드", warm: "따뜻하게", cool: "시원하게", film: "필름",
  mono: "흑백", vintage: "빈티지", dream: "몽환", noir: "누아르",
} as const;
export type FilterName = keyof typeof FILTERS;
export interface Look { filter: FilterName; brightness: number; contrast: number; saturation: number; vignette: boolean }

export const TRANSITIONS = {
  none: "없음", fade: "크로스페이드", black: "검정 페이드", white: "흰색 플래시", slide: "슬라이드",
  push: "밀어내기", wipe: "와이프", zoom: "줌", circle: "원형 열기", blur: "블러",
} as const;
export type TransitionName = keyof typeof TRANSITIONS;

export const MOTIONS = { none: "고정", in: "줌 인", out: "줌 아웃", left: "왼쪽 이동", right: "오른쪽 이동", beat: "박자 들썩", sway: "좌우 흔들" } as const;
export type Motion = keyof typeof MOTIONS;
export type Fit = "cover" | "contain" | "blur";

export const THEMES = {
  ocean: ["#081739", "#1453a8", "#76eaff"], sunset: ["#390f32", "#bf4053", "#ffc576"],
  forest: ["#042736", "#08756b", "#bafa8a"], violet: ["#1c1140", "#6139bc", "#f3a5ff"],
  peach: ["#3b1a1a", "#e07a5f", "#ffe3c2"], night: ["#05060c", "#1e2246", "#9aa8ff"],
  mono: ["#0b0b0d", "#3a3b40", "#f2f2f2"],
} as const;
export type Theme = keyof typeof THEMES;
export const THEME_NAMES: Record<Theme, string> = { ocean: "바다", sunset: "노을", forest: "숲", violet: "보라", peach: "복숭아", night: "밤", mono: "모노" };

export interface Card { title: string; caption: string; theme: Theme }
export interface MainClip {
  id: string; kind: "media" | "card"; asset?: string;
  in: number; out: number;          // source seconds; images and cards use in=0, out=duration
  speed: number; volume: number; muted: boolean; fadeIn: number; fadeOut: number;
  fit: Fit; zoom: number; panX: number; panY: number; motion: Motion; look: Look;
  rotate?: 0 | 90 | 180 | 270; flipH?: boolean;
  transition: { type: TransitionName; duration: number };   // into the next clip
  card?: Card;
}

export const TEXT_STYLES = {
  plain: "기본", outline: "테두리", box: "박스", highlight: "형광펜", neon: "네온", lower: "하단 자막바", title: "타이틀",
} as const;
export type TextStyle = keyof typeof TEXT_STYLES;
export const FONTS = {
  sans: '"Pretendard","Noto Sans KR","Malgun Gothic","Apple SD Gothic Neo",sans-serif',
  heavy: '"Pretendard","Noto Sans KR","Malgun Gothic","Apple SD Gothic Neo",sans-serif',
  serif: '"Noto Serif KR","Nanum Myeongjo","Batang","AppleMyungjo",serif',
} as const;
export const FONT_NAMES: Record<keyof typeof FONTS, string> = { sans: "고딕", heavy: "굵은 고딕", serif: "명조" };
export type Font = keyof typeof FONTS;
export const ANIMS_IN = { none: "없음", fade: "페이드", up: "위로", left: "옆에서", pop: "팝", type: "타자기", blur: "블러" } as const;
export const ANIMS_OUT = { none: "없음", fade: "페이드", down: "아래로", pop: "축소" } as const;
export type AnimIn = keyof typeof ANIMS_IN;
export type AnimOut = keyof typeof ANIMS_OUT;

export interface Timed { id: string; start: number; duration: number }
export interface TextItem extends Timed {
  text: string; style: TextStyle; font: Font; size: number;   // size: % of the frame's short side
  color: string; accent: string; align: "left" | "center" | "right";
  x: number; y: number;                                       // anchor 0..1
  animIn: AnimIn; animOut: AnimOut;
}
export interface Overlay extends Timed {
  asset: string; in: number; x: number; y: number; scale: number;   // scale: width as share of the frame
  opacity: number; radius: number; volume: number; muted: boolean;
}
export interface AudioItem extends Timed {
  asset: string; in: number; volume: number; fadeIn: number; fadeOut: number;
  role: "music" | "voice" | "sfx"; duck: boolean;
}
export interface Subtitle { id: string; start: number; end: number; text: string }
export interface SubtitleStyle { enabled: boolean; style: TextStyle; size: number; y: number; color: string; accent: string }
export interface Reply { question: string; answer: string }
export interface ChatLine { role: "user" | "ai"; text: string }

export interface Project {
  v: 2; id: string; name: string; ratio: Ratio; background: string;
  created: number; updated: number; thumb?: string;
  assets: Asset[]; main: MainClip[]; texts: TextItem[]; overlays: Overlay[]; audio: AudioItem[];
  subtitles: Subtitle[]; subtitleStyle: SubtitleStyle;
  ducking: number;      // music level while someone speaks (1 = no ducking)
  bpm?: number;         // tempo of the background music, for beat motions (default 110)
  prompt: string; seconds: number; replies: Reply[]; chat: ChatLine[];
  gen?: GenState;       // AI 제작: characters, story and generated scenes
}

/** A generation job on the server (fal.ai), as the editor remembers it. */
export interface GenJob {
  id: string; kind: "image" | "video"; status: "queued" | "running" | "done" | "error"; error?: string | null;
  refs?: string[];      // character pictures a frame was drawn with
  from?: string;        // the frame a video was made from
}
export interface GenCharacter {
  id: string; name: string; description: string;
  photo?: string;                 // asset id of the user's own picture of it
  ref?: string;                   // asset id of the chosen reference picture (used in every scene)
  candidates: string[];           // generated pictures to choose from
  latest?: string[];              // the newest round of candidates
  chat?: ChatLine[];              // revision requests and the AI's answers
  role?: string;
  job?: GenJob;
}
export interface GenScene {
  key: string; title: string; setting: string; action: string; camera: string; characters: string[];
  line: string; seconds: number; image_prompt: string; motion_prompt: string;
  frames: string[]; frame?: string;           // generated first frames (asset ids) and the chosen one
  drawnWith?: string;                         // the prompt the chosen frame was drawn from (to spot outdated frames)
  drawnRefs?: string[];                       // and the character pictures
  videoFrom?: string;                         // the frame the newest video was made from
  use?: "final" | "draft" | "frame";          // which take goes on the timeline (default: the best there is)
  own?: string;                               // the user's own video/photo (asset id): nothing is generated for this scene
  ownNote?: string;                           // what it shows, for the AI
  draft?: string; final?: string;             // video assets
  jobs: { image?: GenJob; draft?: GenJob; final?: GenJob };
}
export const GEN_STYLES = {
  anim3d: "3D 애니메이션", anim2d: "2D 애니메이션", storybook: "동화 일러스트", watercolor: "수채화", clay: "클레이",
  film: "실사 영화", pixel: "픽셀 아트", own: "내 그림 화풍 그대로",
} as const;
export type GenStyle = keyof typeof GEN_STYLES;
export interface GenState {
  idea: string; style: GenStyle; seconds: number; sound: boolean;
  characters: GenCharacter[]; title: string; styleEn: string; scenes: GenScene[]; chat: ChatLine[];
  step?: number; reached?: number;     // the wizard step on screen, and the furthest one reached
}
export const newGen = (idea = ""): GenState =>
  ({ idea, style: "anim3d", seconds: 30, sound: false, characters: [], title: "", styleEn: "", scenes: [], chat: [] });

export const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
export const look = (): Look => ({ filter: "none", brightness: 1, contrast: 1, saturation: 1, vignette: false });

export function mediaClip(asset: Asset, patch: Partial<MainClip> = {}): MainClip {
  const length = asset.kind === "video" ? asset.duration : 4;
  return {
    id: uid(), kind: "media", asset: asset.id, in: 0, out: length, speed: 1, volume: 1, muted: false,
    fadeIn: 0, fadeOut: 0, fit: "cover", zoom: 1, panX: 0, panY: 0,
    motion: asset.kind === "image" ? "in" : "none", look: look(),
    transition: { type: "fade", duration: 0.5 }, ...patch,
  };
}
export function cardClip(card: Partial<Card> = {}, seconds = 3): MainClip {
  return {
    id: uid(), kind: "card", in: 0, out: seconds, speed: 1, volume: 1, muted: true, fadeIn: 0, fadeOut: 0,
    fit: "cover", zoom: 1, panX: 0, panY: 0, motion: "none", look: look(),
    transition: { type: "fade", duration: 0.5 },
    card: { title: "제목", caption: "", theme: "violet", ...card },
  };
}
export function textItem(patch: Partial<TextItem> = {}): TextItem {
  return {
    id: uid(), start: 0, duration: 3, text: "텍스트를 입력하세요", style: "plain", font: "heavy", size: 8,
    color: "#ffffff", accent: "#7c5cff", align: "center", x: 0.5, y: 0.5, animIn: "fade", animOut: "fade", ...patch,
  };
}
export const TEXT_PRESETS: { label: string; patch: Partial<TextItem> }[] = [
  { label: "큰 제목", patch: { text: "제목", style: "title", size: 11, font: "heavy", animIn: "up" } },
  { label: "부제목", patch: { text: "부제목을 입력하세요", style: "plain", size: 5.5, font: "sans", y: 0.62 } },
  { label: "테두리 강조", patch: { text: "강조 문구", style: "outline", size: 9, animIn: "pop" } },
  { label: "박스 라벨", patch: { text: "라벨", style: "box", size: 6, accent: "#ff5c7a", animIn: "pop" } },
  { label: "형광펜", patch: { text: "중요한 한 줄", style: "highlight", size: 7, color: "#111111", accent: "#ffe14d", animIn: "left" } },
  { label: "네온", patch: { text: "NEON", style: "neon", size: 12, color: "#ffffff", accent: "#29e6ff", animIn: "blur" } },
  { label: "하단 자막바", patch: { text: "이름 · 설명", style: "lower", size: 5, align: "left", x: 0.07, y: 0.82, accent: "#7c5cff", animIn: "left" } },
  { label: "명조 감성", patch: { text: "그날의 기억", style: "plain", font: "serif", size: 9, animIn: "type" } },
];

export function newProject(ratio: Ratio = "16:9", name = "새 프로젝트"): Project {
  const now = Date.now();
  return {
    v: 2, id: uid(), name, ratio, background: "#000000", created: now, updated: now,
    assets: [], main: [], texts: [], overlays: [], audio: [], subtitles: [],
    subtitleStyle: { enabled: true, style: "outline", size: 5, y: 0.88, color: "#ffffff", accent: "#000000" },
    ducking: 0.3, prompt: "", seconds: 30, replies: [], chat: [],
  };
}

// First EditingRoom drafts were a list of motion-graphic scenes split by weight.
export function migrate(raw: any): Project {
  if (raw?.v === 2) return raw as Project;
  const p = newProject(raw?.ratio === "9:16" || raw?.ratio === "1:1" ? raw.ratio : "16:9", "이전 초안");
  const scenes = Array.isArray(raw?.scenes) ? raw.scenes : [];
  const total = scenes.reduce((n: number, s: any) => n + (+s.weight || 1), 0) || 1;
  p.main = scenes.map((s: any) => cardClip({ title: s.title ?? "", caption: s.caption ?? "", theme: s.theme in THEMES ? s.theme : "violet" },
    Math.max(1, Math.round((raw.seconds ?? 30) * (+s.weight || 1) / total * 10) / 10)));
  if (raw?.fade === false) p.main.forEach(c => c.transition.type = "none");
  p.prompt = raw?.prompt ?? ""; p.replies = raw?.replies ?? []; p.seconds = raw?.seconds ?? 30;
  return p;
}

export const SIZES: Record<Ratio, [number, number]> = { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080], "4:5": [1080, 1350] };
export function frameSize(ratio: Ratio, height: 720 | 1080): [number, number] {
  const [w, h] = SIZES[ratio], s = height / Math.min(w, h);
  return [Math.round(w * s / 2) * 2, Math.round(h * s / 2) * 2];
}
export const fmt = (s: number) => {
  const m = Math.floor(s / 60), r = s - m * 60;
  return m + ":" + r.toFixed(1).padStart(4, "0");
};
