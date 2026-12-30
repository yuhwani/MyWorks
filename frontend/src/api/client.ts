import type { NotebookState } from "../components/Notebook";
import type {
  AiKind, Bookmark, Course, CourseMaterials, Job, Lang, Material, Segment, SessionDetail, SessionSummary, Settings, Source,
} from "./types";

/** Slide label shown in the transcript: "7-12" with a chapter prefix, "12" without. */
/** "Chapter 8 - Graphs.pdf" -> "8": the chapter number used in slide labels (same rule as the server). */
export function deckPrefix(filename: string): string {
  return /(\d+(?:[-_.]\d+)*)/.exec(filename.replace(/\.[^.]+$/, ""))?.[1]?.slice(0, 10) ?? "";
}

export function slideLabel(prefix: string | null | undefined, page: number): string {
  return prefix ? `${prefix}-${page}` : String(page);
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export type Account = { id: string; username: string; admin: boolean };
type MemberProfile = {
  full_name: string | null;
  birth_date: string | null;
  gender: "male" | "female" | null;
  admin_message: string | null;
};

export type Member = MemberProfile & { id: string; username: string; status: "pending" | "active" | "suspended" | "rejected" };
type Registration = {
  full_name: string; username: string; password: string; birth_date: string;
  gender: NonNullable<MemberProfile["gender"]>; admin_message: string | null;
};
export type Message = { title: string; body: string };
export type Feedback = Message & { id: number; created_at: string; resolved: 0 | 1 };
export type AdminFeedback = Feedback & { username: string; full_name: string | null };
export type Announcement = Message & {
  id: number; created_at: string; personal: 0 | 1; pinned: 0 | 1; recipient: string | null;
  author: string | null; can_edit: 0 | 1;
};
export type CalendarCategory = { id: number; name: string; color: string; event_count?: number };
export type CalendarEvent = {
  id: number; event_date: string; title: string; description: string; category_id: number; can_delete: 0 | 1;
  start_date: string; kind: "single" | "period" | "repeat"; end_date: string | null;
};
type CalendarEventInput = Pick<CalendarEvent, "event_date" | "title" | "description" | "category_id" | "kind" | "end_date"> & {
  repeat_interval?: "weekly" | "monthly" | "yearly";
  weekdays?: number[];
};
type CalendarMonth = { categories: CalendarCategory[]; events: CalendarEvent[] };
export type AlbumMedia = {
  id: string; filename: string; media_type: string; size: number; created_at: string; event_title: string | null;
};
type AlbumDate = { day: string; count: number };

let accountId: string | undefined;

export function setApiAccount(account: Account | null) {
  accountId = account?.id;
}

export function currentAccountId() {
  return accountId;
}

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers = new Headers();
  if (accountId && !path.startsWith("/api/auth/")) headers.set("x-classrecording-account", accountId);
  const init: RequestInit = { method, headers };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    // Small pen saves may still be in flight when the student closes the recording window.
    if (path.includes("/notebooks/") && init.body.length < 60000) init.keepalive = true;
    headers.set("content-type", "application/json");
  }
  const r = await fetch(path, init);
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try {
      const j = await r.json();
      if (typeof j.detail === "string") msg = j.detail;
    } catch { /* not json */ }
    if (r.status === 401 && !path.startsWith("/api/auth/")) {
      window.dispatchEvent(new Event("account-expired"));
    }
    throw new ApiError(msg, r.status);
  }
  return r.json() as Promise<T>;
}

export const api = {
  me: () => req<Account>("GET", "/api/auth/me"),
  login: (username: string, password: string) => req<Account>("POST", "/api/auth/login", { username, password }),
  register: (registration: Registration) =>
    req<{ pending: boolean }>("POST", "/api/auth/register", registration),
  logout: () => req<{ ok: boolean }>("POST", "/api/auth/logout"),
  members: () => req<Member[]>("GET", "/api/auth/members"),
  setMemberSuspended: (id: string, suspended: boolean) =>
    req<{ ok: boolean }>("PATCH", `/api/auth/members/${id}`, { suspended }),
  changeAdminCredentials: (username: string, currentPassword: string, newPassword?: string) =>
    req<Account>("PATCH", "/api/auth/admin/credentials",
      { username, current_password: currentPassword, new_password: newPassword }),
  approveAccount: (id: string) => req<{ ok: boolean }>("POST", `/api/auth/pending/${id}/approve`),
  rejectAccount: (id: string) => req<{ ok: boolean }>("POST", `/api/auth/pending/${id}/reject`),
  pendingCount: () => req<{ count: number }>("GET", "/api/auth/pending/count"),
  myFeedback: () => req<Feedback[]>("GET", "/api/feedback"),
  sendFeedback: (message: Message) => req<{ ok: boolean }>("POST", "/api/feedback", message),
  adminFeedback: () => req<AdminFeedback[]>("GET", "/api/admin/feedback"),
  updateFeedback: (id: number, resolved: boolean) =>
    req<{ ok: boolean }>("PATCH", `/api/admin/feedback/${id}`, { resolved }),
  announcements: () => req<Announcement[]>("GET", "/api/announcements"),
  announcement: (id: number) => req<Announcement>("GET", `/api/announcements/${id}`),
  publishAnnouncement: (message: Message, recipientId: string | null) =>
    req<{ ok: boolean }>("POST", "/api/announcements", { ...message, recipient_id: recipientId }),
  updateAnnouncement: (id: number, message: Message) => req<{ ok: boolean }>("PATCH", `/api/announcements/${id}`, message),
  deleteAnnouncement: (id: number) => req<{ ok: boolean }>("DELETE", `/api/announcements/${id}`),
  pinAnnouncement: (id: number, pinned: boolean) =>
    req<{ ok: boolean }>("PATCH", `/api/announcements/${id}/pin`, { pinned }),
  calendar: (month: string) => req<CalendarMonth>("GET", `/api/calendar?month=${encodeURIComponent(month)}`),
  createCalendarEvent: (event: CalendarEventInput, files: File[] = []) => {
    if (!files.length) return req<CalendarEvent>("POST", "/api/calendar/events", event);
    const data = new FormData();
    data.set("event_json", JSON.stringify(event));
    for (const file of files) data.append("files", file);
    return req<CalendarEvent>("POST", "/api/calendar/events/with-media", data);
  },
  deleteCalendarEvent: (id: number) => req<{ ok: boolean }>("DELETE", `/api/calendar/events/${id}`),
  album: (day: string) => req<AlbumMedia[]>("GET", `/api/album?day=${encodeURIComponent(day)}`),
  albumDates: () => req<AlbumDate[]>("GET", "/api/album/dates"),
  uploadAlbum: (day: string, files: File[]) => {
    const data = new FormData();
    data.set("day", day);
    for (const file of files) data.append("files", file);
    return req<{ count: number }>("POST", "/api/album", data);
  },
  albumMediaUrl: (id: string, download = false) => `/api/album/media/${encodeURIComponent(id)}${download ? "?download=true" : ""}`,
  saveCalendarCategory: (category: Omit<CalendarCategory, "id">, id?: number) => id === undefined
    ? req<CalendarCategory>("POST", "/api/calendar/categories", category)
    : req<CalendarCategory>("PATCH", `/api/calendar/categories/${id}`, category),
  deleteCalendarCategory: (id: number, replacementId?: number) =>
    req<{ ok: boolean }>("DELETE", `/api/calendar/categories/${id}${replacementId === undefined ? "" : `?replacement_id=${replacementId}`}`),
  notebook: (id: number, doc: string) => req<NotebookState>("GET", `/api/courses/${id}/notebooks/${doc}`),
  saveNotebook: (id: number, doc: string, state: NotebookState) =>
    req<{ revision: number }>("PATCH", `/api/courses/${id}/notebooks/${doc}`, state),
  courses: () => req<Course[]>("GET", "/api/courses"),
  createCourse: (name: string, language: Lang, parent_id?: number) => req<Course>("POST", "/api/courses", { name, language, parent_id }),
  patchCourse: (id: number, patch: Partial<Course>) => req<Course>("PATCH", `/api/courses/${id}`, patch),
  deleteCourse: (id: number) => req<{ deleted: number }>("DELETE", `/api/courses/${id}`),
  zipUrl: (ids: number[], kinds: string[]) => `/api/downloads.zip?ids=${ids.join(",")}&kinds=${kinds.join(",")}`,
  materialsFolders: () => req<string[]>("GET", "/api/materials-folders"),
  courseMaterials: (courseId: number) => req<CourseMaterials>("GET", `/api/courses/${courseId}/materials`),
  orderMaterials: (courseId: number, names: string[]) =>
    req<{ names: string[] }>("PUT", `/api/courses/${courseId}/materials/order`, { names }),
  orderDecks: (id: number, names: string[]) =>
    req<{ names: string[] }>("PUT", `/api/sessions/${id}/deck/order`, { names }),
  uploadMaterial: (courseId: number, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    return req<{ material: Material; job: Job | null }>("POST", `/api/courses/${courseId}/materials`, fd);
  },
  deleteMaterial: (courseId: number, name: string) =>
    req<{ deleted: string }>("DELETE", `/api/courses/${courseId}/materials/${encodeURIComponent(name)}`),
  materialGlossary: (courseId: number, name: string) =>
    req<Job>("POST", `/api/courses/${courseId}/materials/${encodeURIComponent(name)}/glossary`),
  uploadSyllabus: (id: number, file: File) => {
    const form = new FormData();
    form.append("file", file);
    return req<{ name: string; size: number }>("POST", `/api/courses/${id}/syllabus`, form);
  },
  generateSyllabusGlossary: (id: number) => req<Job>("POST", `/api/courses/${id}/syllabus/glossary`),
  deleteSyllabus: (id: number) => req<{ deleted: boolean }>("DELETE", `/api/courses/${id}/syllabus`),
  generateGlossary: (courseId: number, description: string) =>
    req<Job>("POST", `/api/courses/${courseId}/glossary`, { description }),

  courseRecordings: (id?: number) => req<SessionSummary[]>("GET",
    `/api/sessions?include_materials=true${id ? `&course_id=${id}` : ""}`),
  sessions: (courseId?: number) => req<SessionSummary[]>("GET", `/api/sessions${courseId ? `?course_id=${courseId}` : ""}`),
  createSession: (b: { course_id: number; date: string; language: Lang; source: Source }) =>
    req<SessionSummary>("POST", "/api/sessions", b),
  session: (id: number) => req<SessionDetail>("GET", `/api/sessions/${id}`),
  stop: (id: number) => req<SessionSummary>("POST", `/api/sessions/${id}/stop`),
  bookmark: (id: number, at_ms: number, note = "") => req<Bookmark>("POST", `/api/sessions/${id}/bookmarks`, { at_ms, note }),
  uploadDeck: (id: number, file: File, prefix?: string) => {
    const fd = new FormData();
    fd.append("file", file);
    if (prefix !== undefined) fd.append("prefix", prefix);
    return req<SessionSummary>("POST", `/api/sessions/${id}/deck`, fd);
  },
  queueDeck: (id: number, file: File) => {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("activate", "false");
    return req<{ saved_deck: string }>("POST", `/api/sessions/${id}/deck`, fd);
  },
  switchDeck: (id: number, name: string) => req<SessionSummary>("POST", `/api/sessions/${id}/deck/switch`, { name }),
  linkDeck: (id: number, name: string, source_course_id?: number) =>
    req<SessionSummary>("POST", `/api/sessions/${id}/deck/link`, { name, source_course_id }),
  setDeckPrefix: (id: number, prefix: string) => req<SessionSummary>("PATCH", `/api/sessions/${id}/deck`, { prefix }),
  deckUrl: (id: number, deck: string) => `/api/sessions/${id}/deck?f=${encodeURIComponent(deck)}`,

  elaborate: (id: number) => req<Job>("POST", `/api/sessions/${id}/elaborate`),
  deleteOriginal: (id: number) => req<SessionSummary | { removed: true }>("POST", `/api/sessions/${id}/delete-original`),
  downloadUrl: (id: number, kind: "original" | AiKind) => `/api/sessions/${id}/download/${kind}`,
  translateSegment: (segId: number) => req<Segment>("POST", `/api/segments/${segId}/translate`),
  hideSegment: (segId: number, hidden: boolean) => req<Segment>("PATCH", `/api/segments/${segId}`, { hidden }),
  templates: () => req<Record<AiKind, string>>("GET", "/api/templates"),
  job: (id: string) => req<Job>("GET", `/api/jobs/${id}`),

  features: () => req<{ claude_available: boolean; description_glossary_available: boolean }>("GET", "/api/features"),
  settings: () => req<Settings>("GET", "/api/settings"),
  saveSettings: (patch: Partial<Settings> & { anthropic_key?: string }) => req<Settings>("PUT", "/api/settings", patch),
};

export function wsUrl(path: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${path}`;
}

export function fmtTime(ms: number): string {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${String(m).padStart(2, "0")}:${ss}`;
}

export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
