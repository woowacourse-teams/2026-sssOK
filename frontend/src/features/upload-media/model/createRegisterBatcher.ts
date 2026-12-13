import type { Media } from "@/entities/media";
import type { RegisterMediaResponse } from "../api/types";

type FailedRegistration = RegisterMediaResponse["failed"][number];

export interface RegisterBatchSummary {
  registered: Media[];
  failed: FailedRegistration[];
  unregisteredIds: number[];
  error: unknown;
}

export interface RegisterBatcher {
  add: (mediaId: number) => void;
  finish: () => Promise<RegisterBatchSummary>;
}

interface CreateRegisterBatcherOptions {
  register: (mediaIds: number[]) => Promise<RegisterMediaResponse>;
  batchSize: number;
  intervalMs: number;
}

/**
 * PUT 이 끝난 미디어를 몇 장씩 묶어 바로 등록한다.
 *
 * 다 올린 뒤 한 번에 등록하면 그때까지 다른 기기에는 한 장도 보이지 않고, 중간에 페이지를
 * 닫으면 이미 올라간 사진도 방에 남지 않는다. 그래서 `batchSize` 장이 모이거나, 첫 장이
 * 들어오고 `intervalMs` 가 지나면 그때까지 모인 것을 등록한다.
 *
 * 등록 요청은 한 번에 하나씩, 묶인 순서대로 보낸다. 묶음은 다 찬 순간(또는 시간이 다 된 순간)에
 * 정해진다. 앞 요청이 끝나길 기다리는 동안 들어온 것은 다음 묶음이 된다.
 *
 * 등록 요청이 통째로 실패하면 그 묶음을 대기열 앞에 되돌려 다음 등록에 다시 싣는다.
 * 서버는 같은 사진을 다시 등록해도 성공(`UPLOAD_ALREADY_COMPLETED`)으로 답하므로,
 * 실제로는 반영됐는데 응답만 끊긴 경우에도 겹쳐 등록되지 않는다.
 *
 * 취소 신호는 받지 않는다. 중단은 "아직 안 올린 것을 그만두는" 것이지 "올린 것을 무르는" 게
 * 아니다.
 */
export const createRegisterBatcher = ({
  register,
  batchSize,
  intervalMs,
}: CreateRegisterBatcherOptions): RegisterBatcher => {
  let queue: number[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let lastError: unknown = undefined;
  const registered: Media[] = [];
  const failed: FailedRegistration[] = [];

  const clearTimer = (): void => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  };

  const send = async (mediaIds: number[]): Promise<void> => {
    try {
      const response = await register(mediaIds);
      registered.push(...response.registered);
      failed.push(...response.failed);
    } catch (error) {
      queue = [...mediaIds, ...queue];
      lastError = error;
    }
  };

  /** 지금까지 모인 것을 한 묶음으로 떼어 앞 요청 뒤에 줄 세운다. */
  const flush = (): Promise<void> => {
    clearTimer();
    const mediaIds = queue;
    queue = [];
    if (mediaIds.length > 0) {
      chain = chain.then(() => send(mediaIds));
    }
    return chain;
  };

  const add = (mediaId: number): void => {
    queue.push(mediaId);

    if (queue.length >= batchSize) {
      void flush();
      return;
    }

    timer ??= setTimeout(() => void flush(), intervalMs);
  };

  const finish = async (): Promise<RegisterBatchSummary> => {
    await flush();
    // 앞 묶음이 깨져 대기열로 돌아왔다면 마지막으로 한 번 더 싣는다.
    await flush();

    return { registered, failed, unregisteredIds: [...queue], error: lastError };
  };

  return { add, finish };
};
