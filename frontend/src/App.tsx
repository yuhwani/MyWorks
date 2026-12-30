import { lazy, Suspense, useEffect, useState } from "react";
import { matchPath, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { api, ApiError, fmtTime, setApiAccount, type Account } from "./api/client";
import { Popout } from "./components/Popout";
import { recorder } from "./audio/recorder";
import { useLoad, useRecorder } from "./hooks";
import { liveWindow, useLiveWindow } from "./liveWindow";
import { DownloadsPage } from "./pages/DownloadsPage";
import { LivePage, LiveScreen } from "./pages/LivePage";
import { SessionDetailPage } from "./pages/SessionDetailPage";
import { SessionsPage } from "./pages/SessionsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { StartPage } from "./pages/StartPage";
import { Icon } from "./components/Icon";

import { MembersPage } from "./pages/MembersPage";
import { AnnouncementComposePage, AnnouncementDetailPage, AnnouncementsPage, FeedbackManagementPage, FeedbackPage } from "./pages/CommunicationsPages";
import { FamilyHomePage, ProgramsPage } from "./pages/FamilyPages";
import { LandingPage } from "./pages/LandingPage";
import { CalendarDayPage, CalendarPage } from "./pages/CalendarPage";
import { AlbumPage, AlbumUploadPage } from "./pages/AlbumPage";
import { validDate } from "./familyDates";
import { albumPath, albumUploadPath, announcementComposePath, announcementsPath, calendarPath, familyHome, feedbackManagementPath, feedbackPath, membersPath, programsPath, recordingHome } from "./routes";

const UVideo = lazy(() => import("./uvideo/UVideo"));

export function App() {
  const [account, setAccount] = useState<Account | null | undefined>(undefined);
  const [error, setError] = useState("");
  const navigate = useNavigate();
  const { pathname } = useLocation();

  async function loadAccount() {
    setError("");
    try {
      const user = await api.me();
      setApiAccount(user);
      setAccount(user);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setAccount(null);
      else setError("로그인 상태를 확인하지 못했습니다.");
    }
  }

  useEffect(() => {
    void loadAccount();
    const expire = () => {
      setApiAccount(null);
      recorder.reset();
      liveWindow.close();
      setAccount(null);
    };
    const sync = (event: StorageEvent) => {
      if (event.key === "classrecording-account-event") {
        expire();
        window.location.reload();
      }
    };
    window.addEventListener("account-expired", expire);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("account-expired", expire);
      window.removeEventListener("storage", sync);
    };
  }, []);

  function changeAccount(next: Account | null) {
    recorder.reset();
    setApiAccount(next);
    liveWindow.close();
    navigate(next ? familyHome : "/", { replace: true });
    setAccount(next);
    localStorage.setItem("classrecording-account-event", crypto.randomUUID());
  }

  if (pathname === "/" || account === undefined) {
    return <LandingPage account={account} error={error} retry={() => void loadAccount()} onLogin={changeAccount} />;
  }
  if (!account) return <Navigate to="/" replace />;
  if (matchPath(announcementComposePath, pathname)) return <AnnouncementComposePage key={account.id} admin={account.admin} />;
  if (matchPath(albumUploadPath, pathname)) return <AlbumUploadPage key={account.id} />;
  const dayRoute = matchPath(`${calendarPath}/day/:day`, pathname);
  if (dayRoute) {
    const day = dayRoute.params.day ?? "";
    return validDate(day) ? <CalendarDayPage key={`${account.id}/${day}`} selected={day} /> : <Navigate to={calendarPath} replace />;
  }
  return <SignedInApp key={account.id} account={account} onAccountChange={setAccount} onLogout={() => changeAccount(null)} />;
}

function SignedInApp({ account, onLogout, onAccountChange }: {
  account: Account;
  onLogout: () => void;
  onAccountChange: (account: Account) => void;
}) {
  const rec = useRecorder();
  const liveWin = useLiveWindow();
  const recording = rec.active && !!rec.sessionId;
  const { pathname } = useLocation();
  const inRecording = pathname === recordingHome || pathname.startsWith(`${recordingHome}/`);
  const pending = useLoad(() => account.admin ? api.pendingCount() : Promise.resolve({ count: 0 }),
    [account.admin], () => account.admin, 15000);
  const pendingCount = pending.data?.count ?? 0;

  // the recording lives in this window: warn before closing or reloading it
  useEffect(() => {
    if (!recording) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [recording]);
  const [loggingOut, setLoggingOut] = useState(false);
  const [logoutError, setLogoutError] = useState("");
  async function logout() {
    setLoggingOut(true);
    setLogoutError("");
    try {
      await api.logout();
      onLogout();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) onLogout();
      else setLogoutError("로그아웃에 실패했습니다. 다시 시도하세요.");
    } finally {
      setLoggingOut(false);
    }
  }

  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("sidebar") === "closed");
  const toggle = () => {
    setCollapsed(!collapsed);
    localStorage.setItem("sidebar", collapsed ? "open" : "closed");
  };

  return (
    <div className={`app${inRecording ? "" : " family-app"}${collapsed ? " collapsed" : ""}`}>
      <nav className="sidebar">
        <div className="brand">
          <button className="side-toggle" onClick={toggle} title={collapsed ? "메뉴 열기" : "메뉴 닫기"}>
            {collapsed ? "»" : "«"}
          </button>
          <span className="label">{inRecording ? "ClassRecording" : "우리 가족"}</span>
          {inRecording && <NavLink className="brand-home" to={familyHome} title="가족 홈" aria-label="가족 홈">
            <Icon name="home" size={18} />
          </NavLink>}
        </div>
        {inRecording ? (
          <>
            <NavLink to={recordingHome} end title="수업 관리"><span className="ico"><Icon name="mic" size={18} /></span><span className="label">수업 관리</span></NavLink>
            <NavLink to={`${recordingHome}/sessions`} title="수업 목록"><span className="ico"><Icon name="library" size={18} /></span><span className="label">수업 목록</span></NavLink>
            <NavLink to={`${recordingHome}/downloads`} title="스크립트 다운로드"><span className="ico"><Icon name="download" size={18} /></span><span className="label">스크립트 다운로드</span></NavLink>
          </>
        ) : (
          <>
            <NavLink to={familyHome} end title="가족 홈"><span className="ico"><Icon name="home" size={18} /></span><span className="label">가족 홈</span></NavLink>
            <NavLink to={announcementsPath} title="공지사항"><span className="ico"><Icon name="bell" size={18} /></span><span className="label">공지사항</span></NavLink>
            <NavLink to={calendarPath} title="가족 달력"><span className="ico"><Icon name="calendar" size={18} /></span><span className="label">가족 달력</span></NavLink>
            <NavLink to={albumPath} title="사진첩"><span className="ico"><Icon name="photo" size={18} /></span><span className="label">사진첩</span></NavLink>
            {!account.admin && <NavLink to={feedbackPath} title="피드백 보내기">
              <span className="ico"><Icon name="message" size={18} /></span><span className="label">피드백 보내기</span>
            </NavLink>}
            <NavLink to="/family/uvideo" title="UVideo"><span className="ico"><Icon name="kid" size={18} /></span><span className="label">UVideo</span></NavLink>
            <NavLink to={programsPath} title="프로그램"><span className="ico"><Icon name="programs" size={18} /></span><span className="label">프로그램</span></NavLink>
          </>
        )}
        <div className="sidebar-bottom">
          {rec.active && rec.sessionId && (
          <NavLink to={`${recordingHome}/sessions/${rec.sessionId}`} className="now-recording" title="녹음 중 (원본 보기)">
            <span className={rec.paused ? "ico" : "rec-dot"}>{rec.paused ? <Icon name="pause" size={14} /> : null}</span>
            <span className="label">{rec.paused ? "일시정지" : "녹음 중"} {fmtTime(rec.elapsedMs)}</span>
          </NavLink>
          )}
          {account.admin && (
            <div className="sidebar-admin" role="group" aria-label="관리자 메뉴">
              <span className="sidebar-admin-heading label">관리자 메뉴</span>
              {inRecording ? (
                <NavLink to={`${recordingHome}/settings`} title="설정"><span className="ico"><Icon name="settings" size={18} /></span><span className="label">설정</span></NavLink>
              ) : (
                <>
                  <NavLink to={membersPath} title="회원 관리" className="member-management-link"
                    aria-label={pendingCount ? `회원 관리, 가입 승인 대기 ${pendingCount}건` : "회원 관리"}>
                    <span className="ico"><Icon name="check" size={18} /></span><span className="label">회원 관리</span>
                    {pendingCount > 0 && <span className="pending-member-count" aria-hidden="true">{pendingCount}</span>}
                  </NavLink>
                  <NavLink to={feedbackManagementPath} title="피드백 관리"><span className="ico"><Icon name="message" size={18} /></span><span className="label">피드백 관리</span></NavLink>
                </>
              )}
            </div>
          )}
        <div className="sidebar-account">
          <div className="label small muted" title={account.username}>{account.username}</div>
          <button className="btn" type="button" onClick={() => void logout()}
            disabled={rec.active || loggingOut} aria-label="로그아웃"
            title={rec.active ? "녹음을 마친 뒤 로그아웃할 수 있습니다" : "로그아웃"}>
            <Icon name="logout" size={18} /><span className="label">로그아웃</span>
          </button>
        </div>
        </div>
      </nav>
      <main>
        {logoutError && <p className="page" role="alert">{logoutError}</p>}
        <Routes>
          <Route path={familyHome} element={<FamilyHomePage />} />
          <Route path={announcementsPath} element={<AnnouncementsPage />} />
          <Route path={`${announcementsPath}/:id`} element={<AnnouncementDetailPage admin={account.admin} />} />
          <Route path={calendarPath} element={<CalendarPage />} />
          <Route path={albumPath} element={<AlbumPage />} />
          <Route path={programsPath} element={<ProgramsPage />} />
          <Route path="/family/uvideo/:id?" element={<Suspense fallback={<p>UVideo 로딩 중…</p>}><UVideo account={account} /></Suspense>} />
          <Route path={feedbackPath} element={account.admin ? <Navigate to={feedbackManagementPath} replace /> : <FeedbackPage />} />
          <Route path={feedbackManagementPath} element={account.admin ? <FeedbackManagementPage /> : <Navigate to={feedbackPath} replace />} />
          <Route path={membersPath} element={account.admin
            ? <MembersPage account={account} onAccountChange={onAccountChange} onPendingChange={pending.reload} />
            : <Navigate to={familyHome} replace />} />
          <Route path={recordingHome}>
            <Route index element={<StartPage />} />
            <Route path="live/:id" element={<LivePage />} />
            <Route path="sessions" element={<SessionsPage />} />
            <Route path="sessions/:id" element={<SessionDetailPage />} />
            <Route path="downloads" element={<DownloadsPage />} />
            <Route path="settings" element={account.admin ? <SettingsPage /> : <Navigate to={recordingHome} replace />} />
          </Route>
          <Route path="*" element={<LegacyRoute />} />
        </Routes>
      </main>
      {liveWin !== null && (
        <Popout key={liveWin} title="녹음 중 · ClassRecording" onClose={() => liveWindow.close()}
          onBlocked={() => liveWindow.close()}>
          <div className="live popout"><LiveScreen id={liveWin} inPopup /></div>
        </Popout>
      )}
    </div>
  );
}

function LegacyRoute() {
  const { pathname, search, hash } = useLocation();
  if (/^\/(sessions|downloads|live|settings)(\/|$)/.test(pathname)) {
    return <Navigate to={`${recordingHome}${pathname}${search}${hash}`} replace />;
  }
  if (pathname === "/approvals") return <Navigate to={membersPath} replace />;
  if (/^\/(announcements|feedback|members)(\/|$)/.test(pathname)) {
    return <Navigate to={`${familyHome}${pathname}${search}${hash}`} replace />;
  }
  return <Navigate to={familyHome} replace />;
}
