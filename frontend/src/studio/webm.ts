// Minimal Matroska/WebM writer: one VP8/VP9 video track, optional Opus audio, clusters at every
// video keyframe and Cues before the clusters so players can seek straight away.
export interface Chunk { track: 1 | 2; time: number; key: boolean; data: Uint8Array }   // time in ms

function uint(n: number, len: number) {
  const b = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) { b[i] = n % 256; n = Math.floor(n / 256); }
  return b;
}
const bytesFor = (n: number) => { let len = 1; while (n >= 256 ** len) len++; return len; };
const idBytes = (id: number) => uint(id, bytesFor(id));
function size(n: number) {          // 8-byte EBML size: marker 0x01 + 7 bytes
  const b = uint(n, 8); b[0] = 0x01; return b;
}
type Part = Blob | Uint8Array | string;
function el(id: number, ...parts: Part[]) {
  const data = new Blob(parts as BlobPart[]);
  return new Blob([idBytes(id), size(data.size), data]);
}
const num = (id: number, n: number, len = bytesFor(n)) => el(id, uint(n, len));
function float(id: number, v: number) {
  const d = new DataView(new ArrayBuffer(8)); d.setFloat64(0, v); return el(id, new Uint8Array(d.buffer));
}
function int16(v: number) { const d = new DataView(new ArrayBuffer(2)); d.setInt16(0, v); return new Uint8Array(d.buffer); }

export function opusHead(channels: number, sampleRate: number, preSkip = 312) {
  const d = new DataView(new ArrayBuffer(19));
  [..."OpusHead"].forEach((c, i) => d.setUint8(i, c.charCodeAt(0)));
  d.setUint8(8, 1); d.setUint8(9, channels); d.setUint16(10, preSkip, true);
  d.setUint32(12, sampleRate, true); d.setInt16(16, 0, true); d.setUint8(18, 0);
  return new Uint8Array(d.buffer);
}

export interface MuxInput {
  width: number; height: number; fps: number; codec: "V_VP8" | "V_VP9"; seconds: number;
  audio?: { channels: number; sampleRate: number; head: Uint8Array };
  chunks: Chunk[];
}

export function mux({ width, height, fps, codec, seconds, audio, chunks }: MuxInput) {
  const header = el(0x1a45dfa3, num(0x4286, 1), num(0x42f7, 1), num(0x42f2, 4), num(0x42f3, 8),
    el(0x4282, "webm"), num(0x4287, 4), num(0x4285, 2));
  const info = el(0x1549a966, num(0x2ad7b1, 1000000), float(0x4489, seconds * 1000),
    el(0x4d80, "MyWorks EditingRoom"), el(0x5741, "MyWorks EditingRoom"));
  const entries = [el(0xae, num(0xd7, 1), num(0x73c5, 1), num(0x83, 1), el(0x86, codec),
    num(0x23e383, Math.round(1e9 / fps)), el(0xe0, num(0xb0, width), num(0xba, height)))];
  if (audio) entries.push(el(0xae, num(0xd7, 2), num(0x73c5, 2), num(0x83, 2), el(0x86, "A_OPUS"),
    el(0x63a2, audio.head), num(0x56aa, 6500000), num(0x56bb, 80000000),
    el(0xe1, float(0xb5, audio.sampleRate), num(0x9f, audio.channels))));
  const tracks = el(0x1654ae6b, ...entries);

  // Video and audio interleaved by time; a new cluster starts at every video keyframe.
  const sorted = [...chunks].sort((a, b) => a.time - b.time || a.track - b.track);
  const clusters: { time: number; blobs: Blob[] }[] = [];
  for (const c of sorted) {
    let cur = clusters.at(-1);
    if (!cur || (c.track === 1 && c.key) || c.time - cur.time > 30000) clusters.push(cur = { time: c.time, blobs: [] });
    cur.blobs.push(el(0xa3, new Uint8Array([0x80 | c.track]), int16(c.time - cur.time), new Uint8Array([c.key ? 0x80 : 0]), c.data));
  }
  const clusterBlobs = clusters.map(c => el(0x1f43b675, num(0xe7, c.time, 4), ...c.blobs));
  // Cue positions are fixed-width, so the Cues size is known before the offsets are.
  const cues = (offsets: number[]) => el(0x1c53bb6b, ...clusters.map((c, i) =>
    el(0xbb, num(0xb3, c.time, 4), el(0xb7, num(0xf7, 1), num(0xf1, offsets[i], 8)))));
  const head = info.size + tracks.size + cues(clusters.map(() => 0)).size;
  let pos = head;
  const offsets = clusterBlobs.map(b => { const o = pos; pos += b.size; return o; });
  return new Blob([header, el(0x18538067, info, tracks, cues(offsets), ...clusterBlobs)], { type: "video/webm" });
}
