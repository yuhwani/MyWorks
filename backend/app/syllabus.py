"""Course syllabus import. Read only the document body, without unpacking files to disk."""
from io import BytesIO
from pathlib import Path
import re
from zipfile import BadZipFile, ZipFile
from xml.etree import ElementTree as ET

from fastapi import HTTPException

MAX_SIZE = 10 * 1024 * 1024


def read_text(name: str, data: bytes) -> str | None:
    ext = Path(name).suffix.lower()
    if not data or len(data) > MAX_SIZE:
        raise HTTPException(400, "비어 있지 않은 10MB 이하 파일을 선택하세요.")
    if ext == ".pdf":
        if b"%PDF-" not in data[:1024]:
            raise HTTPException(400, "PDF 파일을 확인하세요.")
        return None  # Claude also reads scanned PDF pages.
    if ext == ".txt":
        try:
            text = data.decode("utf-8-sig")
        except UnicodeDecodeError:
            try:
                text = data.decode("cp949")
            except UnicodeDecodeError:
                raise HTTPException(400, "UTF-8 또는 한글 TXT로 저장해 주세요.")
    elif ext in (".docx", ".hwpx"):
        parts = []
        try:
            with ZipFile(BytesIO(data)) as archive:
                paths = sorted(m for m in archive.namelist() if
                               (m == "word/document.xml" if ext == ".docx" else re.fullmatch(r"Contents/section[0-9]+\.xml", m)))
                if len(paths) > 100 or sum(archive.getinfo(m).file_size for m in paths) > MAX_SIZE:
                    raise HTTPException(413, "문서 본문이 너무 큽니다. PDF로 저장해 주세요.")
                for filename in paths:
                    content = archive.read(filename)
                    if b"<!DOCTYPE" in content.upper() or b"<!ENTITY" in content.upper():
                        raise ValueError("Unsupported XML")
                    for element in ET.fromstring(content).iter():
                        if element.tag.rsplit("}", 1)[-1] == "t" and element.text:
                            parts.append(element.text)
            text = " ".join(parts)
        except (BadZipFile, ET.ParseError, RuntimeError, ValueError, OSError):
            raise HTTPException(400, "문서를 읽을 수 없습니다. PDF로 저장해 주세요.")
    else:
        raise HTTPException(400, "PDF, DOCX, HWPX, TXT 형식으로 올려 주세요.")
    if not text.strip() or "\x00" in text:
        raise HTTPException(400, "강의계획서 본문을 찾을 수 없습니다. PDF로 올려 주세요.")
    if len(text) > 50000:
        raise HTTPException(413, "강의계획서 본문은 5만 자까지 가능합니다.")
    return text.strip()
