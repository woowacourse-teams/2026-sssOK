import { useSyncExternalStore } from "react";

const subscribe = (onChange: () => void): (() => void) => {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);

  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
};

const getSnapshot = (): boolean => navigator.onLine;

/**
 * 브라우저가 온라인이라고 보는지. `online`·`offline` 이벤트를 따라 바뀐다.
 *
 * `false` 는 확실히 끊긴 것이지만, `true` 라고 실제로 통한다는 보장은 없다(약한 와이파이·로밍).
 * 그래서 "끊겼어요" 를 알리는 데만 쓴다. 지금은 업로드 진행 바 하나만 쓰므로 슬라이스 안에 둔다.
 */
export const useOnlineStatus = (): boolean => useSyncExternalStore(subscribe, getSnapshot);
