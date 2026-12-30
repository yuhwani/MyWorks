import { useState, type FormEvent, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { api, type AdminFeedback, type Announcement, type Message } from "../api/client";
import { Icon } from "../components/Icon";
import { notifyFamilyUpdate, openFamilyWindow, useCompleteFamilyWindow, useFamilyUpdate } from "../familyWindows";
import { useLoad } from "../hooks";
import { announcementComposePath, announcementsPath } from "../routes";

const dateTime = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "short" });

function MessageForm({ label, send, children, initial, cancel }: {
  label: string;
  send: (message: Message, data: FormData) => Promise<void>;
  children?: ReactNode;
  initial?: Message;
  cancel?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const title = String(data.get("title")).trim();
    const body = String(data.get("body")).trim();
    setSent(false);
    if (!title || !body) {
      setError("제목과 내용을 입력하세요.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await send({ title, body }, data);
      form.reset();
      setSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "메시지를 보내지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card stack-sm" onSubmit={submit}>
      <fieldset className="message-fields stack-sm" disabled={busy}>
        {children}
        <label className="field"><span>제목</span><input name="title" required maxLength={120} defaultValue={initial?.title} /></label>
        <label className="field"><span>내용</span><textarea name="body" required rows={5} maxLength={4000} defaultValue={initial?.body} /></label>
        <div className="row">
          <button className="btn primary" disabled={busy}>{label}</button>
          {cancel && <button type="button" className="btn" onClick={cancel}>취소</button>}
        </div>
      </fieldset>
      {error && <p className="message-feedback" role="alert">{error}</p>}
      {sent && <p className="message-feedback" role="status">메시지를 보냈습니다.</p>}
    </form>
  );
}

function MessageCard({ message, meta, pinned, children }: {
  message: Message & { created_at: string };
  meta: string;
  pinned?: boolean;
  children?: ReactNode;
}) {
  return (
    <article className="card stack-sm">
      <h3 className="message-content">{pinned && <NoticePin />}{message.title}</h3>
      <div className="row muted small">
        <span>{meta}</span>
        <time dateTime={message.created_at}>{dateTime.format(new Date(message.created_at))}</time>
      </div>
      <p className="message-content">{message.body}</p>
      {children}
    </article>
  );
}

function ListStatus({ error, count, empty }: { error: string | null; count?: number; empty: string }) {
  if (error) return <p role="alert">{error}</p>;
  if (count === undefined) return <p role="status">불러오는 중…</p>;
  if (count === 0) return <div className="card empty">{empty}</div>;
  return null;
}

export function FeedbackPage() {
  const list = useLoad(api.myFeedback, []);
  return (
    <section className="page narrow">
      <h1>피드백 작성</h1>
      <MessageForm label="피드백 보내기" send={async message => {
        await api.sendFeedback(message);
        list.reload();
      }} />
      <h2>내가 보낸 피드백</h2>
      <ListStatus error={list.error} count={list.data?.length} empty="보낸 피드백이 없습니다." />
      <div className="stack-sm">{list.data?.map(item => (
        <MessageCard key={item.id} message={item} meta={item.resolved ? "처리 완료" : "접수됨"} />
      ))}</div>
    </section>
  );
}

export function FeedbackManagementPage() {
  const list = useLoad(api.adminFeedback, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function update(item: AdminFeedback) {
    setBusy(true);
    setError("");
    try {
      await api.updateFeedback(item.id, !item.resolved);
      list.reload();
    } catch (err) {
      setError(err instanceof Error ? err.message : "피드백 상태를 바꾸지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page narrow">
      <div className="page-head">
        <h1>피드백 관리</h1>
        <button className="btn" onClick={list.reload}>새로고침</button>
      </div>
      {error && <p role="alert">{error}</p>}
      <ListStatus error={list.error} count={list.data?.length} empty="접수된 피드백이 없습니다." />
      <div className="stack-sm">{list.data?.map(item => (
        <MessageCard key={item.id} message={item}
          meta={`${item.full_name ? `${item.full_name} (@${item.username})` : item.username} · ${item.resolved ? "처리 완료" : "미처리"}`}>
          <div><button className="btn" disabled={busy} onClick={() => void update(item)}>
            {item.resolved ? "미처리로 돌리기" : "처리 완료"}
          </button></div>
        </MessageCard>
      ))}</div>
    </section>
  );
}

export function AnnouncementsPage() {
  const list = useLoad(api.announcements, []);
  useFamilyUpdate(list.reload);
  const [popupBlocked, setPopupBlocked] = useState(false);

  return (
    <section className="page narrow">
      <div className="page-head">
        <h1>공지사항</h1>
        <button className="btn primary" onClick={() => setPopupBlocked(!openFamilyWindow(announcementComposePath))}>공지 작성</button>
      </div>
      {popupBlocked && <p role="status">새 창이 차단되었습니다. <Link to={announcementComposePath}>공지 작성 화면 열기</Link></p>}
      <ListStatus error={list.error} count={list.data?.length} empty="공지사항이 없습니다." />
      {!!list.data?.length && <ul className="announcement-list">{list.data.map(item => (
        <li key={item.id}>
          <Link className="card announcement-list-link" to={`${announcementsPath}/${item.id}`}>
            <span className="stack-sm">
              <strong className="message-content">{!!item.pinned && <NoticePin />}{item.title}</strong>
              <span className="row muted small">
                <span>{announcementMeta(item)}</span>
                <time dateTime={item.created_at}>{dateTime.format(new Date(item.created_at))}</time>
              </span>
            </span>
            <Icon name="chevronRight" />
          </Link>
        </li>
      ))}</ul>}
    </section>
  );
}

export function AnnouncementDetailPage({ admin }: { admin: boolean }) {
  const { id } = useParams();
  const noticeId = Number(id);
  if (!id || !/^[1-9][0-9]*$/.test(id) || !Number.isSafeInteger(noticeId)) return <Navigate to={announcementsPath} replace />;
  return <AnnouncementDetail key={noticeId} id={noticeId} admin={admin} />;
}

function AnnouncementDetail({ id, admin }: { id: number; admin: boolean }) {
  const notice = useLoad(() => api.announcement(id), [id]);
  useFamilyUpdate(notice.reload);
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const item = notice.data;

  async function act(operation: () => Promise<unknown>, onSuccess = notice.reload) {
    setBusy(true);
    setError("");
    try {
      await operation();
      notifyFamilyUpdate();
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : "공지사항을 변경하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page narrow">
      <div className="page-head">
        <h1>공지사항</h1>
        <Link className="btn" to={announcementsPath}>공지 목록</Link>
      </div>
      {error && <p role="alert">{error}</p>}
      {notice.error ? <p role="alert">{notice.error}</p> : !item ? <p role="status">공지를 불러오는 중…</p> : (
        editing && item.can_edit ? (
          <MessageForm initial={item} label="수정 저장" cancel={() => setEditing(false)} send={async message => {
            await api.updateAnnouncement(item.id, message);
            notice.setData({ ...item, ...message });
            setEditing(false);
            notifyFamilyUpdate();
          }}><h3>공지 수정</h3></MessageForm>
        ) : (
          <MessageCard message={item} meta={announcementMeta(item)} pinned={!!item.pinned}>
            {!!item.can_edit && <div className="row">
              <button className="btn tiny" disabled={busy} onClick={() => { setError(""); setEditing(true); }}>수정</button>
              <button className="btn tiny danger-outline" disabled={busy} onClick={() => {
                if (window.confirm(`「${item.title}」 공지를 삭제할까요?`)) {
                  void act(() => api.deleteAnnouncement(item.id), () => navigate(announcementsPath, { replace: true }));
                }
              }}>삭제</button>
              {admin && <button className="btn tiny" disabled={busy}
                onClick={() => void act(() => api.pinAnnouncement(item.id, !item.pinned))}>
                {item.pinned ? "고정 해제" : "상단 고정"}
              </button>}
            </div>}
          </MessageCard>
        )
      )}
    </section>
  );
}

export function announcementMeta(item: Announcement): string {
  const audience = item.personal ? (item.recipient ? `@${item.recipient}에게 보냄` : "개별 메시지") : "전체 공지";
  return [item.pinned ? "고정" : "", audience, item.author].filter(Boolean).join(" · ");
}

export function NoticePin() {
  return <span className="notice-pin" title="고정 공지"><Icon name="pin" size={15} /></span>;
}

export function AnnouncementComposePage({ admin }: { admin: boolean }) {
  const complete = useCompleteFamilyWindow(announcementsPath);
  return (
    <main className="family-app family-popup">
      <section className="page narrow">
        <div className="page-head">
          <h1>공지 작성</h1>
          <Link className="btn" to={announcementsPath}>공지 목록</Link>
        </div>
        {admin ? <AnnouncementComposer onPublished={complete} /> : (
          <MessageForm label="공지 등록" send={async message => {
            await api.publishAnnouncement(message, null);
            complete();
          }} />
        )}
      </section>
    </main>
  );
}

function AnnouncementComposer({ onPublished }: { onPublished: () => void }) {
  const { data: members, error } = useLoad(api.members, []);
  return (
    <MessageForm label="공지 보내기" send={async (message, data) => {
      const recipient = String(data.get("recipient") ?? "");
      await api.publishAnnouncement(message, recipient === "all" ? null : recipient);
      onPublished();
    }}>
      <label className="field">
        <span>받는 사람</span>
        <select name="recipient" defaultValue="" required>
          <option value="" disabled>받는 사람 선택</option>
          <option value="all">전체 회원</option>
          {members?.filter(member => member.status === "active").map(member => (
            <option key={member.id} value={member.id}>
              {member.full_name ? `${member.full_name} (@${member.username})` : member.username}
            </option>
          ))}
        </select>
      </label>
      {error && <p role="alert">받는 사람 목록을 불러오지 못했습니다.</p>}
    </MessageForm>
  );
}
