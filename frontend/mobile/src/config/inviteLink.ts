const ROOM_CODE = "[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}";
const JOIN_PATH = new RegExp(`^/join/(${ROOM_CODE})/?$`);
// 주소창에서 복사한 방 링크는 그 화면 그대로 연다.
// Android 는 `/rooms/` 아래를 모두 앱으로 넘기므로, 웹에 있는 방 화면은 빠짐없이 받아야 첫 화면으로 튕기지 않는다.
const ROOM_PATH = new RegExp(`^/rooms/${ROOM_CODE}(?:/gallery|/settings|/media/[1-9][0-9]*)?/?$`);

/**
 * 밖에서 들어온 링크를 웹뷰에서 열 주소로 바꾼다. 받지 않는 링크면 null.
 * - `/join/{code}` 는 외부 브라우저 안내를 거친다. 앱에서는 같은 방의 입장 화면을 바로 연다.
 * - `/rooms/{code}`, `/rooms/{code}/gallery`, `/rooms/{code}/media/{mediaId}`, `/rooms/{code}/settings` 는 같은 경로를 연다.
 */
export function getInviteEntryUrl(rawUrl: string, webOrigin: string): string | null {
  try {
    // iOS 초대 페이지가 호출한 앱 전용 주소도 같은 출처·경로 검사를 거친다.
    const url = new URL(rawUrl.replace(/^sssok:\/\//, "https://"));
    if (url.origin !== webOrigin || url.protocol !== "https:" || url.username || url.password) {
      return null;
    }
    const join = JOIN_PATH.exec(url.pathname);
    if (join) {
      url.pathname = `/rooms/${join[1]}`;
      return url.href;
    }
    return ROOM_PATH.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}
