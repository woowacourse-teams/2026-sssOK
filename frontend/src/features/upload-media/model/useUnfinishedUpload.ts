import { useEffect, useMemo, useSyncExternalStore } from "react";

import { RESUME_WINDOW_MS } from "../config";
import { trackUploadInterrupted } from "./trackUpload";
import {
  clearUnfinishedFiles,
  loadUnfinishedFiles,
  purgeUnfinishedFiles,
  type StoredUploadFile,
} from "./unfinishedFiles";
import {
  clearUnfinishedUpload,
  isResumable,
  keepsUnfinishedFiles,
  markUnfinishedFilesLost,
  markUnfinishedReported,
  readUnfinishedUpload,
  refreshUnfinishedUpload,
  subscribeUnfinishedUpload,
  type UnfinishedUpload,
} from "./unfinishedUpload";

interface Snapshot {
  entry: UnfinishedUpload | null;
  resumable: boolean;
}

/**
 * 이 방에 끝내지 못한 업로드가 남아 있는지 (#947).
 *
 * 결말을 아직 못 남긴 판이면 여기서 한 번 남긴다. 탭을 닫는 순간에도 이벤트를 못 보낸 판
 * (앱이 꺼졌거나, 백그라운드에서 정리됐거나) 은 이렇게라도 기록해야 시작만 있고 끝이 없는
 * 판이 생기지 않는다.
 *
 * `resumable` 이 참이면 기기에 맡겨 둔 원본으로 사진을 다시 고르지 않고 이어 올릴 수 있다.
 * 이어 올리기 시간(`RESUME_WINDOW_MS`)이 지나면 거짓이 되고, 맡긴 원본은 지운다.
 */
export const useUnfinishedUpload = (
  roomId: number,
): {
  unfinished: UnfinishedUpload | null;
  resumable: boolean;
  dismiss: () => void;
  /** 이어 올릴 원본을 꺼낸다. 찾지 못하면 빈 배열이고, 그 뒤로는 사진을 다시 고르게 한다. */
  takeFiles: () => Promise<StoredUploadFile[]>;
} => {
  // 기록은 매번 새로 읽어 새 객체가 된다. 비교할 수 있게 문자열로 받는다.
  const raw = useSyncExternalStore(subscribeUnfinishedUpload, () => {
    const entry = readUnfinishedUpload(roomId);
    const snapshot: Snapshot = { entry, resumable: entry !== null && isResumable(entry) };
    return JSON.stringify(snapshot);
  });
  const { entry: unfinished, resumable } = useMemo(() => JSON.parse(raw) as Snapshot, [raw]);

  useEffect(() => {
    if (unfinished === null || unfinished.reported) return;
    if (trackUploadInterrupted(unfinished, "found_later")) {
      markUnfinishedReported(roomId, unfinished.runKey);
    }
  }, [roomId, unfinished]);

  /*
   * 더는 이어 올릴 수 없는 원본을 지운다. 이 방뿐 아니라 다녀간 모든 방이 대상이다 —
   * 돌아오지 않은 방의 사진 원본이 기기에 남아 있지 않게 한다.
   */
  useEffect(() => {
    void purgeUnfinishedFiles((id) => keepsUnfinishedFiles(id));
  }, [roomId, resumable]);

  // 이어 올리기 시간이 끝나는 순간 버튼을 "다시 올리기" 로 바꾼다.
  useEffect(() => {
    if (unfinished === null || !resumable) return;
    const left = unfinished.lastActiveAt + RESUME_WINDOW_MS - Date.now();
    const timer = window.setTimeout(refreshUnfinishedUpload, Math.max(0, left) + 50);
    return () => window.clearTimeout(timer);
  }, [unfinished, resumable]);

  return {
    unfinished,
    resumable,
    dismiss: () => {
      clearUnfinishedUpload(roomId);
      void clearUnfinishedFiles(roomId);
    },
    takeFiles: async () => {
      const stored = await loadUnfinishedFiles(roomId);
      if (stored.length === 0) markUnfinishedFilesLost(roomId);
      return stored;
    },
  };
};
