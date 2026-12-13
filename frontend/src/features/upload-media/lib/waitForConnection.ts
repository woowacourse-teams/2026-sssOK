import { CONNECTION_RETRY_BASE_MS, CONNECTION_RETRY_MAX_MS } from "../config";
import { waitUnlessAborted } from "@/shared/lib";

/**
 * - `ready`: 다시 보내도 된다.
 * - `reconnected`: 오프라인이었다가 연결이 돌아왔다. 상한 시계를 처음부터 다시 잰다.
 * - `aborted`: 기다리는 중에 중단됐다.
 * - `timeout`: 온라인인데 연결 문제가 상한을 넘겼다.
 */
export type ConnectionWait = "ready" | "reconnected" | "aborted" | "timeout";

/**
 * 오프라인이면 `online` 이벤트가 올 때까지 기다린다. **시간 제한이 없다** — 진짜 끊김은 기다리면
 * 풀리고, 그동안 진행률 바가 연결을 기다린다고 알린다. 처음부터 온라인이면 `ready`.
 */
const waitUntilOnline = (signal?: AbortSignal): Promise<ConnectionWait> =>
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
      window.removeEventListener("online", onOnline);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onOnline = (): void => finish("reconnected");
    const onAbort = (): void => finish("aborted");

    window.addEventListener("online", onOnline);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** `failures` 번째(0부터) 연결 문제 뒤의 대기. 두 배씩 늘리고 상한에서 멈춘다. */
export const connectionRetryDelayOf = (failures: number): number =>
  Math.min(CONNECTION_RETRY_BASE_MS * 2 ** failures, CONNECTION_RETRY_MAX_MS);

/**
 * 연결 문제 뒤 다시 보낼 때까지 기다린다. 오프라인이면 연결이 돌아오기를 먼저 기다린다.
 *
 * 오프라인으로 기다린 시간은 `deadline`(epoch ms)에 들지 않는다. 돌아오면 `reconnected` 를 돌려주고,
 * 부르는 쪽이 시계를 다시 건다. 화면을 잠갔다가 한참 뒤 연결된 곳에서 돌아와도, 다시 한 번은
 * 올려 본다 — 마감이 지났다고 바로 실패시키지 않는다.
 *
 * 온라인인데 안 통할 때(약한 와이파이·로밍·CORS 깨짐)만 백오프를 두며 `deadline` 을 잰다.
 * 같은 순간에 세 파일이 다시 부딪히지 않게 하려는 백오프다.
 */
export const waitForConnection = async (
  failures: number,
  deadline: number,
  signal?: AbortSignal,
): Promise<ConnectionWait> => {
  const online = await waitUntilOnline(signal);
  if (online !== "ready") {
    return online;
  }

  const delay = connectionRetryDelayOf(failures);
  if (Date.now() + delay > deadline) {
    return "timeout";
  }

  return (await waitUnlessAborted(delay, signal)) ? "ready" : "aborted";
};
