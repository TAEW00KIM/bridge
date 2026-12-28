import type { Lang } from "../i18n";
import { tr } from "../i18n";

/** Why a file could not be shown or opened, by the reason of the app (electron/open-file.cjs) or the code of the server. */
export function fileProblem(reason: string | undefined, lang?: Lang): string | null {
  switch (reason) {
    case "missing":
      return tr("파일을 찾지 못했습니다.", "File not found.", lang);
    case "outside_home":
      return tr("홈 폴더 밖의 파일이라 열 수 없습니다.", "This file is outside the home folder, so it cannot be opened.", lang);
    case "not_allowed":
      return tr("등록된 프로젝트 폴더 밖의 파일이라 여기서 읽지 않습니다.", "This file is outside the registered project folders, so it is not read here.", lang);
    case "secret":
      return tr("비밀 정보가 든 파일이라 열지 않습니다.", "This file may hold secrets, so it is not opened.", lang);
    case "runs":
      return tr("열면 실행되는 파일이라 기본 앱으로 열지 않습니다. 에디터로 열거나 Finder에서 확인해 주세요.", "Opening this file would run it. Open it in an editor or look at it in Finder.", lang);
    case "no_app":
      return tr("이 파일을 열 앱이 없습니다. Finder에서 보기로 찾아 앱을 골라 주세요.", "No app can open this file. Reveal it in Finder and choose one.", lang);
    default:
      return null;
  }
}

export interface FoundFile {
  path: string;
  shown: string;
  size: number;
}

export interface FindResult {
  state: "found" | "several" | "none" | "secret";
  files: FoundFile[];
  searched: string[];
}

/** The folders that were looked in, as many as fit. */
export function searchedText(searched: string[], max: number, lang?: Lang): string {
  const more = searched.length - max;
  return [...searched.slice(0, max), ...(more > 0 ? [tr(`그 밖에 ${more}곳`, `and ${more} more`, lang)] : [])].join("\n");
}

const VIDEO_RE = /\.(mp4|m4v|mov|webm|mkv|avi|mpe?g|wmv|flv|3gp|ogv)$/i;
export const isVideoPath = (file: string) => VIDEO_RE.test(file);
