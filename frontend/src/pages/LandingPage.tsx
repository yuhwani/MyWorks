import { useState } from "react";
import { Link } from "react-router-dom";
import type { Account } from "../api/client";
import { Icon } from "../components/Icon";
import { familyHome } from "../routes";
import { AuthPage } from "./AuthPage";

export function LandingPage({ account, error, retry, onLogin }: {
  account: Account | null | undefined;
  error: string;
  retry: () => void;
  onLogin: (account: Account) => void;
}) {
  const [registering, setRegistering] = useState(false);

  return (
    <main className="family-landing">
      <div className="landing-home">
        <header className="landing-welcome">
          <span className="landing-home-icon"><Icon name="home" size={23} /></span>
          <h1>우리 가족</h1>
        </header>
        <div className="landing-photos">
          <img className="landing-photo-picnic" src="/landing/family-picnic.webp" width={1672} height={941}
            alt="공원에서 함께 웃는 가족" fetchPriority="high" />
          <img className="landing-photo-album" src="/landing/family-album.webp" width={1200} height={800}
            alt="집에서 함께 사진첩을 보는 가족" />
        </div>
        <div className="landing-access" id="access">
          {account ? (
            <section className="card auth-card stack-sm">
              <p className="landing-account">{account.username}님, 반가워요.</p>
              <Link className="btn primary big" to={familyHome}>가족 홈으로 이동</Link>
            </section>
          ) : account === null ? (
            <AuthPage onLogin={onLogin} registering={registering} setRegistering={setRegistering} />
          ) : (
            <section className="card auth-card stack-sm">
              {error ? <>
                <span role="alert">{error}</span>
                <button className="btn" onClick={retry}>다시 시도</button>
              </> : <span role="status">로그인 상태를 확인하는 중…</span>}
            </section>
          )}
        </div>
      </div>
    </main>
  );
}
