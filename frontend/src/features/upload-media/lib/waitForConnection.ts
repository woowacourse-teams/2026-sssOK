import { CONNECTION_RETRY_BASE_MS, CONNECTION_RETRY_MAX_MS } from "../config";
import { waitUnlessAborted } from "@/shared/lib";

/** `ready` 면 다시 보내도 되고, `aborted` 는 중단, `timeout` 은 기다릴 수 있는 시간을 다 쓴 것이다. */
export type ConnectionWait = "ready" | "aborted" | "timeout";

/** 오프라인이면 `online` 이벤트가 올 때까지, 최대 `limitMs` 동안 기다린다. */
const waitUntilOnline = (limitMs: number, signal?: AbortSignal): Promise<ConnectionWait> =>
  new Promise<ConnectionWait>((resolve) => {
    if (signal?.aborted) {
      resolve("aborted");
      return;
    }

    if (navigator.onLine) {
      resolve("ready");
      return;
    }

    const finish = (result: ConnectionWait): void => {
      clearTimeout(timer);
      window.removeEventListener("online", onOnline);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onOnline = (): void => finish("ready");
    const onAbort = (): void => finish("aborted");
    const timer = setTimeout(() => finish("timeout"), Math.max(limitMs, 0));

    window.addEventListener("online", onOnline);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** `failures` 번째(0부터) 연결 문제 뒤의 대기. 두 배씩 늘리고 상한에서 멈춘다. */
export const connectionRetryDelayOf = (failures: number): number =>
  Math.min(CONNECTION_RETRY_BASE_MS * 2 ** failures, CONNECTION_RETRY_MAX_MS);

/**
 * 연결 문제 뒤 다시 보낼 때까지 기다린다. 연결이 돌아오기를 먼저 기다리고, 그다음 백오프를 둔다.
 * 둘 다 `deadline`(epoch ms)을 넘기지 않는다 — 넘길 것 같으면 `timeout` 으로 끝낸다.
 *
 * `navigator.onLine` 이 `true` 여도 실제로는 안 통할 수 있다(약한 와이파이·로밍). 그래서
 * 온라인이어도 백오프는 거른다 — 같은 순간에 세 파일이 다시 부딪히지 않게 한다.
 */
export const waitForConnection = async (
  failures: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<ConnectionWait> => {
  const online = await waitUntilOnline(deadline - Date.now(), signal);
  if (online !== "ready") {
    return online;
  }

  const delay = connectionRetryDelayOf(failures);
  if (Date.now() + delay > deadline) {
    return "timeout";
  }

  return (await waitUnlessAborted(delay, signal)) ? "ready" : "aborted";
};
