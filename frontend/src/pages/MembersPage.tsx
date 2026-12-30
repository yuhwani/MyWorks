import { useEffect, useState, type FormEvent } from "react";
import { api, type Account, type Member } from "../api/client";
import { passwordHint, passwordPattern } from "../passwordPolicy";

const labels = { pending: "승인 대기", active: "이용 중", suspended: "이용 중지", rejected: "가입 거절" };

type Props = { account: Account; onAccountChange: (account: Account) => void };

export function MembersPage({ account, onAccountChange, onPendingChange }: Props & { onPendingChange: () => void }) {
  const [members, setMembers] = useState<Member[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [editingAdmin, setEditingAdmin] = useState(false);

  async function refresh() {
    setBusy(true);
    setError("");
    try {
      setMembers(await api.members());
    } catch (err) {
      setError(err instanceof Error ? err.message : "회원 목록을 불러오지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  async function changeStatus(member: Member, next: Exclude<Member["status"], "pending">) {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      if (next === "rejected") await api.rejectAccount(member.id);
      else if (member.status === "pending" || member.status === "rejected") await api.approveAccount(member.id);
      else await api.setMemberSuspended(member.id, next === "suspended");
      setMembers(previous => previous?.map(item => item.id === member.id ? { ...item, status: next } : item) ?? null);
      onPendingChange();
      setMessage(member.username + " 회원의 상태를 " + labels[next] + "(으)로 변경했습니다.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "회원 상태를 변경하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page narrow stack">
      <div>
        <div className="page-head">
          <h1>회원 관리</h1>
          <div className="row">
            <button className="btn" onClick={() => setEditingAdmin(open => !open)} aria-expanded={editingAdmin}
              aria-controls={editingAdmin ? "admin-credentials" : undefined}>
              {editingAdmin ? "관리자 정보 수정 닫기" : "관리자 정보 수정"}
            </button>
            <button className="btn" onClick={() => void refresh()} disabled={busy}>새로고침</button>
          </div>
        </div>
        {editingAdmin && <AdminCredentials account={account} onAccountChange={onAccountChange} />}
        {error && <p role="alert">{error}</p>}
        {message && <p role="status">{message}</p>}
        {!members && !error && <p role="status">회원 목록을 불러오는 중…</p>}
        {members?.length === 0 && <div className="card empty">가입 신청한 회원이 없습니다.</div>}
        <div className="stack-sm">
          {members?.map(member => {
            const action = {
              pending: "가입 승인", active: "이용 중지", suspended: "이용 재개", rejected: "다시 승인",
            }[member.status];
            return (
              <div className="card stack-sm" key={member.id}>
                <div className="field-row">
                  <div className="stack-sm">
                    <strong>{member.full_name ?? member.username}</strong>
                    <span className="muted small">
                      {member.full_name && `@${member.username} · `}{labels[member.status]}
                    </span>
                  </div>
                  <div className="row">
                    <button className={member.status === "pending" ? "btn primary" : "btn"} disabled={busy}
                      aria-label={member.username + " " + action}
                      onClick={() => void changeStatus(member, member.status === "active" ? "suspended" : "active")}>{action}</button>
                    {member.status === "pending" && <button className="btn danger-outline" disabled={busy}
                      aria-label={member.username + " 가입 거절"} onClick={() => void changeStatus(member, "rejected")}>가입 거절</button>}
                  </div>
                </div>
                {(member.birth_date || member.gender || member.admin_message) && (
                  <details className="member-profile">
                    <summary>가입 정보</summary>
                    <dl>
                      {member.birth_date && <><dt>생년월일</dt><dd>{member.birth_date}</dd></>}
                      {member.gender && <><dt>성별</dt><dd>{member.gender === "male" ? "남" : "여"}</dd></>}
                      {member.admin_message && <><dt>관리자에게 한마디</dt><dd>{member.admin_message}</dd></>}
                    </dl>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function AdminCredentials({ account, onAccountChange }: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const username = String(data.get("username"));
    const currentPassword = String(data.get("currentPassword"));
    const password = String(data.get("password"));
    if (password !== String(data.get("confirmPassword"))) {
      setMessage("");
      setError("새 비밀번호가 일치하지 않습니다.");
      return;
    }
    setBusy(true);
    setError("");
    setMessage("");
    try {
      const updated = await api.changeAdminCredentials(username, currentPassword, password || undefined);
      onAccountChange(updated);
      form.reset();
      setMessage("관리자 로그인 정보를 변경했습니다. 다른 기기에서는 다시 로그인해야 합니다.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "로그인 정보를 변경하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form id="admin-credentials" className="card stack-sm admin-credentials" onSubmit={submit}>
      <h3>관리자 로그인 정보</h3>
      <label className="field">
        <span>관리자 아이디</span>
        <input key={account.username} name="username" defaultValue={account.username} autoComplete="username"
          required maxLength={32} pattern={"[A-Za-z0-9][A-Za-z0-9_.\\-]{2,31}"} />
      </label>
      <label className="field">
        <span>현재 비밀번호</span>
        <input name="currentPassword" type="password" autoComplete="current-password" required maxLength={128} />
      </label>
      <label className="field">
        <span>새 비밀번호</span>
        <input name="password" type="password" autoComplete="new-password" pattern={passwordPattern}
          maxLength={128} title={passwordHint} />
        <small>{passwordHint}. 아이디만 바꾸려면 비워 두세요.</small>
      </label>
      <label className="field">
        <span>새 비밀번호 확인</span>
        <input name="confirmPassword" type="password" autoComplete="new-password" maxLength={128} />
      </label>
      {error && <div role="alert">{error}</div>}
      {message && <div role="status">{message}</div>}
      <div><button className="btn primary" disabled={busy}>로그인 정보 저장</button></div>
    </form>
  );
}
