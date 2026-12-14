import { createUploadPreviews } from "./createUploadPreviews";
import { issueUploadUrls } from "../api/issueUploadUrls";
import { registerMedia } from "../api/registerMedia";
import type { Media } from "@/entities/media";
import { REGISTER_BATCH_INTERVAL_MS, REGISTER_BATCH_SIZE, UPLOAD_CONCURRENCY } from "../config";
import { isApiError } from "@/shared/api";
import { runWithLimit } from "@/shared/lib";
import { createRegisterBatcher } from "./createRegisterBatcher";
import { pairWithFiles } from "./pairWithFiles";
import type { FailedUpload, UploadFilesOptions, UploadResult } from "./types";
import { uploadOne } from "./uploadOne";

/**
 * 다시 보내도 같은 답이 올 등록 오류. 방이 사라졌거나(410·404) 권한이 바뀌었거나(403)
 * 인증이 끝난(401) 경우다. 끊김(0)·시간 초과(408)·한도(429)·서버 오류(5xx)는 다시 보낼 만하다.
 */
const isFatalRegisterError = (error: unknown): boolean =>
  isApiError(error) &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 408 &&
  error.status !== 429;

/**
 * PUT 은 끝났는데 등록 응답을 끝내 받지 못한 파일. 재시도가 같은 `File` 을 다시 넘기면
 * 새로 올리기 전에 이 mediaId 로 먼저 등록해 본다.
 *
 * 응답만 끊기고 서버에는 등록된 경우, 새 mediaId 로 다시 올리면 방에 같은 사진이 두 장 남는다.
 * 서버는 이미 등록된 것을 다시 받으면 `registered` 로 돌려주므로 먼저 물어보면 겹치지 않는다.
 * 정말 등록되지 않았던 것도 저장소에 객체가 남아 있으면 그대로 등록돼, 다시 올릴 필요가 없다.
 */
const unregisteredUploads = new WeakMap<File, { roomId: number; mediaId: number }>();

/** 재시도로 돌아온 파일 중 올려 둔 mediaId 가 있는 것은 등록부터 해 본다. 등록된 것은 빼고 돌려준다. */
const registerLeftovers = async (
  roomId: number,
  files: File[],
  token: string,
): Promise<{ files: File[]; registered: Media[] }> => {
  const fileByMediaId = new Map<number, File>();

  for (const file of files) {
    const left = unregisteredUploads.get(file);
    unregisteredUploads.delete(file);
    if (left?.roomId === roomId) fileByMediaId.set(left.mediaId, file);
  }

  if (fileByMediaId.size === 0) return { files, registered: [] };

  try {
    const { registered } = await registerMedia(
      roomId,
      { mediaIds: [...fileByMediaId.keys()] },
      token,
    );
    const done = new Set(registered.map(({ mediaId }) => fileByMediaId.get(mediaId)));
    // 등록되지 않은 것(저장소 객체가 정리됐거나)은 새로 올린다.
    return { files: files.filter((file) => !done.has(file)), registered };
  } catch (error) {
    // 방·권한 문제면 새로 발급받아도 같은 답이다. 끊김이면 새로 올리는 쪽으로 넘어간다.
    if (isFatalRegisterError(error)) throw error;
    return { files, registered: [] };
  }
};

export const uploadFiles = async ({
  roomId,
  files: allFiles,
  token,
  folderIds,
  onRejected,
  onProgress,
  onStarted,
  onUploaded,
  onPreviewReady,
  onBatchRegistered,
  signal,
}: UploadFilesOptions): Promise<UploadResult> => {
  const recovered = await registerLeftovers(roomId, allFiles, token);
  const files = recovered.files;

  if (files.length === 0) {
    return { registered: recovered.registered, failed: [], rejected: [], alreadyRegistered: 0 };
  }

  const { issued, rejected } = await issueUploadUrls(
    roomId,
    {
      files: files.map((file) => ({
        fileName: file.name,
        // 서버는 확장자로 타입을 정한다. 아이폰이 빈 문자열을 주더라도 그대로 보낸다.
        mimeType: file.type,
        size: file.size,
      })),
      ...(folderIds === undefined ? {} : { folderIds }),
    },
    token,
  );

  // 올릴 수 없다는 건 발급 시점에 이미 확정이다. 업로드가 끝날 때까지 숨길 이유가 없다.
  if (rejected.length > 0) {
    onRejected?.(rejected);
  }

  const targets = pairWithFiles(files, issued, rejected);

  // 거절분이 빠진 뒤라야 "몇 장 중 몇 장" 의 분모가 맞는다. 첫 PUT 보다 먼저 알린다 (#73).
  onStarted?.(
    targets.map(({ issued: one, file }) => ({
      mediaId: one.mediaId,
      fileName: one.fileName,
      size: file.size,
      file,
    })),
  );

  const previews = createUploadPreviews(signal);
  const deliveries: Promise<void>[] = [];
  const fileByMediaId = new Map(targets.map((target) => [target.issued.mediaId, target.file]));
  const batcher = createRegisterBatcher({
    // 페이지가 닫혀도 이미 나간 등록은 끝까지 가야 올라간 사진이 방에 남는다.
    register: async (mediaIds) => {
      const response = await registerMedia(roomId, { mediaIds }, token, { keepalive: true });
      const inRoom = [
        ...response.registered.map(({ mediaId }) => mediaId),
        ...response.failed
          .filter(({ code }) => code === "UPLOAD_ALREADY_COMPLETED")
          .map(({ mediaId }) => mediaId),
      ];
      onBatchRegistered?.(
        inRoom.flatMap((mediaId) => {
          const file = fileByMediaId.get(mediaId);
          return file === undefined ? [] : [file];
        }),
      );
      return response;
    },
    batchSize: REGISTER_BATCH_SIZE,
    intervalMs: REGISTER_BATCH_INTERVAL_MS,
    isFatal: isFatalRegisterError,
  });
  let finishing: ReturnType<typeof batcher.finish> | null = null;

  /*
   * 탭을 닫거나 앱을 내리면 2초 시계도, 줄 선 다음 묶음도 다시 돌지 못한다. 가려지는 순간
   * 모인 것을 바로 보낸다. 모바일은 닫기 전에 거의 늘 가려지므로 `visibilitychange` 가 먼저다.
   */
  const flushOnHide = (): void => {
    if (document.visibilityState === "hidden") batcher.flushNow();
  };
  document.addEventListener("visibilitychange", flushOnHide);
  window.addEventListener("pagehide", batcher.flushNow);

  try {
    const results = await runWithLimit(targets, UPLOAD_CONCURRENCY, async (target) => {
      const preview = onPreviewReady ? previews.create(target.file) : Promise.resolve(undefined);
      const result = await uploadOne({
        roomId,
        token,
        issued: target.issued,
        file: target.file,
        signal,
        onProgress,
      });

      // 등록까지 기다리면 마지막 한 번에 몰아서 오른다. 올라간 즉시 세는 게 사용자가 보는 진행이다.
      if (result.ok) {
        // 다른 기기에 보이려면 등록까지 끝나야 한다. 다 올릴 때까지 기다리지 않고 묶어서 바로 보낸다.
        batcher.add(target.issued.mediaId);
        onUploaded?.({
          mediaId: target.issued.mediaId,
          fileName: target.issued.fileName,
        });
        deliveries.push(
          preview.then((previewBlob) => {
            onPreviewReady?.({
              mediaId: target.issued.mediaId,
              file: target.file,
              ...(previewBlob ? { previewBlob } : {}),
              folderIds: folderIds ?? [],
            });
          }),
        );
      }

      return result;
    });

    const failed: FailedUpload[] = [];

    for (const result of results) {
      if (!result.ok) {
        failed.push(result.failure);
      }
    }

    // 중단됐더라도 여기까지 올라간 것은 등록한다 — 중단은 "아직 안 올린 것을 그만두는" 것이지
    // "올린 것을 무르는" 게 아니다 (#73). 앞 묶음들은 올라가는 동안 이미 등록됐다.
    finishing = batcher.finish();
    const summary = await finishing;
    const registered: Media[] = [...recovered.registered, ...summary.registered];

    // 방이 사라졌거나 권한이 바뀌었다. 앞 묶음이 등록됐어도 "몇 장 실패" 로 돌리면 재시도를
    // 눌러야 이유를 알게 된다. 배치 전체의 실패로 던져 방 이탈·오류 안내로 보낸다.
    if (summary.stopped) {
      throw summary.error;
    }

    const targetByMediaId = new Map(targets.map((target) => [target.issued.mediaId, target]));

    if (summary.unregisteredIds.length > 0) {
      // 등록 요청이 한 번도 통하지 않았다. 방·권한·회선 문제라 예전처럼 배치 전체의 실패로 던진다.
      if (summary.registered.length === 0 && summary.failed.length === 0) {
        throw summary.error;
      }

      // 앞 묶음은 등록됐는데 남은 것만 못 실었다. 갤러리에 있는 사진을 무르지 않고,
      // 못 실은 것만 실패 모달로 넘긴다. 재시도는 새로 발급받아 다시 올린다.
      for (const mediaId of summary.unregisteredIds) {
        const target = targetByMediaId.get(mediaId);
        if (target === undefined) continue;

        unregisteredUploads.set(target.file, { roomId, mediaId });
        failed.push({
          mediaId,
          fileName: target.issued.fileName,
          code: "UPLOAD_FAILED",
          message: "등록 요청이 실패했습니다",
          file: target.file,
        });
      }
    }

    let alreadyRegistered = 0;

    for (const failure of summary.failed) {
      // 이미 올라간 것이다. 실패로 보여주면 멀쩡히 올라간 사진을 실패로 보게 된다.
      // 지금 서버는 이 경우를 `registered` 로 돌려줘서 여기 오지 않는다. 예전 서버 응답을 위해 남긴다.
      if (failure.code === "UPLOAD_ALREADY_COMPLETED") {
        alreadyRegistered += 1;
        continue;
      }

      const target = targetByMediaId.get(failure.mediaId);

      // 우리가 발급받아 올린 mediaId 만 등록에 실었으므로 못 찾을 수 없다.
      // 그래도 응답이 어긋나면 빈 파일을 지어내지 않는다 — 재시도가 0바이트를 올리게 된다.
      if (target === undefined) {
        continue;
      }

      failed.push({
        mediaId: failure.mediaId,
        fileName: target.issued.fileName,
        code: failure.code,
        message: failure.message,
        file: target.file,
      });
    }

    return { registered, failed, rejected, alreadyRegistered };
  } finally {
    document.removeEventListener("visibilitychange", flushOnHide);
    window.removeEventListener("pagehide", batcher.flushNow);
    // PUT 단계에서 예기치 않게 던졌어도 이미 올라간 것은 등록한다. 대기 중인 시계도 여기서 정리된다.
    if (finishing === null) {
      void batcher.finish();
    }
    // 등록 API와 후속 PUT을 썸네일 생성 때문에 대기시키지 않는다.
    try {
      await Promise.all(deliveries);
    } finally {
      previews.dispose();
    }
  }
};
