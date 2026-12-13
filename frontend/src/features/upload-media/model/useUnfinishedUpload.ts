import { useEffect, useMemo, useSyncExternalStore } from "react";

import { trackUploadInterrupted } from "./trackUpload";
import {
  clearUnfinishedUpload,
  markUnfinishedReported,
  readUnfinishedUpload,
  subscribeUnfinishedUpload,
  type UnfinishedUpload,
} from "./unfinishedUpload";

/**
 * 이 방에 끝내지 못한 업로드가 남아 있는지 (#947).
 *
 * 결말을 아직 못 남긴 판이면 여기서 한 번 남긴다. 탭을 닫는 순간에도 이벤트를 못 보낸 판
 * (앱이 꺼졌거나, 백그라운드에서 정리됐거나) 은 이렇게라도 기록해야 시작만 있고 끝이 없는
 * 판이 생기지 않는다.
 */
export const useUnfinishedUpload = (
  roomId: number,
): { unfinished: UnfinishedUpload | null; dismiss: () => void } => {
  // 기록은 매번 새로 읽어 새 객체가 된다. 비교할 수 있게 문자열로 받는다.
  const raw = useSyncExternalStore(subscribeUnfinishedUpload, () =>
    JSON.stringify(readUnfinishedUpload(roomId)),
  );
  const unfinished = useMemo(() => JSON.parse(raw) as UnfinishedUpload | null, [raw]);

  useEffect(() => {
    if (unfinished === null || unfinished.reported) return;
    if (trackUploadInterrupted(unfinished, "found_later")) {
      markUnfinishedReported(roomId, unfinished.runKey);
    }
  }, [roomId, unfinished]);

  return { unfinished, dismiss: () => clearUnfinishedUpload(roomId) };
};
