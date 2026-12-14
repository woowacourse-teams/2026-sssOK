import type { Media } from "@/entities/media";
import type { RegisterMediaResponse } from "../api/types";

type FailedRegistration = RegisterMediaResponse["failed"][number];

export interface RegisterBatchSummary {
  registered: Media[];
  failed: FailedRegistration[];
  unregisteredIds: number[];
  error: unknown;
  /** 다시 보내도 같은 답이 올 오류(방·권한 등)로 멈췄다. */
  stopped: boolean;
}

export interface RegisterBatcher {
  add: (mediaId: number) => void;
  /**
   * 모인 것을 앞 요청을 기다리지 않고 지금 바로 보낸다.
   *
   * 페이지가 가려지거나 닫힐 때 부른다. 줄을 서 있다가는 페이지가 멈춘 뒤라 나가지 못한다.
   * 서버는 같은 사진을 다시 등록해도 성공으로 답하므로, 앞 요청과 겹쳐도 괜찮다.
   */
  flushNow: () => void;
  finish: () => Promise<RegisterBatchSummary>;
}

interface CreateRegisterBatcherOptions {
  register: (mediaIds: number[]) => Promise<RegisterMediaResponse>;
  batchSize: number;
  intervalMs: number;
  /**
   * 다시 보내도 소용없는 오류인지. 참이면 더 보내지 않고 멈춘다.
   * 방이 사라졌는데 묶음마다 같은 거절을 받아 오면, 그 이유가 "몇 장 실패" 에 묻힌다.
   */
  isFatal?: (error: unknown) => boolean;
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
 * 서버는 이미 등록된 사진을 다시 받으면 새로 만들지 않고 `registered` 에 담아 돌려주므로,
 * 실제로는 반영됐는데 응답만 끊긴 경우에도 겹쳐 등록되지 않는다.
 *
 * 방·권한처럼 다시 보내도 같은 답이 올 오류(`isFatal`)를 받으면 그때부터 보내지 않는다.
 *
 * 취소 신호는 받지 않는다. 중단은 "아직 안 올린 것을 그만두는" 것이지 "올린 것을 무르는" 게
 * 아니다.
 */
export const createRegisterBatcher = ({
  register,
  batchSize,
  intervalMs,
  isFatal = () => false,
}: CreateRegisterBatcherOptions): RegisterBatcher => {
  let queue: number[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();
  /** `flushNow` 로 줄 밖에서 보낸 요청. 끝내기 전에 이것도 기다린다. */
  const detached = new Set<Promise<void>>();
  let lastError: unknown = undefined;
  let stopped = false;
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
      if (isFatal(error)) stopped = true;
    }
  };

  /** 보낼 것을 떼어 간다. 멈췄으면 떼지 않고 남겨 둔다 — 못 실은 것으로 돌려줘야 한다. */
  const take = (): number[] => {
    clearTimer();
    if (stopped) return [];
    const mediaIds = queue;
    queue = [];
    return mediaIds;
  };

  /** 앞 요청이 멈춤을 부른 사이에 줄 서 있던 묶음은 보내지 않고 대기열로 되돌린다. */
  const restore = (mediaIds: number[]): void => {
    queue = [...queue, ...mediaIds];
  };

  /** 지금까지 모인 것을 한 묶음으로 떼어 앞 요청 뒤에 줄 세운다. */
  const flush = (): Promise<void> => {
    const mediaIds = take();
    if (mediaIds.length > 0) {
      chain = chain.then(() => (stopped ? restore(mediaIds) : send(mediaIds)));
    }
    return chain;
  };

  const flushNow = (): void => {
    const mediaIds = take();
    if (mediaIds.length === 0) return;
    const request = send(mediaIds).finally(() => detached.delete(request));
    detached.add(request);
  };

  const add = (mediaId: number): void => {
    queue.push(mediaId);
    if (stopped) return;

    if (queue.length >= batchSize) {
      void flush();
      return;
    }

    timer ??= setTimeout(() => void flush(), intervalMs);
  };

  const finish = async (): Promise<RegisterBatchSummary> => {
    await flush();
    await Promise.all(detached);
    // 앞 묶음이 깨져 대기열로 돌아왔다면 마지막으로 한 번 더 싣는다.
    await flush();

    return { registered, failed, unregisteredIds: [...queue], error: lastError, stopped };
  };

  return { add, flushNow, finish };
};
