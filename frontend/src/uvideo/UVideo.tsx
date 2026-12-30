import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { Account } from "../api/client";
import { home, labels, Publish, request, type Kind } from "./Publish";
import "./uvideo.css";

type Post={username:string;created:string;mine:number};
type Video=Post & {id:string;kind:Kind;title:string;description:string;views:number;likes:number;liked:number;comments:number;previous?:string;next?:string};
type Reply=Post & {id:number;body:string};
type Page<T>={items:T[];more:boolean};
const date=(value:string)=>new Date(value).toLocaleDateString("ko-KR");
const channel=(name:string)=>home+"?channel="+encodeURIComponent(name);
const media=(v:Video)=>"/api/uvideo/"+v.id+"/media";
const message=(e:unknown)=>e instanceof Error?e.message:"다시 시도하세요.";

function Author({name}:{name:string}){
  return <Link className="uv-author" to={channel(name)}><b>{name[0].toUpperCase()}</b>@{name}</Link>;
}
function Card({v}:{v:Video}){
  return <article>
    <Link to={home+"/"+v.id}>
      <div className="uv-cover"><img loading="lazy" alt="" src={media(v)+"?poster=true"}/><span>{labels[v.kind]}</span></div>
      <strong>{v.title}</strong>
    </Link>
    <Author name={v.username}/>
    <small>조회 {v.views}회 · 좋아요 {v.likes} · 댓글 {v.comments} · {date(v.created)}</small>
  </article>;
}
function Feed({account}:{account:Account}){
  const [params,setParams]=useSearchParams();
  const [page,setPage]=useState<Page<Video>>(),[error,warn]=useState("");
  const query=params.toString(), kind=params.get("kind"), owner=params.get("channel");
  const offset=Number(params.get("offset")||0);
  useEffect(()=>{
    const controller=new AbortController();
    setPage(undefined);warn("");
    request<Page<Video>>(account.id,"?"+query,{signal:controller.signal})
      .then(data=>{if(!controller.signal.aborted)setPage(data);})
      .catch(e=>{if(!controller.signal.aborted)warn(message(e));});
    return ()=>controller.abort();
  },[account.id,query]);
  function filter(key:string,value:string){
    const next=new URLSearchParams(params);
    next.delete("offset");
    if(value)next.set(key,value);else next.delete(key);
    setParams(next);
  }
  return <>
    <form className="uv-tools" onSubmit={e=>{e.preventDefault();filter("q",String(new FormData(e.currentTarget).get("q")).trim());}}>
      <input key={params.get("q")} name="q" type="search" aria-label="영상 검색" placeholder="영상 제목, 설명 또는 계정 검색" maxLength={100} defaultValue={params.get("q")??""}/>
      <button>검색</button>
    </form>
    <div className="uv-tools">
      {(["","long","short"] as const).map(k=><button key={k} aria-pressed={(kind||"")===k} onClick={()=>filter("kind",k)}>{k?labels[k]:"전체"}</button>)}
      <select aria-label="목록 정렬" value={params.get("sort")||"latest"} onChange={e=>filter("sort",e.target.value)}>
        <option value="latest">최신순</option><option value="popular">인기순</option><option value="mine">내 영상</option><option value="liked">좋아요한 영상</option>
      </select>
      {owner&&<button onClick={()=>filter("channel","")}>@{owner} ×</button>}
    </div>
    {error?<p role="alert">{error}</p>:!page?<p>목록을 불러오는 중…</p>:!page.items.length?
      <div className="uv-empty"><h2>{query?"조건에 맞는 영상이 없습니다":"첫 영상을 올려 보세요"}</h2>
        {query?<Link to={home}>전체 영상 보기</Link>:<p>기기에서 업로드하거나 영상편집실에서 완성한 영상을 바로 게시할 수 있어요.</p>}</div>:
      <div className={"uv-grid "+(kind==="short"?"uv-vertical":"")}>{page.items.map(v=><Card key={v.id} v={v}/>)}</div>}
    <div className="uv-tools">
      {offset>0&&<button onClick={()=>filter("offset",String(Math.max(0,offset-24)))}>← 이전</button>}
      {page?.more&&<button onClick={()=>filter("offset",String(offset+24))}>다음 →</button>}
    </div>
  </>;
}

function Watch({account,id}:{account:Account;id:string}){
  const nav=useNavigate();
  const [v,set]=useState<Video>(),[other,related]=useState<Video[]>([]);
  const [thread,replies]=useState<Page<Reply>>({items:[],more:false});
  const [text,write]=useState(""),[error,warn]=useState(""),[busy,lock]=useState(false);
  const counted=useRef(false);
  const touch=useRef<{x:number;y:number}|null>(null);
  const path="/"+id;
  const update=(patch:Partial<Video>)=>set(old=>old?{...old,...patch}:old);
  async function loadComments(before?:number){
    const list=await request<Page<Reply>>(account.id,path+"/comments"+(before?"?before="+before:""));
    replies(old=>before?{...list,items:[...old.items,...list.items]}:list);
  }
  useEffect(()=>{
    let active=true;
    async function open(){
      const video=await request<Video>(account.id,path);
      if(!active)return;
      set(video);
      await Promise.all([loadComments(),request<Page<Video>>(account.id,"?kind="+video.kind).then(data=>{
        if(active)related(data.items.filter(item=>item.id!==id).slice(0,6));
      })]);
    }
    open().catch(e=>{if(active)warn(message(e));});
    return ()=>{active=false;};
  },[account.id,id]);
  async function action(task:()=>Promise<void>){
    lock(true);warn("");
    try{await task();}catch(e){warn(message(e));}finally{lock(false);}
  }
  if(!v)return <p>{error||"영상 불러오는 중…"}</p>;
  return <>
    <Link to={home}>← 전체 영상</Link>
    <div className="uv-watch">
      <div>
        <video controls playsInline preload="metadata" poster={media(v)+"?poster=true"} src={media(v)}
          onTouchStart={e=>{
            const t=e.touches[0];
            touch.current=v.kind==="short"&&e.touches.length===1&&t.clientY<e.currentTarget.getBoundingClientRect().bottom-60
              ?{x:t.clientX,y:t.clientY}:null;
          }}
          onTouchEnd={e=>{
            const start=touch.current;touch.current=null;
            if(!start||e.touches.length||busy||text)return;
            const t=e.changedTouches[0],dy=t.clientY-start.y;
            const target=dy<0?v.next:v.previous;
            if(target&&Math.abs(dy)>85&&Math.abs(t.clientX-start.x)<Math.abs(dy)/2)nav(home+"/"+target);
          }}
          className={v.kind==="short"?"uv-short":""}
          style={{touchAction:v.next&&v.previous&&!text?"pan-x pinch-zoom":"auto"}}
          onError={()=>warn("이 브라우저에서 영상을 재생할 수 없습니다.")}
          onPlaying={()=>{
            if(counted.current)return;
            counted.current=true;
            request<{views:number}>(account.id,path+"/view",{method:"POST"}).then(update).catch(()=>{counted.current=false;});
          }}/>
        {v.kind==="short"&&<div className="uv-tools uv-skip">
          <button disabled={!v.previous||busy} onClick={()=>nav(home+"/"+v.previous)}>↑ 이전 숏폼</button>
          <Link to={home+"?kind=short"}>숏폼 목록</Link>
          <button disabled={!v.next||busy} onClick={()=>nav(home+"/"+v.next)}>다음 숏폼 ↓</button>
        </div>}
        <h2>{v.title}</h2>
        <div className="uv-tools"><Author name={v.username}/>
          <button aria-pressed={!!v.liked} disabled={busy} onClick={()=>action(async()=>{
            update(await request<Pick<Video,"liked"|"likes">>(account.id,path+"/like?active="+!v.liked,{method:"PUT"}));
          })}>{v.liked?"♥":"♡"} 좋아요 {v.likes}</button>
          <button onClick={()=>action(async()=>{await navigator.clipboard.writeText(location.href);warn("회원용 링크를 복사했습니다.");})}>링크 복사</button>
          {(account.admin||!!v.mine)&&<button disabled={busy} onClick={()=>{if(confirm("이 영상과 댓글을 모두 삭제할까요?"))void action(async()=>{
            await request(account.id,path,{method:"DELETE"});nav(home,{replace:true});
          });}}>영상 삭제</button>}
        </div>
        <div className="uv-meta"><small>{labels[v.kind]} · 조회 {v.views}회 · {date(v.created)}</small>{v.description&&<p>{v.description}</p>}</div>
        {error&&<p role="status">{error}</p>}
        <h3>댓글 {v.comments}개</h3>
        <form className="uv-tools" onSubmit={e=>{e.preventDefault();void action(async()=>{
          await request(account.id,path+"/comments",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({body:text})});
          write("");update({comments:v.comments+1});await loadComments();
        });}}>
          <textarea disabled={busy} aria-label="댓글" placeholder="댓글 추가…" maxLength={1000} value={text} onChange={e=>write(e.target.value)}/>
          <button disabled={busy||!text.trim()}>등록</button>
        </form>
        {thread.items.map(c=><div className="uv-comment" key={c.id}>
          <div className="uv-tools"><Author name={c.username}/><small>{date(c.created)}</small>
            {(!!c.mine||account.admin)&&<button disabled={busy} onClick={()=>{if(confirm("댓글을 삭제할까요?"))void action(async()=>{
              await request(account.id,path+"/comments/"+c.id,{method:"DELETE"});
              replies(old=>({...old,items:old.items.filter(item=>item.id!==c.id)}));update({comments:v.comments-1});
            });}}>삭제</button>}</div><p>{c.body}</p>
        </div>)}
        {thread.more&&<button disabled={busy} onClick={()=>action(()=>loadComments(thread.items.at(-1)?.id))}>댓글 더 보기</button>}
      </div>
      {!!other.length&&<aside><h3>다른 {labels[v.kind]} 영상</h3>{other.map(item=><Card key={item.id} v={item}/>)}</aside>}
    </div>
  </>;
}

/** UVideo's mark: a laughing child's face. */
export function KidMark({ size = 34 }: { size?: number }) {
  return <svg className="uv-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
    <circle cx="16" cy="17.5" r="12.5" fill="#ffcf5c" />
    <path d="M14.6 5.4c-2.4-2.2.6-4.9 3.2-3.1" fill="none" stroke="#9a5b24" strokeWidth="1.8" strokeLinecap="round" />
    <path d="M9.6 15.6q1.7-2 3.4 0M19 15.6q1.7-2 3.4 0" fill="none" stroke="#3d2816" strokeWidth="1.8" strokeLinecap="round" />
    <circle cx="8.6" cy="20" r="2" fill="#ff8a7a" opacity=".75" /><circle cx="23.4" cy="20" r="2" fill="#ff8a7a" opacity=".75" />
    <path d="M11 19.6h10q-.4 6-5 6t-5-6z" fill="#b8323f" />
    <path d="M13.4 23.9q2.6-2 5.2 0q-1.1 1.7-2.6 1.7t-2.6-1.7z" fill="#ff8f9c" />
  </svg>;
}

export default function UVideo({account}:{account:Account}){
  const {id}=useParams(),nav=useNavigate();
  const [params]=useSearchParams(),[upload,show]=useState(false);
  return <section className="page uv">
    <div className="uv-head">
      <Link to={home}><h1><KidMark /> UVideo</h1></Link>
      <a href="/studio" target="_blank" rel="noopener">EditingRoom ↗</a>
      <button className="uv-add" onClick={()=>show(true)}>＋ 업로드</button>
    </div>
    {upload&&<Publish username={account.username} account={account.id} initial={params.get("kind")==="short"?"short":"long"}
      close={()=>show(false)} done={uid=>{show(false);nav(home+"/"+uid);}}/>}
    {id?<Watch key={id} account={account} id={id}/>:<Feed account={account}/>}
  </section>;
}
