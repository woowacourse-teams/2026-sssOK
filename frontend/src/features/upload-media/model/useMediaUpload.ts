import type { UploadProgressSnapshot } from "./uploadProgress";
import { useEffect, useRef, useState } from "react";

import { getAnalyticsRoom, track } from "@/shared/lib";

import type { RejectedFile } from "../api/types";
import type { UploadProgressState } from "./uploadProgress";
import {
  snapshotOf,
  startUploadProgress,
  withProgress,
  withTargets,
  withUploaded,
} from "./uploadProgress";
import { formatOf, trackUpload, trackUploadError, trackUploadInterrupted } from "./trackUpload";
import type { PendingMedia, UploadResult } from "./types";
import {
  addUnfinishedRegistered,
  beginUnfinishedUpload,
  endUnfinishedUpload,
  getUnfinishedUploadOf,
  markUnfinishedFilesSaved,
  markUnfinishedReported,
  setUnfinishedTotal,
  touchUnfinishedUpload,
} from "./unfinishedUpload";
import {
  clearUnfinishedFiles,
  createUploadFileId,
  removeUnfinishedFiles,
  saveUnfinishedFiles,
} from "./unfinishedFiles";
import { uploadFiles } from "./uploadFiles";

export interface UseMediaUploadOptions {
  roomId: number;
  token: string;
  /** 지금 열어둔 폴더. 없으면 루트로 올라간다. */
  folderIds?: number[];
  /** 발급이 거절한 파일. 업로드가 끝나기 전에 먼저 온다. */
  onRejected?: (rejected: RejectedFile[]) => void;
  /** PUT 성공 후 목록 미리보기가 준비됐을 때. */
  onPreviewReady?: (media: PendingMedia) => void;
  /**
   * 미리보기를 띄웠지만 등록되지 못한 미디어. 판이 끝날 때 한 번 부른다 (#946).
   *
   * 남겨 두면 갤러리에 없는 사진이 내 화면에만 보이고, 재시도가 새 mediaId 로 다시 올리면서
   * 같은 사진이 두 장씩 보인다. 밀려난 판도 부른다 — 남은 미리보기는 어느 판이든 틀린 화면이다.
   */
  onPreviewDiscarded?: (mediaIds: number[]) => void;
  /**
   * 등록까지 끝났을 때. 갤러리 갱신과 실패 모달(#74)이 여기서 갈린다.
   *
   * 취소했거나 새 판이 시작된 뒤에 끝난 판도 **알린다** — 그때까지 올라간 파일은 그대로
   * 등록돼 갤러리에 남기 때문이다 (#73). 다만 그런 판은 `superseded` 가 참이고,
   * **화면 상태를 건드리면 안 된다.** 지금 떠 있는 실패 모달을 지운 판이 그것이다.
   */
  onSettled?: (result: UploadResult, context: { superseded: boolean }) => void;
  /** 방·권한 문제라 배치 전체가 못 올라간 경우 (403·410 등). */
  onError?: (error: unknown) => void;
}

export interface StartUploadOptions {
  /**
   * 기기에 맡겨 둔 원본을 이어 올릴 때, `files` 와 같은 순서의 보관 키 (#947).
   * 이미 맡겨 둔 것이라 다시 저장하지 않고, 등록되는 대로 그 키를 지운다.
   */
  storedIds?: string[];
}

/**
 * 업로드 한 판을 굴리면서 진행 바가 볼 상태를 들고 있는다.
 *
 * `progress` 가 `null` 이면 업로드 중이 아니다 — 바를 띄울지 말지가 이 한 값으로 정해진다.
 */
export const useMediaUpload = ({
  roomId,
  token,
  folderIds,
  onRejected,
  onPreviewReady,
  onPreviewDiscarded,
  onSettled,
  onError,
}: UseMediaUploadOptions): {
  progress: UploadProgressSnapshot | null;
  start: (files: File[], options?: StartUploadOptions) => Promise<void>;
  cancel: () => void;
} => {
  const [progress, setProgress] = useState<UploadProgressState | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /**
   * 지금 화면이 따라가는 실행. 취소하거나 새로 시작하면 번호가 바뀐다.
   * 번호가 어긋난 실행의 콜백은 화면을 건드리지 못한다 — 취소한 판이 뒤늦게
   * 진행률을 흘려서 사라진 바를 되살리는 걸 막는다.
   */
  const runIdRef = useRef(0);
  /**
   * 화면을 벗어났는지. 사용자가 누른 취소와 갈라야 한다 — 취소는 스스로 그만둔 것이라 다시
   * 올리라고 권할 이유가 없지만, 벗어나서 끊긴 판은 갤러리에 돌아왔을 때 알려야 한다 (#947).
   */
  const leftRef = useRef(false);
  /** 지금 화면이 따라가는 판의 기록 키. 취소하면 그 자리에서 기록을 지운다. */
  const runKeyRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      leftRef.current = true;
      runIdRef.current += 1;
      abortRef.current?.abort();
    },
    [],
  );

  const start = async (files: File[], options: StartUploadOptions = {}): Promise<void> => {
    // 이미 한 판이 돌고 있다. 두 판을 겹치면 진행 바가 어느 쪽을 세는지 알 수 없다.
    if (files.length === 0 || abortRef.current !== null) {
      return;
    }

    const controller = new AbortController();

    abortRef.current = controller;
    runIdRef.current += 1;

    const runId = runIdRef.current;
    const isCurrent = (): boolean => runIdRef.current === runId;
    const update = (next: (state: UploadProgressState) => UploadProgressState): void =>
      setProgress((current) => (current === null || !isCurrent() ? current : next(current)));

    // 발급 왕복을 기다리지 않고 먼저 띄운다. 장수와 바이트는 잠정값이다.
    setProgress(startUploadProgress(files));

    let result: UploadResult | null = null;
    /** 이 판에서 화면에 띄운 미리보기. 판 전체가 무너지면 이것을 모두 거둔다. */
    const previewedIds: number[] = [];
    const startedAt = performance.now();
    // 끝나기 전에 갤러리를 떠나도 이 판이 어느 방 것인지 남도록 시작할 때 잡아 둔다
    const analyticsRoom = getAnalyticsRoom();

    const { storedIds } = options;
    const resumed = storedIds !== undefined && storedIds.length === files.length;

    track(
      "Photo Upload Started",
      {
        photo_count: files.length,
        total_bytes: files.reduce((sum, file) => sum + file.size, 0),
        ...(resumed ? { resumed: true } : {}),
      },
      analyticsRoom,
    );

    /*
     * 끝내지 못하면 남을 기록 (#947). 탭을 닫으면 아래 어떤 코드도 더 돌지 않으므로, 끝났다고
     * 지우기 전까지는 "못 끝낸 판" 으로 남는다. 다음에 갤러리에 오면 이것으로 다시 올리기를 권한다.
     */
    const runKey = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    runKeyRef.current = runKey;
    beginUnfinishedUpload(roomId, {
      runKey,
      total: files.length,
      startedAt: Date.now(),
      room: analyticsRoom,
      filesSaved: resumed,
    });

    /*
     * 원본을 기기에 맡긴다. 돌아왔을 때 사진을 다시 고르지 않고 이어 올리려는 것이다.
     * 업로드는 이것을 기다리지 않는다 — 수백 MB 를 쓰는 동안 첫 사진이 출발하지 못하면 안 된다.
     * 이어 올리는 판은 이미 맡겨 둔 것을 그대로 쓴다.
     */
    const ids = resumed ? storedIds : files.map(() => createUploadFileId());
    const idOf = new Map(files.map((file, index) => [file, ids[index]]));
    const idsOf = (some: File[]): string[] =>
      some.flatMap((file) => {
        const id = idOf.get(file);
        return id === undefined ? [] : [id];
      });
    if (!resumed) {
      void saveUnfinishedFiles(
        roomId,
        files.map((file, index) => ({ id: ids[index], file })),
      ).then((saved) => {
        if (saved) markUnfinishedFilesSaved(roomId, runKey);
      });
    }
    /** 이 판의 기록이 지워졌으면 맡긴 원본도 지운다. 다른 판의 것은 건드리지 않는다. */
    const finish = (keep: Parameters<typeof endUnfinishedUpload>[2]): void => {
      if (endUnfinishedUpload(roomId, runKey, keep)) void clearUnfinishedFiles(roomId);
    };

    /*
     * 페이지가 닫히는 순간 그때까지의 결말을 남긴다. 판이 끝나야 남기는 이벤트는 탭을 닫으면
     * 영영 나가지 않는다. 앱 안에서 갤러리를 떠난 뒤에도 판은 뒤에서 마저 돌므로 갤러리가
     * 아니라 판에 묶는다.
     */
    let reportedOnHide = false;
    const reportOnHide = (): void => {
      touchUnfinishedUpload(roomId, runKey);
      const entry = getUnfinishedUploadOf(roomId, runKey);
      if (entry === null || entry.reported) return;
      if (trackUploadInterrupted(entry, "page_left")) {
        reportedOnHide = true;
        markUnfinishedReported(roomId, runKey);
      }
    };
    window.addEventListener("pagehide", reportOnHide);

    try {
      result = await uploadFiles({
        roomId,
        files,
        token,
        folderIds,
        signal: controller.signal,
        onRejected,
        onStarted: (targets) => {
          setUnfinishedTotal(roomId, runKey, targets.length);
          // 발급이 거절한 원본은 이어 올려도 또 거절된다. 맡긴 것에서 뺀다.
          const issued = new Set(targets.map(({ file }) => file));
          void removeUnfinishedFiles(roomId, idsOf(files.filter((file) => !issued.has(file))));
          update((state) => withTargets(state, targets));
        },
        onBatchRegistered: (registered) => {
          addUnfinishedRegistered(
            roomId,
            runKey,
            registered.map((file) => formatOf(file.name, file.type)),
          );
          void removeUnfinishedFiles(roomId, idsOf(registered));
        },
        onProgress: (one) => update((state) => withProgress(state, one)),
        onUploaded: (one) => update((state) => withUploaded(state, one)),
        onPreviewReady: (media) => {
          if (!isCurrent()) return;
          previewedIds.push(media.mediaId);
          onPreviewReady?.(media);
        },
      });
    } catch (error) {
      // 등록이 한 번도 통하지 않았거나 방·권한이 막혔다. 띄운 미리보기는 거둔다 — 이미 등록된
      // 것이 섞여 있어도 서버 목록에 썸네일과 함께 다시 나타난다.
      if (previewedIds.length > 0) onPreviewDiscarded?.(previewedIds);
      if (!reportedOnHide) trackUploadError(files.length, analyticsRoom);
      // 화면에 남아 있으면 오류 안내가 이 판을 설명한다. 떠났다면 돌아왔을 때 알린다.
      finish(leftRef.current ? { reported: true } : null);
      if (isCurrent()) {
        onError?.(error);
      }
    } finally {
      window.removeEventListener("pagehide", reportOnHide);
      if (isCurrent()) {
        abortRef.current = null;
        setProgress(null);
      }
    }

    /*
     * 취소한 판이라도 알린다. 취소 전에 올라간 파일은 그대로 등록돼 갤러리에 남는다 (#73).
     * 다만 이 판이 이미 밀려났다면 부르는 쪽이 화면을 건드리지 않도록 알려준다.
     *
     * **try 밖이다.** 안에 두면 이 콜백이 던진 것까지 `onError` 가 받아, 멀쩡히 다 올라간
     * 판이 업로드 실패로 둔갑한다 — 갤러리 갱신이나 실패 모달 쪽 사고를 업로드 탓으로
     * 돌리는 셈이다.
     */
    if (result !== null) {
      // 실패분 중 미리보기를 띄운 것은 PUT 은 끝났지만 등록되지 못한 사진이다.
      const discarded = result.failed
        .map(({ mediaId }) => mediaId)
        .filter((mediaId) => previewedIds.includes(mediaId));
      if (discarded.length > 0) onPreviewDiscarded?.(discarded);
      if (!reportedOnHide) trackUpload(result, performance.now() - startedAt, analyticsRoom);

      /*
       * 화면에 남아 끝까지 본 판, 그리고 사용자가 스스로 취소한 판은 기록을 지운다 — 앞은 실패
       * 모달이, 뒤는 사용자 자신이 결말을 안다. 화면을 벗어나 끊긴 판만 남긴다 (#947).
       */
      const registeredCount = result.registered.length + result.alreadyRegistered;
      finish(
        leftRef.current
          ? {
              total: registeredCount + result.failed.length,
              registered: registeredCount,
              reported: true,
            }
          : null,
      );
      onSettled?.(result, { superseded: !isCurrent() });
    }
  };

  /**
   * 진행 중인 PUT 을 끊고 바를 곧바로 치운다.
   *
   * 완료 등록은 뒤에서 계속 나간다 — 중단은 "아직 안 올린 것을 그만두는" 것이지
   * "올린 것을 무르는" 게 아니다 (#73 완료 조건). 그 왕복을 기다리느라 바를 남겨두면
   * 사용자는 취소가 안 먹은 걸로 본다.
   */
  const cancel = (): void => {
    // 스스로 그만둔 판이다. 등록이 끝나기 전에 화면을 벗어나더라도 다시 올리라고 권하지 않는다.
    if (runKeyRef.current !== null) {
      if (endUnfinishedUpload(roomId, runKeyRef.current, null)) void clearUnfinishedFiles(roomId);
      runKeyRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    runIdRef.current += 1;
    setProgress(null);
  };

  return { progress: progress === null ? null : snapshotOf(progress), start, cancel };
};
