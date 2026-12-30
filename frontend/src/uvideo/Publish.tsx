import { useEffect, useRef, useState } from "react";
import { useFileDrop } from "../fileDrop";
import "./publish.css";

export const home="/family/uvideo";
export type Kind="long"|"short";
export const labels={long:"롱폼",short:"숏폼"};
export async function request<T>(account:string,path:string,init:RequestInit={}):Promise<T>{
  const res=await fetch("/api/uvideo"+path,{...init,headers:{...init.headers,"x-classrecording-account":account}});
  if(res.status===401){location.replace("/");throw Error("다시 로그인하세요.");}
  const data=await res.json().catch(()=>null);
  if(!res.ok) throw Error(typeof data?.detail==="string"?data.detail:"요청을 완료하지 못했습니다. 입력과 파일 용량을 확인하세요.");
  return data;
}

type Props={
  account:string; username:string; initial:Kind; title?:string;
  render?:(signal:AbortSignal,update:(text:string)=>void)=>Promise<Blob>;
  suggest?:(signal:AbortSignal)=>Promise<{title:string;description:string}>;
  close:()=>void; done:(id:string)=>void;
};
export function Publish(props:Props){
  const dialog=useRef<HTMLDialogElement>(null);
  const controller=useRef<AbortController|null>(null);
  const [kind,select]=useState(props.initial),[title,setTitle]=useState(props.title??"");
  const [file,pick]=useState<File>(),[description,describe]=useState("");
  const fileInput=useRef<HTMLInputElement>(null);
  function choose(f:File|undefined){
    pick(f);
    if(f&&!title) setTitle(f.name.replace(/\.[^.]+$/,"").slice(0,100));
  }
  const drop=useFileDrop((files,skipped)=>{
    if(!files.length){warn(skipped?"MP4 또는 WebM 동영상만 올릴 수 있습니다.":"");return;}
    // Put the dropped file into the input too, so the form's "required" check passes.
    const box=new DataTransfer();box.items.add(files[0]);
    if(fileInput.current) fileInput.current.files=box.files;
    warn(files.length>1?"동영상은 한 번에 하나만 올립니다. 첫 번째 파일을 골랐습니다.":"");
    choose(files[0]);
  },"video/mp4,video/webm,.mp4,.webm");
  const [busy,work]=useState(""),[error,warn]=useState("");
  useEffect(()=>{
    const el=dialog.current!;
    el.showModal();
    return ()=>{el.close();controller.current?.abort();};
  },[]);
  async function submit(){
    if(controller.current||!title.trim())return;
    const task=new AbortController();
    controller.current=task;
    warn("");work("영상 준비 중…");
    try{
      const blob=props.render?await props.render(task.signal,work):file;
      task.signal.throwIfAborted();
      if(!blob||blob.size>500*1024**2)throw Error("500MB 이하 영상을 선택하세요.");
      const data=new FormData();
      data.append("title",title.trim());data.append("description",description);
      data.append("kind",kind);data.append("file",blob,file?.name??"studio.webm");
      work("게시 중…");
      const result=await request<{id:string}>(props.account,"",{method:"POST",body:data,signal:task.signal});
      props.done(result.id);
    }catch(e){if(!task.signal.aborted)warn(e instanceof Error?e.message:"업로드 실패");}
    finally{controller.current=null;work("");}
  }
  return <dialog className="uv-publish" ref={dialog} aria-label="UVideo 업로드" onCancel={e=>{e.preventDefault();if(!busy)props.close();}}>
    <form onSubmit={e=>{e.preventDefault();void submit();}}>
      <h2>UVideo에 올리기</h2>
      <p>@{props.username} 계정으로 게시합니다. 로그인한 회원 모두가 볼 수 있습니다.</p>
      <fieldset disabled={!!busy}>
        <div>{(["long","short"] as const).map(k=><button type="button" key={k} aria-pressed={kind===k} onClick={()=>select(k)}>{labels[k]}</button>)}</div>
        {!props.render&&<label className={"uv-drop"+(drop.over?" over":"")} {...drop.props}>동영상 · MP4, WebM · 최대 500MB
          <input ref={fileInput} type="file" required accept="video/mp4,video/webm" onChange={e=>choose(e.target.files?.[0])}/>
          <small>{drop.over?"여기에 놓으세요":file?`선택됨: ${file.name}`:"또는 동영상 파일을 여기로 끌어다 놓기"}</small></label>}
        <label>제목<input required maxLength={100} value={title} onChange={e=>setTitle(e.target.value)}/></label>
        <label>설명<textarea rows={4} maxLength={2000} value={description} onChange={e=>describe(e.target.value)}/></label>
        {props.suggest&&<button type="button" onClick={async()=>{
          const task=new AbortController();controller.current=task;warn("");work("AI가 제목과 설명을 쓰는 중…");
          try{const r=await props.suggest!(task.signal);setTitle(r.title.slice(0,100));describe(r.description.slice(0,2000));}
          catch(e){if(!task.signal.aborted)warn(e instanceof Error?e.message:"AI 요청 실패");}
          finally{controller.current=null;work("");}
        }}>✨ AI로 제목·설명 쓰기</button>}
      </fieldset>
      {error&&<p role="alert">{error}</p>}
      <footer><button type="button" disabled={busy==="게시 중…"} onClick={()=>busy?controller.current?.abort():props.close()}>취소</button>
        <button disabled={!!busy||!title.trim()} type="submit">{busy||labels[kind]+" 게시"}</button></footer>
    </form>
  </dialog>;
}
