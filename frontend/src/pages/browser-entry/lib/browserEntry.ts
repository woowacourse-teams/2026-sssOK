import { ROUTES } from "@/shared/config";

export const isMobileBrowser = (userAgent: string, touchPoints: number): boolean =>
  /Android|iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && touchPoints > 1);

export const isRoomCode = (code: string): boolean =>
  /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/.test(code);

/** 앱은 아직 `/join/{code}` 만 받으므로, `/rooms/...` 로 들어와도 같은 방의 초대 주소로 앱을 연다. */
export const inviteUrlOf = (code: string, search = "", hash = ""): URL =>
  new URL(ROUTES.roomInvite(encodeURIComponent(code)) + search + hash, window.location.origin);

/**
 * 앱에는 `invite` 를 넘기고, Android 에서 앱이 없을 때는 `fallback` 웹 주소로 돌아온다.
 * `/rooms/...` 로 들어왔다면 `fallback` 에 원래 주소를 줘야 사진 상세 같은 화면을 잃지 않는다.
 */
export function buildInviteAppUrl(invite: URL, userAgent: string, fallback: URL = invite): string {
  if (/Android/i.test(userAgent)) {
    // HTTPS App Link를 처리하는 버전만 실행하고, 미설치 시 fallback 웹 주소로 돌아온다.
    return `intent://${invite.host}${invite.pathname}${invite.search}#Intent;scheme=https;package=com.ssssok.app;S.browser_fallback_url=${encodeURIComponent(fallback.href)};end`;
  }
  return `sssok://${invite.host}${invite.pathname}${invite.search}${invite.hash}`;
}

export const openInviteApp = (url: string): void => window.location.assign(url);

const webChoiceKey = (code: string): string => `sssok:browser-entry-web:${code}`;

/** 웹으로 보겠다고 고른 방은 다시 안내하지 않는다. */
export const rememberWebChoice = (code: string): void => {
  try {
    localStorage.setItem(webChoiceKey(code), "1");
  } catch {
    // 저장하지 못하면 다음에 이 방 링크로 들어올 때 한 번 더 안내할 뿐이다.
  }
};

export const hasChosenWeb = (code: string): boolean => {
  try {
    return localStorage.getItem(webChoiceKey(code)) === "1";
  } catch {
    return false;
  }
};
