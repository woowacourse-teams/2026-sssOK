import type { UploadOneResult } from "@/features/upload-media/model/uploadOne";
import { http, HttpResponse } from "msw";

import { MOCK_ROOM_CODES, MOCK_ROOM_ID } from "@/mocks/handlers/room";
import { MOCK_R2_BASE_URL } from "@/mocks/handlers/upload";
import { server } from "@/mocks/server";
import { ApiError } from "@/shared/api";
import { API_BASE_URL } from "@/shared/config";
import { MAX_AUTO_RETRY } from "../config";
import { issueUploadUrls } from "../api/issueUploadUrls";
import { reissueUploadUrl } from "../api/reissueUploadUrl";
import { putToStorage } from "../lib/putToStorage";
import { uploadOne } from "./uploadOne";

// 백오프를 실제로 기다리면 테스트 하나가 2초를 잡아먹는다. 기다림 자체는
// waitUnlessAborted.test.ts 에서 따로 확인한다.
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  RETRY_BACKOFF_MS: [0, 0],
  CONNECTION_RETRY_BASE_MS: 0,
}));

/** 상한을 짧게 줄여 "오래 이어짐" 을 실제로 기다릴 수 있게 한다. 끝나면 되돌린다. */
const shortenGiveUp = (ms: number): (() => void) => {
  const config = jest.requireMock<{ CONNECTION_GIVE_UP_MS: number }>("../config");
  const original = config.CONNECTION_GIVE_UP_MS;
  config.CONNECTION_GIVE_UP_MS = ms;

  return () => {
    config.CONNECTION_GIVE_UP_MS = original;
  };
};

// 재발급을 몇 번 불렀는지 센다. 동작은 진짜 목 서버로 그대로 보낸다.
jest.mock("../api/reissueUploadUrl", () => ({
  reissueUploadUrl: jest.fn(jest.requireActual("../api/reissueUploadUrl").reissueUploadUrl),
}));

jest.mock("../lib/putToStorage", () => ({
  putToStorage: jest.fn(jest.requireActual("../lib/putToStorage").putToStorage),
}));

const TOKEN = "mock-token-10234";

const imageFile = (fileName: string): File => new File(["사진"], fileName, { type: "image/jpeg" });

const enterRoom = async (): Promise<void> => {
  await fetch(`${API_BASE_URL}/rooms/${MOCK_ROOM_ID}/members`, {
    body: JSON.stringify({ code: MOCK_ROOM_CODES.active }),
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
};

const issueOne = async (
  fileName: string,
): Promise<{
  mediaId: number;
  fileName: string;
  uploadUrl: string;
  method: string;
  headers: Record<string, string>;
  expiresIn: number;
}> => {
  await enterRoom();

  const { issued } = await issueUploadUrls(
    MOCK_ROOM_ID,
    { files: [{ fileName, mimeType: "image/jpeg", size: 1024 }] },
    TOKEN,
  );

  return issued[0];
};

/**
 * 스토리지 PUT 을 가로채 응답을 고정하고 호출 횟수를 센다.
 *
 * 목 표식(`__fail__`)은 최초 발급에만 걸려서 "계속 깨지는" 상황을 못 만든다.
 * 그리고 MSW 가 `XMLHttpRequest` 를 자기 클래스로 갈아끼우며 `send` 를 덮어써서,
 * 프로토타입 스파이로는 횟수를 셀 수 없다. 그래서 핸들러 쪽에서 센다.
 */
const interceptPut = (status: number): { count: number } => {
  const puts = { count: 0 };

  server.use(
    http.put(`${MOCK_R2_BASE_URL}/*`, () => {
      puts.count += 1;

      return new HttpResponse(null, { status });
    }),
  );

  return puts;
};

/** 스토리지 PUT 이 처음 `count` 번은 응답 없이 끊기고(상태 0), 그 뒤로는 성공한다. */
const dropPutsFirst = (count: number): { count: number } => {
  const puts = { count: 0 };

  server.use(
    http.put(`${MOCK_R2_BASE_URL}/*`, () => {
      puts.count += 1;

      return puts.count <= count ? HttpResponse.error() : new HttpResponse(null, { status: 200 });
    }),
  );

  return puts;
};

const setOnline = (online: boolean): void => {
  jest.spyOn(navigator, "onLine", "get").mockReturnValue(online);
};

const run = (
  issued: Awaited<ReturnType<typeof issueOne>>,
  signal?: AbortSignal,
): Promise<UploadOneResult> =>
  uploadOne({
    roomId: MOCK_ROOM_ID,
    token: TOKEN,
    issued,
    file: imageFile(issued.fileName),
    signal,
  });

describe("uploadOne", () => {
  it("한 번에 올라가면 mediaId 를 돌려준다", async () => {
    const issued = await issueOne("해변.jpg");

    expect(await run(issued)).toEqual({ ok: true, mediaId: issued.mediaId });
  });

  it("PUT 이 5xx 로 깨지면 새 URL 을 받아 다시 올린다", async () => {
    // 표식은 최초 발급에만 걸린다 — 재발급본은 멀쩡해서 재시도 성공까지 따라갈 수 있다.
    const issued = await issueOne("__fail__해변.jpg");

    expect(await run(issued)).toEqual({ ok: true, mediaId: issued.mediaId });
  });

  it("URL 이 이미 만료됐어도 재발급받아 올린다", async () => {
    const issued = await issueOne("__expired__해변.jpg");

    expect(await run(issued)).toEqual({ ok: true, mediaId: issued.mediaId });
  });

  it("계속 깨지면 최초 1번 + 재시도 2번까지만 하고 실패로 끝난다", async () => {
    const issued = await issueOne("해변.jpg");
    const puts = interceptPut(500);

    const result = await run(issued);

    expect(puts.count).toBe(3);
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({ mediaId: issued.mediaId, code: "UPLOAD_FAILED" }),
    });
  });

  it("서버 재발급 한도를 넘기면 그 자리에서 멈춘다", async () => {
    const issued = await issueOne("해변.jpg");

    // 서버 한도(5회)를 미리 소진시켜, 다음 재발급이 429 로 오게 만든다.
    for (let count = 0; count < 5; count += 1) {
      await reissueUploadUrl(MOCK_ROOM_ID, issued.mediaId, {}, TOKEN);
    }

    const puts = interceptPut(500);

    const result = await run(issued);

    // 429 를 받은 뒤로는 더 쏘지 않는다.
    expect(puts.count).toBe(1);
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({ code: "UPLOAD_RETRY_EXCEEDED" }),
    });
  });

  it("이미 중단된 뒤라면 요청을 보내지도 않는다", async () => {
    const issued = await issueOne("해변.jpg");
    const puts = interceptPut(200);

    const result = await run(issued, AbortSignal.abort());

    expect(puts.count).toBe(0);
    expect(result).toEqual({
      ok: false,
      failure: expect.objectContaining({ code: "UPLOAD_ABORTED" }),
    });
  });

  it("실패에 원본 File 을 실어 준다 — 재시도가 이걸 그대로 다시 올린다", async () => {
    const issued = await issueOne("해변.jpg");
    const file = imageFile("해변.jpg");
    interceptPut(500);

    const result = await uploadOne({ roomId: MOCK_ROOM_ID, token: TOKEN, issued, file });

    if (result.ok) throw new Error("PUT 을 500 으로 막았으니 실패해야 한다");

    expect(result.failure.file).toBe(file);
  });

  it("실패해도 던지지 않는다 — 나머지 파일이 계속돼야 한다", async () => {
    const issued = await issueOne("해변.jpg");
    interceptPut(500);

    await expect(run(issued)).resolves.toMatchObject({ ok: false });
  });

  describe("연결 문제 (#944)", () => {
    beforeEach(() => {
      jest.mocked(reissueUploadUrl).mockClear();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("끊김은 재시도 횟수를 깎지 않는다 — 몇 번 끊겨도 연결되면 올라간다", async () => {
      const issued = await issueOne("해변.jpg");
      // 서버 거절이라면 3번째에서 포기했을 횟수보다 많이 끊는다.
      const puts = dropPutsFirst(MAX_AUTO_RETRY + 3);

      const result = await run(issued);

      expect(result).toEqual({ ok: true, mediaId: issued.mediaId });
      expect(puts.count).toBe(MAX_AUTO_RETRY + 4);
    });

    it("끊겼을 때는 재발급을 부르지 않고 같은 URL 로 다시 보낸다", async () => {
      const issued = await issueOne("해변.jpg");
      dropPutsFirst(2);

      await run(issued);

      expect(reissueUploadUrl).not.toHaveBeenCalled();
      expect(jest.mocked(putToStorage).mock.calls.map(([params]) => params.url)).toEqual(
        Array(3).fill(issued.uploadUrl),
      );
    });

    it("오프라인이면 연결이 돌아올 때까지 기다렸다가 이어서 올린다", async () => {
      const issued = await issueOne("해변.jpg");
      const puts = dropPutsFirst(1);
      setOnline(false);

      const pending = run(issued);

      // 끊긴 첫 요청 뒤로는 온라인이 될 때까지 아무것도 보내지 않는다.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(puts.count).toBe(1);
      expect(reissueUploadUrl).not.toHaveBeenCalled();

      setOnline(true);
      window.dispatchEvent(new Event("online"));

      await expect(pending).resolves.toEqual({ ok: true, mediaId: issued.mediaId });
      expect(puts.count).toBe(2);
    });

    it("연결을 기다리는 중에 취소하면 바로 끝난다", async () => {
      const issued = await issueOne("해변.jpg");
      dropPutsFirst(1);
      setOnline(false);
      const controller = new AbortController();

      const pending = run(issued, controller.signal);
      await new Promise((resolve) => setTimeout(resolve, 50));
      controller.abort();

      await expect(pending).resolves.toEqual({
        ok: false,
        failure: expect.objectContaining({ code: "UPLOAD_ABORTED" }),
      });
    });

    it("멈춰서 끊긴 요청도 횟수를 깎지 않고 다시 보낸다", async () => {
      const issued = await issueOne("해변.jpg");
      const put = jest.mocked(putToStorage);
      for (let count = 0; count <= MAX_AUTO_RETRY + 1; count += 1) {
        put.mockResolvedValueOnce({ type: "stalled" });
      }

      const result = await run(issued);

      expect(result).toEqual({ ok: true, mediaId: issued.mediaId });
      expect(reissueUploadUrl).not.toHaveBeenCalled();
    });

    it("서버 거절 뒤 재발급이 끊기면 기다렸다가 재발급을 다시 청한다", async () => {
      const issued = await issueOne("__fail__해변.jpg");
      const actual = jest.requireActual("../api/reissueUploadUrl").reissueUploadUrl;
      jest
        .mocked(reissueUploadUrl)
        .mockRejectedValueOnce(new ApiError(0, "NETWORK_ERROR", "네트워크 연결을 확인해주세요."))
        .mockImplementation(actual);

      const result = await run(issued);

      expect(result).toEqual({ ok: true, mediaId: issued.mediaId });
      expect(reissueUploadUrl).toHaveBeenCalledTimes(2);
    });

    describe("연결 문제가 오래 이어지면", () => {
      let restore: () => void;

      beforeEach(() => {
        restore = shortenGiveUp(100);
      });

      afterEach(() => {
        restore();
      });

      it("온라인인데 계속 끊기면 상한에서 실패로 끝낸다 — 재발급은 하지 않는다", async () => {
        const issued = await issueOne("해변.jpg");
        const puts = dropPutsFirst(Number.POSITIVE_INFINITY);
        // 백오프가 0 이면 상한까지 쉬지 않고 수백 번 쏜다. 대기를 조금 줘서 몇 번만 쏘게 한다.
        const config = jest.requireMock<{ CONNECTION_RETRY_BASE_MS: number }>("../config");
        config.CONNECTION_RETRY_BASE_MS = 20;

        const result = await run(issued).finally(() => {
          config.CONNECTION_RETRY_BASE_MS = 0;
        });

        expect(result).toEqual({
          ok: false,
          failure: expect.objectContaining({ mediaId: issued.mediaId, code: "UPLOAD_FAILED" }),
        });
        expect(puts.count).toBeGreaterThan(1);
        expect(reissueUploadUrl).not.toHaveBeenCalled();
      });

      it("오프라인으로 기다린 시간은 상한에 들지 않는다 — 상한보다 오래 끊겼어도 돌아오면 이어서 올린다", async () => {
        // 화면을 잠갔다가 한참 뒤 연결된 곳에서 돌아온 경우다. 마감이 지났다고 바로 실패시키면 안 된다.
        const issued = await issueOne("해변.jpg");
        const puts = dropPutsFirst(1);
        setOnline(false);

        const pending = run(issued);
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(puts.count).toBe(1);

        setOnline(true);
        window.dispatchEvent(new Event("online"));

        await expect(pending).resolves.toEqual({ ok: true, mediaId: issued.mediaId });
        expect(puts.count).toBe(2);
      });

      it("돌아온 뒤에도 계속 안 되면 그때부터 상한을 다시 재서 실패로 끝낸다", async () => {
        const issued = await issueOne("해변.jpg");
        const puts = dropPutsFirst(Number.POSITIVE_INFINITY);
        const config = jest.requireMock<{ CONNECTION_RETRY_BASE_MS: number }>("../config");
        config.CONNECTION_RETRY_BASE_MS = 20;
        setOnline(false);

        const pending = run(issued).finally(() => {
          config.CONNECTION_RETRY_BASE_MS = 0;
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        setOnline(true);
        window.dispatchEvent(new Event("online"));

        await expect(pending).resolves.toEqual({
          ok: false,
          failure: expect.objectContaining({ code: "UPLOAD_FAILED" }),
        });
        // 오프라인 동안 쏜 1번 뒤로, 돌아와서 다시 여러 번 시도한 끝에 멈췄다.
        expect(puts.count).toBeGreaterThan(2);
        expect(reissueUploadUrl).not.toHaveBeenCalled();
      });

      it("상한 안에 연결이 돌아오면 그대로 이어서 올린다", async () => {
        const issued = await issueOne("해변.jpg");
        dropPutsFirst(1);
        setOnline(false);

        const pending = run(issued);
        await new Promise((resolve) => setTimeout(resolve, 30));
        setOnline(true);
        window.dispatchEvent(new Event("online"));

        await expect(pending).resolves.toEqual({ ok: true, mediaId: issued.mediaId });
      });
    });
  });
});
