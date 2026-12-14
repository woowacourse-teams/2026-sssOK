/**
 * 스토리지(R2)로 파일 하나를 PUT 한다. **한 번 불릴 때 요청을 하나만 보낸다.**
 *
 * 재시도도, 재발급도, "이 실패가 재시도할 만한가" 하는 판단도 하지 않는다.
 * 이 안에는 반복문이 없다 — 다시 올려야 하면 부르는 쪽(`uploadOne`)이 새 URL 을 받아
 * 이 함수를 **다시 부른다**. 여기는 결과를 값으로 돌려주기만 한다.
 *
 * `shared/api/apiClient` 를 쓸 수 없다. 접두사·토큰을 붙이고 `{ data }` 를 파싱하는데,
 * 이 요청은 외부 도메인이고 응답 본문이 비어 있다.
 */

import { STALL_TIMEOUT_MS } from "../config";

/** `total` 은 전송할 전체 바이트다. 파일명·mediaId 는 여기서 모른다 — 부르는 쪽이 붙인다. */
type ProgressListener = (loaded: number, total: number) => void;

export interface PutToStorageParams {
  url: string;
  /** 발급 응답의 `headers` 를 **그대로** 넘긴다. `file.type` 으로 만들면 서명과 어긋난다. */
  headers: Record<string, string>;
  file: File;
  signal?: AbortSignal;
  onProgress?: ProgressListener;
  /** 전송 진행이 이만큼 없으면 멈춘 것으로 보고 끊는다. 테스트에서만 바꾼다. */
  stallTimeoutMs?: number;
}

/**
 * 네 갈래로만 나뉜다. `status` 가 `0` 이면 응답을 아예 못 받은 것이다(네트워크 끊김).
 * `stalled` 는 연결은 살아 있는 듯한데 전송 진행이 멈춰서 우리가 끊은 것이다.
 * 중단은 실패와 따로 둔다 — 재시도하면 안 되는 유일한 경우라서다.
 */
export type PutToStorageResult =
  | { type: "success" }
  | { type: "failure"; status: number }
  | { type: "stalled" }
  | { type: "aborted" };

const isSuccessStatus = (status: number): boolean => status >= 200 && status < 300;

export const putToStorage = ({
  url,
  headers,
  file,
  signal,
  onProgress,
  stallTimeoutMs = STALL_TIMEOUT_MS,
}: PutToStorageParams): Promise<PutToStorageResult> =>
  new Promise<PutToStorageResult>((resolve) => {
    if (signal?.aborted) {
      // 앞선 파일이 올라가는 동안 이미 취소를 눌렀다. 요청을 시작할 이유가 없다.
      resolve({ type: "aborted" });
      return;
    }

    const xhr = new XMLHttpRequest();
    const abortRequest = (): void => xhr.abort();

    // 멈춤 감지. 진행이 올 때마다 시계를 다시 건다 — 조금씩이라도 올라가면 끊지 않는다.
    // 우리가 끊은 abort 와 사용자가 누른 abort 를 가르려고 표시를 남긴다.
    let stalled = false;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const watchStall = (): void => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        stalled = true;
        xhr.abort();
      }, stallTimeoutMs);
    };

    /** 한 요청은 한 번만 끝난다. 어느 경로로 끝나든 signal 청취자와 멈춤 시계를 거둔다. */
    const settle = (result: PutToStorageResult): void => {
      clearTimeout(stallTimer);
      signal?.removeEventListener("abort", abortRequest);
      resolve(result);
    };

    xhr.open("PUT", url);

    // setRequestHeader 는 open 뒤에만 먹는다. Authorization 은 붙이지 않는다 —
    // 서명이 URL 에 이미 들어 있어서, 토큰을 얹으면 R2 가 403 으로 거절한다.
    for (const [name, value] of Object.entries(headers)) {
      xhr.setRequestHeader(name, value);
    }

    xhr.upload.addEventListener("progress", (event) => {
      watchStall();
      // 전체 크기를 모를 때가 있다. 그때 event.total 은 0 이라 File.size 로 대신한다.
      onProgress?.(event.loaded, event.lengthComputable ? event.total : file.size);
    });
    // 마지막 바이트를 보낸 뒤 응답을 기다리는 동안에도 한 번 더 시계를 건다. 응답이 끝내 안 와도 멈춤이다.
    xhr.upload.addEventListener("load", watchStall);

    xhr.addEventListener("load", () => {
      // 오류 본문은 XML 이라 우리 ApiError 형식이 아니다. 파싱하지 않고 상태 코드만 본다.
      settle(
        isSuccessStatus(xhr.status) ? { type: "success" } : { type: "failure", status: xhr.status },
      );
    });

    // 연결이 끊기면 상태 코드 자체가 없다. 0 으로 내려보내 재시도 대상으로 남긴다.
    xhr.addEventListener("error", () => settle({ type: "failure", status: 0 }));
    xhr.addEventListener("abort", () =>
      settle(stalled ? { type: "stalled" } : { type: "aborted" }),
    );

    signal?.addEventListener("abort", abortRequest, { once: true });

    // File 을 그대로 보낸다. readAsArrayBuffer 등으로 읽으면 아이폰에서 메모리로 죽는다.
    // xhr.timeout 은 두지 않는다 — 느린 회선의 큰 영상이 멀쩡히 올라가는 중에 잘린다.
    // 대신 진행이 멈춘 시간만 잰다.
    xhr.send(file);
    watchStall();
  });
