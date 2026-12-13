import { createUploadPreviews } from "./createUploadPreviews";
import { issueUploadUrls } from "../api/issueUploadUrls";
import { registerMedia } from "../api/registerMedia";
import type { Media } from "@/entities/media";
import { REGISTER_BATCH_INTERVAL_MS, REGISTER_BATCH_SIZE, UPLOAD_CONCURRENCY } from "../config";
import { runWithLimit } from "@/shared/lib";
import { createRegisterBatcher } from "./createRegisterBatcher";
import { pairWithFiles } from "./pairWithFiles";
import type { FailedUpload, UploadFilesOptions, UploadResult } from "./types";
import { uploadOne } from "./uploadOne";

/**
 * UI 없는 업로드 실행 모듈.
 *
 * 발급(한 번) → 스토리지 직접 PUT(파일 단위, 동시 `UPLOAD_CONCURRENCY` 개) → 완료 등록
 * (`REGISTER_BATCH_SIZE` 장 또는 `REGISTER_BATCH_INTERVAL_MS` 마다 묶어서, #946)
 * 을 수행하고, 결과를 성공·실패·거절로 갈라 돌려준다. 여러 번 나눠 등록해도 결과는 한 번에 모아 준다.
 *
 * 방·권한 문제(403·410 등)는 배치 전체가 못 올라가는 상황이라 `ApiError` 로 **던진다.**
 * 파일 하나하나의 실패는 던지지 않고 `failed` 로 모인다.
 */
export const uploadFiles = async ({
  roomId,
  files,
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
    register: async (mediaIds) => {
      const response = await registerMedia(roomId, { mediaIds }, token);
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
  });
  let finishing: ReturnType<typeof batcher.finish> | null = null;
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
    const registered: Media[] = summary.registered;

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
      // 응답에 Media 가 없어서 registered 에는 못 넣는다 — 갤러리를 다시 불러오면 나타난다.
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
