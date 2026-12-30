import { useState, type FormEvent } from "react";
import { api, type Account } from "../api/client";
import { passwordHint, passwordPattern } from "../passwordPolicy";

export function AuthPage({ onLogin, registering, setRegistering }: {
  onLogin: (account: Account) => void;
  registering: boolean;
  setRegistering: (registering: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const username = String(data.get("username"));
    const password = String(data.get("password"));
    const birthday = ["birth-year", "birth-month", "birth-day"].map(name => String(data.get(name) ?? ""));
    setError("");
    setMessage("");
    if (registering && password !== data.get("confirm-password")) {
      setError("비밀번호 확인이 일치하지 않습니다.");
      return;
    }
    setBusy(true);
    try {
      if (registering) {
        const gender = data.get("gender");
        if (!birthday.every(Boolean) || (gender !== "male" && gender !== "female")) {
          setError("생년월일과 성별을 선택하세요.");
          return;
        }
        await api.register({
          username, password,
          full_name: String(data.get("full-name")).trim(),
          birth_date: birthday.map(part => part.padStart(2, "0")).join("-"),
          gender,
          admin_message: String(data.get("admin-message")).trim() || null,
        });
        form.reset();
        setRegistering(false);
        setMessage("가입을 신청했습니다. 관리자 승인 후 로그인할 수 있습니다.");
      } else {
        onLogin(await api.login(username, password));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "요청을 처리하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
      <section className={`card auth-card${registering ? " registration-card" : ""}`}>
        <header className="auth-heading">
          <h2>{registering ? "회원가입" : "로그인"}</h2>
          {registering && <p>가입 신청을 보내면 관리자 승인 후 로그인할 수 있습니다.</p>}
        </header>
        <form key={String(registering)} className="stack" onSubmit={submit}>
          <fieldset className="auth-section stack-sm" disabled={busy}>
            {registering && <legend>로그인 정보</legend>}
            <label className="field">
              <span>아이디</span>
              <input name="username" autoComplete="username" autoCapitalize="none" required maxLength={32}
                pattern={registering ? "[A-Za-z0-9][A-Za-z0-9_.\\-]{2,31}" : undefined}
                title={registering ? "영문 또는 숫자로 시작하는 3~32자" : undefined} />
              {registering && <small>영문 또는 숫자로 시작하는 3~32자. 점, 밑줄, 하이픈을 사용할 수 있습니다.</small>}
            </label>
            <label className="field">
              <span>비밀번호</span>
              <input name="password" type="password" autoComplete={registering ? "new-password" : "current-password"}
                required pattern={registering ? passwordPattern : undefined} maxLength={128}
                title={registering ? passwordHint : undefined} />
              {registering && <small>{passwordHint}</small>}
            </label>
            {registering && (
              <label className="field">
                <span>비밀번호 확인</span>
                <input name="confirm-password" type="password" autoComplete="new-password" required maxLength={128} />
              </label>
            )}
          </fieldset>
          {registering && (
            <fieldset className="auth-section stack-sm" disabled={busy}>
              <legend>가입 정보</legend>
              <label className="field">
                <span>이름</span>
                <input name="full-name" autoComplete="name" required maxLength={80} />
              </label>
              <BirthDateFields />
              <fieldset className="signup-selection">
                <legend>성별</legend>
                <div className="signup-options">
                  <label><input type="radio" name="gender" value="male" required /> 남</label>
                  <label><input type="radio" name="gender" value="female" required /> 여</label>
                </div>
              </fieldset>
              <label className="field">
                <span>관리자에게 한마디 <small>선택</small></span>
                <textarea name="admin-message" rows={3} maxLength={500}
                  placeholder="가입 신청을 확인할 때 참고할 내용을 남겨 주세요." />
                <small>최대 500자. 가입 정보는 관리자만 확인할 수 있습니다.</small>
              </label>
            </fieldset>
          )}
          {error && <div className="auth-feedback error" role="alert">{error}</div>}
          {message && <div className="auth-feedback" role="status">{message}</div>}
          <div className="auth-actions">
            <button className="btn primary big" disabled={busy}>{registering ? "가입 신청" : "로그인"}</button>
            <button type="button" className="btn auth-switch" disabled={busy} onClick={() => {
              setRegistering(!registering);
              setError("");
              setMessage("");
            }}>{registering ? "로그인으로 돌아가기" : "회원가입"}</button>
          </div>
        </form>
      </section>
  );
}

function BirthDateFields() {
  const [year, setYear] = useState("");
  const [month, setMonth] = useState("");
  const [day, setDay] = useState("");
  const today = new Date();
  const currentYear = today.getFullYear();
  const monthCount = Number(year) === currentYear ? today.getMonth() + 1 : 12;
  const dayCount = year && month
    ? (Number(year) === currentYear && Number(month) === today.getMonth() + 1
      ? today.getDate() : new Date(Number(year), Number(month), 0).getDate())
    : 0;

  return (
    <fieldset className="signup-selection">
      <legend>생년월일</legend>
      <div className="birth-date-fields">
        <select name="birth-year" aria-label="출생 연도" autoComplete="bday-year" value={year} required
          onChange={event => { setYear(event.target.value); setMonth(""); setDay(""); }}>
          <option value="">연도</option>
          {Array.from({ length: currentYear - 1899 }, (_, index) => currentYear - index)
            .map(value => <option key={value} value={value}>{value}년</option>)}
        </select>
        <select name="birth-month" aria-label="출생 월" autoComplete="bday-month" value={month} disabled={!year} required
          onChange={event => { setMonth(event.target.value); setDay(""); }}>
          <option value="">월</option>
          {Array.from({ length: monthCount }, (_, index) => index + 1)
            .map(value => <option key={value} value={value}>{value}월</option>)}
        </select>
        <select name="birth-day" aria-label="출생 일" autoComplete="bday-day" value={day} disabled={!month} required
          onChange={event => setDay(event.target.value)}>
          <option value="">일</option>
          {Array.from({ length: dayCount }, (_, index) => index + 1)
            .map(value => <option key={value} value={value}>{value}일</option>)}
        </select>
      </div>
    </fieldset>
  );
}
