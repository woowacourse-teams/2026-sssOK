import * as previewModule from "./createUploadPreviews";
import * as uploadModule from "./uploadOne";
import * as registerModule from "../api/registerMedia";
import type { Media } from "@/entities/media";
import type { UploadResult } from "@/features/upload-media/model/types";
import { http, HttpResponse } from "msw";

import { MOCK_ROOM_CODES, MOCK_ROOM_ID } from "@/mocks/handlers/room";
import { MOCK_R2_BASE_URL } from "@/mocks/handlers/upload";
import { server } from "@/mocks/server";
import { ApiError } from "@/shared/api";
import { API_BASE_URL } from "@/shared/config";
import { uploadFiles } from "./uploadFiles";

// 백오프를 실제로 기다리면 테스트마다 2초씩 잡아먹는다. 기다림 자체는 따로 확인한다.
jest.mock("../config", () => ({
  ...jest.requireActual("../config"),
  RETRY_BACKOFF_MS: [0, 0],
}));

const TOKEN = "mock-token-10234";

/** 내용 길이를 다르게 줘서, 어느 파일이 어느 URL 로 갔는지 바이트 수로 구별한다. */
const fileOf = (fileName: string, byteLength: number, type = "image/jpeg"): File =>
  new File(["x".repeat(byteLength)], fileName, { type });

const enterRoom = (): Promise<Response> =>
  fetch(`${API_BASE_URL}/rooms/${MOCK_ROOM_ID}/members`, {
    body: JSON.stringify({ code: MOCK_ROOM_CODES.active }),
    method: "POST",
    headers: { Authorization: `Bearer ${TOKEN}` },
  });

const run = (
  files: File[],
  options: Partial<Parameters<typeof uploadFiles>[0]> = {},
): Promise<UploadResult> => uploadFiles({ roomId: MOCK_ROOM_ID, token: TOKEN, files, ...options });

interface PutRecord {
  key: string;
  byteLength: number;
  headers: Record<string, string>;
}

/**
 * 스토리지 PUT 을 가로채 무엇이 어떻게 왔는지 기록한다.
 *
 * 가로채면 목이 업로드 바이트를 기록하지 못해 완료 등록이 `UPLOAD_NOT_COMPLETED` 로 떨어진다.
 * 그래서 이 헬퍼를 쓰는 검사는 등록 결과가 아니라 **PUT 자체**만 본다.
 */
const interceptPuts = ({
  statusOf = () => 200,
  delayMs = 0,
}: { statusOf?: (key: string) => number; delayMs?: number } = {}): {
  records: PutRecord[];
  peakConcurrency: () => number;
} => {
  const records: PutRecord[] = [];
  let running = 0;
  let peak = 0;

  server.use(
    http.put(`${MOCK_R2_BASE_URL}/*`, async ({ request }) => {
      running += 1;
      peak = Math.max(peak, running);

      const key = new URL(request.url).pathname;
      const body = await request.arrayBuffer();

      records.push({
        key,
        byteLength: body.byteLength,
        headers: Object.fromEntries(request.headers),
      });

      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      running -= 1;

      return new HttpResponse(null, { status: statusOf(key) });
    }),
  );

  return { records, peakConcurrency: () => peak };
};

/** 어떤 주소로 요청이 몇 번 나갔는지 센다. */
const countRequests = (match: string): { count: number } => {
  const counter = { count: 0 };

  server.events.on("request:start", ({ request }) => {
    if (new URL(request.url).pathname.endsWith(match)) {
      counter.count += 1;
    }
  });

  return counter;
};

afterEach(() => server.events.removeAllListeners());

describe("uploadFiles", () => {
  it("파일이 몇 장이든 발급은 한 번만 부른다", async () => {
    await enterRoom();
    const issueRequests = countRequests("/media/upload-urls");

    await run([fileOf("첫째.jpg", 3), fileOf("둘째.jpg", 3), fileOf("셋째.jpg", 3)]);

    expect(issueRequests.count).toBe(1);
  });

  it("거절된 파일을 업로드가 끝나기 전에 먼저 알린다", async () => {
    await enterRoom();
    const onRejected = jest.fn();
    let putSeen = false;

    server.use(
      http.put(`${MOCK_R2_BASE_URL}/*`, () => {
        putSeen = true;

        return new HttpResponse(null, { status: 200 });
      }),
    );

    await run([fileOf("메모.txt", 3, "text/plain"), fileOf("첫째.jpg", 3)], {
      onRejected: (rejected) => {
        // 첫 PUT 이 나가기도 전에 불려야 한다.
        expect(putSeen).toBe(false);
        onRejected(rejected);
      },
    });

    expect(onRejected).toHaveBeenCalledWith([
      expect.objectContaining({ fileName: "메모.txt", code: "UNSUPPORTED_MEDIA_TYPE" }),
    ]);
  });

  it("발급을 통과한 목록을 첫 PUT 전에 한 번 알린다", async () => {
    await enterRoom();
    const onStarted = jest.fn();
    let putSeen = false;

    server.use(
      http.put(`${MOCK_R2_BASE_URL}/*`, () => {
        putSeen = true;

        return new HttpResponse(null, { status: 200 });
      }),
    );

    await run([fileOf("메모.txt", 3, "text/plain"), fileOf("첫째.jpg", 5)], {
      onStarted: (targets) => {
        // 진행 바의 분모가 잡히는 시점이다. 한 장이라도 나간 뒤면 늦다.
        expect(putSeen).toBe(false);
        onStarted(targets);
      },
    });

    // 거절된 메모.txt 는 빠지고, 올라갈 파일만 크기와 함께 온다.
    expect(onStarted).toHaveBeenCalledTimes(1);
    expect(onStarted).toHaveBeenCalledWith([
      expect.objectContaining({ fileName: "첫째.jpg", size: 5 }),
    ]);
  });

  it("PUT 이 끝난 파일만, 끝나는 대로 하나씩 알린다", async () => {
    await enterRoom();
    interceptPuts({ statusOf: (key) => (key.endsWith(".png") ? 500 : 200) });
    const onUploaded = jest.fn();

    await run([fileOf("첫째.jpg", 3), fileOf("둘째.png", 7, "image/png")], { onUploaded });

    // 재시도를 다 쓰고 실패한 파일은 세지 않는다. 등록을 기다리지도 않는다.
    expect(onUploaded).toHaveBeenCalledTimes(1);
    expect(onUploaded).toHaveBeenCalledWith(expect.objectContaining({ fileName: "첫째.jpg" }));
  });

  it("거절된 파일은 쏘지 않고 나머지만 올린다", async () => {
    await enterRoom();
    const { records } = interceptPuts();

    await run([
      fileOf("첫째.jpg", 3),
      fileOf("메모.txt", 5, "text/plain"),
      fileOf("셋째.png", 7, "image/png"),
    ]);

    // 어떤 파일이 어떤 발급에 붙었는지는 pairWithFiles.test.ts 가 직접 본다 —
    // jsdom 은 File 본문을 전송하지 않아 여기서는 바이트로 구별할 수 없다.
    expect(records).toHaveLength(2);
    expect(records.map((record) => record.key.slice(-4)).sort()).toEqual([".jpg", ".png"]);
  });

  it("발급받은 headers 를 그대로 싣고 토큰은 붙이지 않는다", async () => {
    await enterRoom();
    const { records } = interceptPuts();

    await run([fileOf("첫째.jpg", 3)]);

    expect(records[0].headers["content-type"]).toBe("image/jpeg");
    expect(records[0].headers.authorization).toBeUndefined();
  });

  it("동시에 올라가는 개수가 설정값을 넘지 않는다", async () => {
    await enterRoom();
    const { peakConcurrency } = interceptPuts({ delayMs: 5 });

    await run(Array.from({ length: 8 }, (_, index) => fileOf(`사진${index}.jpg`, 3)));

    expect(peakConcurrency()).toBe(3);
  });

  it("한 파일이 계속 깨져도 나머지는 끝까지 올라간다", async () => {
    await enterRoom();
    const { records } = interceptPuts({
      statusOf: (key) => (key.endsWith(".png") ? 500 : 200),
    });

    const result = await run([fileOf("첫째.jpg", 3), fileOf("둘째.png", 7, "image/png")]);

    // 깨진 파일만 재시도를 다 쓰고, 멀쩡한 파일은 한 번에 끝났다.
    expect(records.filter((record) => record.key.endsWith(".png"))).toHaveLength(3);
    expect(records.filter((record) => record.key.endsWith(".jpg"))).toHaveLength(1);
    expect(result.failed).toContainEqual(
      expect.objectContaining({ fileName: "둘째.png", code: "UPLOAD_FAILED" }),
    );
  });

  it("PUT 이 끝난 파일만 모아 등록하고 결과를 세 갈래로 돌려준다", async () => {
    await enterRoom();

    const result = await run([fileOf("첫째.jpg", 3), fileOf("메모.txt", 5, "text/plain")]);

    expect(result.registered).toHaveLength(1);
    expect(result.registered[0]).toMatchObject({ fileName: "첫째.jpg", status: "PROCESSING" });
    expect(result.failed).toEqual([]);
    expect(result.rejected).toHaveLength(1);
  });

  it("중단해도 이미 올라간 파일은 등록한다", async () => {
    await enterRoom();
    const controller = new AbortController();
    let putCount = 0;

    server.events.on("request:start", ({ request }) => {
      if (request.method === "PUT") {
        putCount += 1;
        // 첫 파일이 올라간 직후 취소를 누른 상황.
        if (putCount === 1) controller.abort();
      }
    });

    const result = await run(
      Array.from({ length: 5 }, (_, index) => fileOf(`사진${index}.jpg`, 3)),
      { signal: controller.signal },
    );

    // 목은 xhr.abort() 를 무시해서, 이미 출발한 PUT 은 끝까지 간다. 몇 장이 걸리는지는
    // 동시 실행 개수에 달렸으므로 장수를 못 박지 않고 갈라진 모양만 본다.
    expect(result.registered.length).toBeGreaterThan(0);
    expect(result.failed.length).toBeGreaterThan(0);
    expect(result.failed.every((failure) => failure.code === "UPLOAD_ABORTED")).toBe(true);
    expect(result.registered.length + result.failed.length).toBe(5);
  });

  it("이름이 같은 파일이 나란히 깨져도 각자의 원본을 실어 준다", async () => {
    await enterRoom();
    // 사진첩에서 같은 이름이 겹치는 건 드문 일이 아니다. 크기로만 서로 구별된다.
    const first = fileOf("해변.jpg", 3);
    const second = fileOf("해변.jpg", 7);

    interceptPuts({ statusOf: () => 500 });

    const result = await run([first, second]);
    const failedFiles = result.failed.map((failure) => failure.file);

    // 이름으로 되찾았다면 둘 중 한 쪽을 두 번 집어, 나머지 한 장은 영영 다시 못 올린다.
    expect(result.failed).toHaveLength(2);
    expect(failedFiles.includes(first)).toBe(true);
    expect(failedFiles.includes(second)).toBe(true);
  });

  it("등록이 이미 완료됐다고 답하면 실패로 세지 않는다", async () => {
    await enterRoom();

    server.use(
      http.post(`${API_BASE_URL}/rooms/:roomId/media`, () =>
        HttpResponse.json(
          {
            data: {
              registered: [],
              failed: [
                { mediaId: 5012, code: "UPLOAD_ALREADY_COMPLETED", message: "이미 등록됐습니다" },
              ],
            },
          },
          { status: 201 },
        ),
      ),
    );

    const result = await run([fileOf("첫째.jpg", 3)]);

    expect(result.failed).toEqual([]);
    // 응답에 Media 가 없어 registered 에는 못 담는다. 그래도 서버에는 올라가 있다 —
    // 이 숫자가 없으면 부르는 쪽이 "아무 일도 없었다" 와 구분할 수 없다.
    expect(result.registered).toEqual([]);
    expect(result.alreadyRegistered).toBe(1);
  });
});

it("썸네일 생성이 느려도 원본 PUT과 완료 등록은 기다리지 않는다", async () => {
  await enterRoom();
  let release!: (blob: Blob) => void;
  const preview = new Promise<Blob>((resolve) => {
    release = resolve;
  });
  const dispose = jest.fn();
  const thumbnail = new Blob(["small"], { type: "image/webp" });
  const file = fileOf("original.jpg", 10);
  const onPreviewReady = jest.fn();
  const create = jest
    .spyOn(previewModule, "createUploadPreviews")
    .mockReturnValue({ create: () => preview, dispose });
  const put = jest
    .spyOn(uploadModule, "uploadOne")
    .mockImplementation(async ({ file: sent, issued }) => {
      expect(sent).toBe(file);
      return { ok: true, mediaId: issued.mediaId };
    });
  let notify!: () => void;
  const registered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const register = jest.spyOn(registerModule, "registerMedia").mockImplementation(async () => {
    notify();
    return { registered: [], failed: [] };
  });
  const uploading = run([file], { onPreviewReady });
  try {
    await registered;
    expect(put).toHaveBeenCalledTimes(1);
    expect(onPreviewReady).not.toHaveBeenCalled();
    release(thumbnail);
    await uploading;
    expect(onPreviewReady).toHaveBeenCalledWith(
      expect.objectContaining({ file, previewBlob: thumbnail }),
    );
    expect(dispose).toHaveBeenCalledTimes(1);
  } finally {
    release(thumbnail);
    await uploading;
    create.mockRestore();
    put.mockRestore();
    register.mockRestore();
  }
});

describe("나눠서 등록하기 (#946)", () => {
  /** PUT 은 늘 성공한 것으로 치되, `holdFrom` 번째 파일부터는 `release` 전까지 붙잡는다. */
  const stubPuts = (holdFrom = Infinity): { release: () => void; restore: () => void } => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let index = 0;
    const put = jest.spyOn(uploadModule, "uploadOne").mockImplementation(async ({ issued }) => {
      index += 1;
      if (index >= holdFrom) await held;
      return { ok: true, mediaId: issued.mediaId };
    });

    return { release, restore: () => put.mockRestore() };
  };

  const mediaOf = (mediaId: number): Media => ({
    mediaId,
    type: "IMAGE",
    fileName: `${mediaId}.jpg`,
    mimeType: "image/jpeg",
    size: 3,
    thumbnailUrl: null,
    displayUrl: null,
    width: null,
    height: null,
    duration: null,
    folderIds: [],
    uploaderId: 1,
    uploaderName: "나",
    status: "PROCESSING",
    uploadedAt: "2026-12-13T00:00:00Z",
  });

  const photos = (count: number): File[] =>
    Array.from({ length: count }, (_, index) => fileOf(`사진${index}.jpg`, 3));

  it("다 올리기를 기다리지 않고 다섯 장이 모이면 먼저 등록한다", async () => {
    await enterRoom();
    const puts = stubPuts(6);
    let notify!: () => void;
    const firstRegistered = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementation(async (_roomId, { mediaIds }) => {
        notify();
        return { registered: mediaIds.map(mediaOf), failed: [] };
      });

    try {
      const uploading = run(photos(7));
      await firstRegistered;

      // 여섯째·일곱째는 아직 올라가는 중인데 앞 다섯 장은 이미 등록 요청이 나갔다.
      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0][1].mediaIds).toHaveLength(5);

      puts.release();
      const result = await uploading;

      expect(register).toHaveBeenCalledTimes(2);
      expect(register.mock.calls[1][1].mediaIds).toHaveLength(2);
      // 여러 번 나눠 등록해도 결과는 한 판으로 모여 온다.
      expect(result.registered).toHaveLength(7);
      expect(result.failed).toEqual([]);
    } finally {
      puts.release();
      puts.restore();
      register.mockRestore();
    }
  });

  it("중단하면 이미 등록된 묶음은 그대로 두고 남은 올라간 것만 마저 등록한다", async () => {
    await enterRoom();
    const controller = new AbortController();
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementation(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }));
    let reachedHeld!: () => void;
    const held = new Promise<void>((resolve) => {
      reachedHeld = resolve;
    });
    let index = 0;
    // 여섯 장은 올라가고, 일곱째부터는 취소될 때까지 붙잡혀 있다가 중단으로 끝난다.
    const put = jest
      .spyOn(uploadModule, "uploadOne")
      .mockImplementation(async ({ issued, file, signal }) => {
        index += 1;
        if (index < 7) return { ok: true, mediaId: issued.mediaId };
        reachedHeld();
        if (!signal?.aborted) {
          await new Promise((resolve) => signal?.addEventListener("abort", resolve));
        }
        return {
          ok: false,
          failure: {
            mediaId: issued.mediaId,
            fileName: issued.fileName,
            code: "UPLOAD_ABORTED",
            message: "중단",
            file,
          },
        };
      });

    try {
      const uploading = run(photos(9), { signal: controller.signal });
      await held;
      controller.abort();
      const result = await uploading;

      const registeredIds = register.mock.calls.flatMap(([, { mediaIds }]) => mediaIds);
      expect(registeredIds).toHaveLength(6);
      expect(new Set(registeredIds).size).toBe(6);
      expect(result.registered).toHaveLength(6);
      expect(result.failed.every(({ code }) => code === "UPLOAD_ABORTED")).toBe(true);
    } finally {
      put.mockRestore();
      register.mockRestore();
    }
  });

  it("중간 등록이 깨져도 다음 등록에 다시 실려 결국 모두 등록된다", async () => {
    await enterRoom();
    const puts = stubPuts();
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockRejectedValueOnce(new Error("network"))
      .mockImplementation(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }));

    try {
      const result = await run(photos(7));

      expect(result.registered).toHaveLength(7);
      expect(result.failed).toEqual([]);
    } finally {
      puts.restore();
      register.mockRestore();
    }
  });

  it("앞 묶음은 등록됐는데 남은 것만 끝내 못 실으면 그것만 실패로 돌려준다", async () => {
    await enterRoom();
    const puts = stubPuts();
    const files = photos(7);
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementationOnce(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }))
      .mockRejectedValue(new Error("network"));

    try {
      const result = await run(files);

      // 갤러리에 이미 있는 다섯 장은 무르지 않는다. 못 실은 두 장은 실패 모달·재시도로 간다.
      expect(result.registered).toHaveLength(5);
      expect(result.failed).toHaveLength(2);
      expect(result.failed.every(({ code }) => code === "UPLOAD_FAILED")).toBe(true);
      expect(result.failed.every(({ file }) => files.includes(file))).toBe(true);
    } finally {
      puts.restore();
      register.mockRestore();
    }
  });

  it("등록이 한 번도 통하지 않으면 예전처럼 배치 전체의 실패로 던진다", async () => {
    await enterRoom();
    const puts = stubPuts();
    const error = new Error("room gone");
    const register = jest.spyOn(registerModule, "registerMedia").mockRejectedValue(error);

    try {
      await expect(run(photos(7))).rejects.toBe(error);
    } finally {
      puts.restore();
      register.mockRestore();
    }
  });

  it("나눠 등록해도 미리보기는 파일마다 한 번만 전달한다", async () => {
    await enterRoom();
    const puts = stubPuts();
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementation(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }));
    const onPreviewReady = jest.fn();

    try {
      await run(photos(7), { onPreviewReady });

      const ids = onPreviewReady.mock.calls.map(([media]) => media.mediaId);
      expect(ids).toHaveLength(7);
      expect(new Set(ids).size).toBe(7);
    } finally {
      puts.restore();
      register.mockRestore();
    }
  });

  it("앞 묶음이 등록됐어도 방·권한 오류를 받으면 배치 전체의 실패로 던진다", async () => {
    await enterRoom();
    const puts = stubPuts();
    const gone = new ApiError(410, "ROOM_EXPIRED", "만료된 방입니다");
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementationOnce(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }))
      .mockRejectedValue(gone);

    try {
      await expect(run(photos(12))).rejects.toBe(gone);
      // 막힌 뒤로는 같은 거절을 또 받으러 가지 않는다.
      expect(register).toHaveBeenCalledTimes(2);
    } finally {
      puts.restore();
      register.mockRestore();
    }
  });

  it("페이지가 가려지면 다 차지 않은 묶음도 바로 등록하고, 닫혀도 나가도록 보낸다", async () => {
    await enterRoom();
    const puts = stubPuts(3);
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementation(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }));
    const visibility = jest.spyOn(document, "visibilityState", "get");

    try {
      const uploading = run(photos(4));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(register).not.toHaveBeenCalled();

      visibility.mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));

      expect(register).toHaveBeenCalledTimes(1);
      expect(register.mock.calls[0][1].mediaIds).toHaveLength(2);
      expect(register.mock.calls[0][3]).toEqual({ keepalive: true });

      puts.release();
      const result = await uploading;
      expect(result.registered).toHaveLength(4);
    } finally {
      visibility.mockRestore();
      puts.release();
      puts.restore();
      register.mockRestore();
    }
  });

  it("응답이 끊겨 실패로 돌아간 사진은 재시도 때 새로 올리지 않고 먼저 등록해 본다", async () => {
    await enterRoom();
    const puts = stubPuts();
    const files = photos(7);
    const register = jest
      .spyOn(registerModule, "registerMedia")
      .mockImplementationOnce(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }))
      .mockRejectedValueOnce(new ApiError(0, "NETWORK_ERROR", "끊김"))
      .mockRejectedValueOnce(new ApiError(0, "NETWORK_ERROR", "끊김"))
      // 서버에는 이미 등록돼 있었다. 다시 받으면 registered 로 돌려준다.
      .mockImplementation(async (_roomId, { mediaIds }) => ({
        registered: mediaIds.map(mediaOf),
        failed: [],
      }));

    try {
      const first = await run(files);
      expect(first.failed).toHaveLength(2);
      const failedIds = first.failed.map(({ mediaId }) => mediaId);
      const putCount = (uploadModule.uploadOne as jest.Mock).mock.calls.length;

      const retried = await run(first.failed.map(({ file }) => file));

      // 옛 mediaId 로 등록만 하고, 새로 발급받아 다시 올리지 않는다.
      expect(register.mock.calls[register.mock.calls.length - 1][1].mediaIds).toEqual(failedIds);
      expect((uploadModule.uploadOne as jest.Mock).mock.calls.length).toBe(putCount);
      expect(retried.registered.map(({ mediaId }) => mediaId)).toEqual(failedIds);
      expect(retried.failed).toEqual([]);
    } finally {
      puts.restore();
      register.mockRestore();
    }
  });
});
