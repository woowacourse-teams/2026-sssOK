import { MOCK_ROOM_CODES, MOCK_ROOM_ID } from "@/mocks/handlers/room";
import { API_BASE_URL } from "@/shared/config";
import { putToStorage } from "./putToStorage";

const HOST_TOKEN = "Bearer mock-token-10234";

interface Issued {
  mediaId: number;
  uploadUrl: string;
  headers: Record<string, string>;
}

/** 업로드는 참여자만 부를 수 있어서 모든 흐름이 입장부터 시작한다. */
const enterRoom = async (): Promise<void> => {
  await fetch(`${API_BASE_URL}/rooms/${MOCK_ROOM_ID}/members`, {
    body: JSON.stringify({ code: MOCK_ROOM_CODES.active }),
    method: "POST",
    headers: { Authorization: HOST_TOKEN },
  });
};

/** 발급까지 해서 쏠 수 있는 URL 한 건을 만들어 준다. */
const issueOne = async (fileName = "제주-해변.jpg"): Promise<Issued> => {
  await enterRoom();

  const response = await fetch(`${API_BASE_URL}/rooms/${MOCK_ROOM_ID}/media/upload-urls`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: HOST_TOKEN },
    body: JSON.stringify({ files: [{ fileName, mimeType: "image/jpeg", size: 1024 }] }),
  });

  return (await response.json()).data.issued[0] as Issued;
};

const imageFile = (fileName = "제주-해변.jpg"): File =>
  new File(["사진 바이트"], fileName, { type: "image/jpeg" });

describe("putToStorage", () => {
  it("발급받은 URL 로 보내면 성공한다", async () => {
    const issued = await issueOne();

    const result = await putToStorage({
      url: issued.uploadUrl,
      headers: issued.headers,
      file: imageFile(),
    });

    expect(result).toEqual({ type: "success" });
  });

  it("발급 응답의 headers 를 그대로 싣지 않으면 403 이 온다", async () => {
    const issued = await issueOne();

    const result = await putToStorage({
      url: issued.uploadUrl,
      // 서명에 Content-Type 이 들어 있어 값이 다르면 스토리지가 거절한다.
      headers: { "Content-Type": "image/png" },
      file: imageFile(),
    });

    expect(result).toEqual({ type: "failure", status: 403 });
  });

  it("만료된 URL 은 403 을 상태 코드로 돌려준다 — 던지지 않는다", async () => {
    const issued = await issueOne("__expired__제주-해변.jpg");

    const result = await putToStorage({
      url: issued.uploadUrl,
      headers: issued.headers,
      file: imageFile(),
    });

    expect(result).toEqual({ type: "failure", status: 403 });
  });

  it("스토리지가 5xx 로 깨져도 실패를 값으로 돌려준다", async () => {
    const issued = await issueOne("__fail__제주-해변.jpg");

    const result = await putToStorage({
      url: issued.uploadUrl,
      headers: issued.headers,
      file: imageFile(),
    });

    expect(result).toEqual({ type: "failure", status: 500 });
  });

  /**
   * 목의 XHR 은 `abort()` 를 무시하고 끝까지 진행한다 (readyState 가 1 에 멈추고 load 가 뜬다).
   * 그래서 "결과가 aborted 냐" 는 여기서 확인할 수 없다 — 실기기에서 봐야 한다.
   * 대신 우리가 책임지는 부분, 즉 **중단 신호를 요청까지 실제로 전달하는지**를 확인한다.
   */
  it("중단 신호를 받으면 진행 중인 요청을 실제로 끊는다", async () => {
    const issued = await issueOne();
    const controller = new AbortController();
    const abort = jest.spyOn(XMLHttpRequest.prototype, "abort");

    const pending = putToStorage({
      url: issued.uploadUrl,
      headers: issued.headers,
      file: imageFile(),
      signal: controller.signal,
    });

    controller.abort();

    expect(abort).toHaveBeenCalledTimes(1);

    await pending;
    abort.mockRestore();
  });

  it("끝난 요청에는 중단 신호가 더 이상 닿지 않는다", async () => {
    const issued = await issueOne();
    const controller = new AbortController();
    const abort = jest.spyOn(XMLHttpRequest.prototype, "abort");

    await putToStorage({
      url: issued.uploadUrl,
      headers: issued.headers,
      file: imageFile(),
      signal: controller.signal,
    });

    // 30장이 signal 하나를 나눠 쓴다. 끝난 요청의 청취자가 남으면 계속 쌓인다.
    controller.abort();

    expect(abort).not.toHaveBeenCalled();
    abort.mockRestore();
  });

  it("이미 중단된 signal 이면 요청을 시작하지도 않는다", async () => {
    const issued = await issueOne();

    const result = await putToStorage({
      url: issued.uploadUrl,
      headers: issued.headers,
      file: imageFile(),
      signal: AbortSignal.abort(),
    });

    expect(result).toEqual({ type: "aborted" });
  });

  /**
   * 멈춤은 MSW 로 만들 수 없다 — 목 XHR 은 abort 를 무시하고 바로 끝난다.
   * 그래서 진행 이벤트를 손으로 쏘는 가짜 XHR 로 갈아끼워 시계만 돌린다.
   */
  describe("멈춤 감지", () => {
    class SilentXhr {
      static last: SilentXhr;
      readonly upload = new EventTarget();
      private readonly events = new EventTarget();
      status = 0;
      abort = jest.fn(() => this.events.dispatchEvent(new Event("abort")));

      constructor() {
        SilentXhr.last = this;
      }

      open(): void {}
      setRequestHeader(): void {}
      send(): void {}
      addEventListener(type: string, listener: EventListener): void {
        this.events.addEventListener(type, listener);
      }
      progress(): void {
        this.upload.dispatchEvent(new Event("progress"));
      }
      respond(status: number): void {
        this.status = status;
        this.events.dispatchEvent(new Event("load"));
      }
    }

    const STALL_MS = 30_000;
    const originalXhr = global.XMLHttpRequest;

    beforeEach(() => {
      jest.useFakeTimers();
      global.XMLHttpRequest = SilentXhr as unknown as typeof XMLHttpRequest;
    });

    afterEach(() => {
      global.XMLHttpRequest = originalXhr;
      jest.useRealTimers();
    });

    const start = (signal?: AbortSignal): Promise<unknown> =>
      putToStorage({
        url: "https://r2.example/key",
        headers: {},
        file: imageFile(),
        signal,
        stallTimeoutMs: STALL_MS,
      });

    it("진행이 30초 동안 없으면 요청을 끊고 stalled 를 돌려준다", async () => {
      const pending = start();

      jest.advanceTimersByTime(STALL_MS - 1);
      expect(SilentXhr.last.abort).not.toHaveBeenCalled();

      jest.advanceTimersByTime(1);

      expect(SilentXhr.last.abort).toHaveBeenCalledTimes(1);
      await expect(pending).resolves.toEqual({ type: "stalled" });
    });

    it("진행이 조금씩이라도 이어지면 끊지 않는다", async () => {
      const pending = start();

      for (let tick = 0; tick < 10; tick += 1) {
        jest.advanceTimersByTime(STALL_MS - 1);
        SilentXhr.last.progress();
      }
      SilentXhr.last.respond(200);

      expect(SilentXhr.last.abort).not.toHaveBeenCalled();
      await expect(pending).resolves.toEqual({ type: "success" });
    });

    it("사용자가 중단한 것은 멈춤이 아니라 aborted 다", async () => {
      const controller = new AbortController();
      const pending = start(controller.signal);

      controller.abort();

      await expect(pending).resolves.toEqual({ type: "aborted" });
    });

    it("끝난 요청에는 멈춤 시계가 남지 않는다", async () => {
      const pending = start();
      SilentXhr.last.respond(200);
      await pending;

      jest.advanceTimersByTime(STALL_MS * 2);

      expect(SilentXhr.last.abort).not.toHaveBeenCalled();
    });
  });
});
