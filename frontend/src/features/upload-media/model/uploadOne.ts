import { isApiError } from "@/shared/api";
import { reissueUploadUrl } from "../api/reissueUploadUrl";
import type { IssuedUpload } from "../api/types";
import { CONNECTION_GIVE_UP_MS, MAX_AUTO_RETRY, RETRY_BACKOFF_MS } from "../config";
import { putToStorage } from "../lib/putToStorage";
import type { PutToStorageResult } from "../lib/putToStorage";
import { waitForConnection } from "../lib/waitForConnection";
import { captureException, waitUnlessAborted } from "@/shared/lib";
import type { FailedUpload, UploadFailureCode, UploadProgress } from "./types";

export interface UploadOneParams {
  roomId: number;
  token: string;
  /** 발급 응답 한 건. 재발급을 받으면 이 자리를 새것으로 갈아끼운다. */
  issued: IssuedUpload;
  file: File;
  signal?: AbortSignal;
  onProgress?: (progress: UploadProgress) => void;
}

export type UploadOneResult = { ok: true; mediaId: number } | { ok: false; failure: FailedUpload };

/** 재발급이 던진 `ApiError` 를 이 파일의 실패 사유로 옮긴다. */
const failureCodeOf = (error: unknown): UploadFailureCode => {
  if (!isApiError(error)) {
    return "UPLOAD_FAILED";
  }

  // 서버 한도를 넘겼다. 더 받아봐야 또 429 라 자동 재시도를 멈춘다.
  if (error.status === 429) {
    return "UPLOAD_RETRY_EXCEEDED";
  }

  if (error.code === "MEDIA_NOT_FOUND") {
    return "MEDIA_NOT_FOUND";
  }

  // 방이 만료됐거나 권한이 사라진 경우도 여기로 온다. 그 둘은 이 파일만의 문제가 아니라
  // 배치 전체가 못 올라가는 상황인데, 지금은 파일 단위 실패로만 다룬다.
  return "UPLOAD_FAILED";
};

/**
 * 응답을 아예 못 받았거나(끊김) 진행이 멈췄는가. 서버가 거절한 게 아니라 길이 막힌 것이라,
 * 같은 URL 로 연결이 돌아온 뒤 다시 보내면 된다. 오프라인 표시가 떠 있으면 상태 코드와 상관없이 끊김으로 본다.
 */
const isConnectionProblem = (sent: PutToStorageResult): boolean =>
  sent.type === "stalled" || (sent.type === "failure" && (sent.status === 0 || !navigator.onLine));

/** 재발급 요청 자체가 길이 막혀 실패했는가. `apiClient` 는 fetch 가 깨지면 상태 0 으로 던진다. */
const isReissueConnectionProblem = (error: unknown): boolean =>
  (isApiError(error) && error.status === 0) || !navigator.onLine;

/**
 * 파일 **한 장**을 끝까지 책임진다. 서버가 거절하면 새 URL 을 받아 다시 올린다 —
 * 최초 1번 + 자동 재시도 `MAX_AUTO_RETRY` 번까지.
 *
 * 연결 문제(끊김·멈춤)는 이 횟수를 깎지 않는다. 재발급도 하지 않고, 연결이 돌아오길 기다렸다가
 * 같은 URL 로 다시 보낸다. 끊긴 순간 재발급까지 몽땅 실패하고 포기하던 문제 때문이다.
 * 기다리는 동안 URL 이 만료되면 다음 PUT 이 403 으로 오고, 그때 서버 거절 경로로 재발급받는다.
 * 다만 온라인인데 연결 문제가 `CONNECTION_GIVE_UP_MS` 넘게 이어지면 실패로 끝낸다.
 * 오프라인으로 기다린 시간은 여기에 들지 않는다.
 *
 * 던지지 않는다. 성공도 실패도 값으로 돌려준다 — 한 장이 깨져도 나머지 파일이 계속돼야 한다.
 */
export const uploadOne = async ({
  roomId,
  token,
  issued,
  file,
  signal,
  onProgress,
}: UploadOneParams): Promise<UploadOneResult> => {
  const { mediaId, fileName } = issued;

  const failWith = (code: UploadFailureCode, message: string): UploadOneResult => ({
    ok: false,
    failure: { mediaId, fileName, code, message, file },
  });

  // 재발급을 받으면 URL 과 헤더가 갈린다. mediaId 와 파일은 그대로다.
  let target = issued;

  const aborted = (): UploadOneResult => failWith("UPLOAD_ABORTED", "업로드를 취소했어요.");

  // 연결 문제가 몇 번 이어졌는지(대기를 늘리는 데 쓴다)와, 처음 생긴 시각(상한을 재는 데 쓴다).
  // 오프라인에서 돌아오면 둘 다 처음부터 다시 센다.
  let connectionFailures = 0;
  let connectionTroubleSince: number | undefined;
  let attempt = 0;

  const resetConnectionTrouble = (): void => {
    connectionFailures = 0;
    connectionTroubleSince = undefined;
  };

  /** 연결이 돌아오길 기다린다. 중단이나 상한 초과면 그 결과를 돌려주고, 다시 보내도 되면 `undefined`. */
  const waitThroughConnectionTrouble = async (): Promise<UploadOneResult | undefined> => {
    connectionTroubleSince ??= Date.now();
    const waited = await waitForConnection(
      connectionFailures,
      connectionTroubleSince + CONNECTION_GIVE_UP_MS,
      signal,
    );

    if (waited === "aborted") {
      return aborted();
    }

    if (waited === "timeout") {
      captureException(new Error("연결 문제가 오래 이어져 업로드를 멈췄습니다."), {
        level: "warning",
        operation: "upload.put_file",
        method: "PUT",
        route: "storage_presigned_url",
        status: 0,
        code: "UPLOAD_FAILED",
      });

      return failWith("UPLOAD_FAILED", "연결이 오래 끊겨 올리지 못했어요. 다시 시도해 주세요.");
    }

    // 오프라인이었다가 돌아왔다. 기다린 시간은 상한에 넣지 않고, 백오프도 처음부터 다시 한다.
    if (waited === "reconnected") {
      resetConnectionTrouble();
      return undefined;
    }

    connectionFailures += 1;
    return undefined;
  };

  for (;;) {
    // 이번 요청에서 바이트가 조금이라도 나갔는가. 나갔다면 연결은 살아 있던 것이라 상한을 다시 잰다.
    let progressed = false;
    const sent = await putToStorage({
      url: target.uploadUrl,
      headers: target.headers,
      file,
      signal,
      // 밑바닥은 바이트만 안다. 어느 파일인지는 여기서 붙인다.
      onProgress: (loaded, total) => {
        if (loaded > 0) progressed = true;
        onProgress?.({ mediaId, fileName, loaded, total });
      },
    });

    if (sent.type === "success") {
      return { ok: true, mediaId };
    }

    if (sent.type === "aborted") {
      return aborted();
    }

    if (isConnectionProblem(sent)) {
      if (progressed) {
        resetConnectionTrouble();
      }

      const stopped = await waitThroughConnectionTrouble();
      if (stopped) {
        return stopped;
      }

      continue;
    }

    resetConnectionTrouble();

    // 마지막 시도였다면 새 URL 을 받아둘 이유가 없다.
    if (attempt === MAX_AUTO_RETRY) {
      captureException(new Error("스토리지 파일 업로드에 실패했습니다."), {
        level: "error",
        operation: "upload.put_file",
        method: "PUT",
        route: "storage_presigned_url",
        status: sent.type === "failure" ? sent.status : undefined,
        code: "UPLOAD_FAILED",
      });
      break;
    }

    // 재발급 요청이 길이 막혀 깨지면, 이것도 연결이 돌아오길 기다렸다가 다시 청한다.
    for (;;) {
      try {
        target = await reissueUploadUrl(roomId, mediaId, {}, token);
        break;
      } catch (error) {
        if (signal?.aborted) {
          return aborted();
        }

        if (isReissueConnectionProblem(error)) {
          const stopped = await waitThroughConnectionTrouble();
          if (stopped) {
            return stopped;
          }

          continue;
        }

        const code = failureCodeOf(error);

        return failWith(
          code,
          code === "UPLOAD_RETRY_EXCEEDED"
            ? "여러 번 실패했어요. 처음부터 다시 올려주세요."
            : "업로드에 실패했어요. 다시 시도해 주세요.",
        );
      }
    }

    resetConnectionTrouble();

    // 깨진 직후에 바로 다시 쏘면 같은 이유로 또 깨진다. 중단은 기다리는 중에도 먹는다.
    if (!(await waitUnlessAborted(RETRY_BACKOFF_MS[attempt], signal))) {
      return aborted();
    }

    attempt += 1;
  }

  return failWith("UPLOAD_FAILED", "업로드에 실패했어요. 다시 시도해 주세요.");
};
