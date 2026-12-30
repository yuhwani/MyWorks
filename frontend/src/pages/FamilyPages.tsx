import { Link } from "react-router-dom";
import { api } from "../api/client";
import { Icon, type IconName } from "../components/Icon";
import { announcementsPath, recordingHome } from "../routes";
import { useLoad } from "../hooks";
import { useFamilyUpdate } from "../familyWindows";
import { announcementMeta, NoticePin } from "./CommunicationsPages";
import { CalendarPage } from "./CalendarPage";

export function FamilyHomePage() {
  const { data: announcements, error, reload } = useLoad(api.announcements, []);
  useFamilyUpdate(reload);

  return (
    <section className="page family-home">
      <h1>가족 홈</h1>
      <section className="card family-notice-preview" aria-labelledby="recent-notices">
        <div className="field-row">
          <h2 id="recent-notices">최근 공지</h2>
          <Link to={announcementsPath}>전체 보기</Link>
        </div>
        {error ? <p role="alert">{error}</p> : !announcements ? <p role="status">공지를 불러오는 중…</p>
          : !announcements.length ? <p className="muted">등록된 공지가 없습니다.</p> : (
          <ul className="family-notices">
            {announcements.slice(0, 3).map(item => (
              <li key={item.id}>
                <Link to={`${announcementsPath}/${item.id}`}>{!!item.pinned && <NoticePin />}{item.title}</Link>
                <small className="muted">{announcementMeta(item)}</small>
                <p>{item.body}</p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <CalendarPage embedded />
    </section>
  );
}

const programs: { name: string; path: string; description: string; icon: IconName }[] = [
  { name: "ClassRecording", path: recordingHome, description: "실시간 녹음, 받아쓰기, 수업 기록", icon: "mic" },
  { name: "EditingRoom", path: "/studio", description: "영상편집실 · 직접 편집과 AI 자동 편집, 자막, 음악, 내보내기", icon: "film" },
];

export function ProgramsPage() {
  return (
    <section className="page narrow">
      <h1>프로그램</h1>
      <ul className="programs-list">
        {programs.map(program => (
          <li key={program.path}>
            <Link to={program.path} target={program.path === "/studio" ? "_blank" : undefined} rel="noopener" className="card program-link">
              <span className="program-icon"><Icon name={program.icon} size={22} /></span>
              <span className="program-copy"><strong>{program.name}</strong><small>{program.description}</small></span>
              <Icon name="chevronRight" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
