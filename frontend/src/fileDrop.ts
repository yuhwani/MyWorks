import { useRef, useState, type DragEvent } from "react";

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes("Files");

/** Checks a file against an <input accept> list such as "video/*,image/*,.srt". */
export function accepts(accept: string, f: File) {
  const name = f.name.toLowerCase(), type = f.type.toLowerCase();
  return accept.split(",").map(s => s.trim().toLowerCase()).filter(Boolean).some(a =>
    a.startsWith(".") ? name.endsWith(a) : a.endsWith("/*") ? type.startsWith(a.slice(0, -1)) : type === a);
}

/**
 * Makes an element accept dropped files. Enter/leave are counted so moving over child elements
 * doesn't make the highlight flicker; the drop stops here, so an outer drop area doesn't take it too.
 * onFiles gets the files that match `accept` (an <input accept> list or a test) and how many were left out.
 */
export function useFileDrop(onFiles: (files: File[], skipped: number) => void, accept: string | ((f: File) => boolean) = "") {
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  const props = {
    onDragEnter(e: DragEvent) { if (!hasFiles(e)) return; e.preventDefault(); depth.current++; setOver(true); },
    onDragOver(e: DragEvent) { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = "copy"; },
    onDragLeave(e: DragEvent) { if (!hasFiles(e)) return; depth.current = Math.max(0, depth.current - 1); if (!depth.current) setOver(false); },
    onDrop(e: DragEvent) {
      if (!hasFiles(e)) return;
      e.preventDefault(); e.stopPropagation();
      depth.current = 0; setOver(false);
      const all = [...e.dataTransfer.files], ok = typeof accept === "function" ? all.filter(accept) : accept ? all.filter(f => accepts(accept, f)) : all;
      onFiles(ok, all.length - ok.length);
    },
  };
  /** Clears the highlight when an inner drop area took the files (its drop never reaches here). */
  const reset = () => { depth.current = 0; setOver(false); };
  return { over, props, reset };
}
