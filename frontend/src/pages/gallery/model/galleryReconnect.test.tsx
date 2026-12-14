import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { photosQueryKey } from "@/entities/media";
import { roomQueryKey } from "@/entities/room";
import { useRoomEvents } from "@/features/subscribe-room-events";
import { useGalleryRefresh } from "./useGalleryRefresh";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  private listeners = new Map<string, Set<() => void>>();
  readyState = 0;

  constructor() {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void) {
    this.listeners.get(type)?.delete(listener);
  }

  close() {
    this.readyState = 2;
  }

  emit(type: string) {
    this.listeners.get(type)?.forEach((listener) => listener());
  }
}

const ROOM = { roomCode: "7K93QX2S", roomId: 3, userId: 10234 };

/** 갤러리(`GalleryContent`)가 하는 대로 재연결 알림을 방 정보·사진 목록 갱신에 잇는다. */
const renderGallery = (
  getPhotos: jest.Mock,
): { result: { current: number[] | undefined }; getRoom: jest.Mock } => {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const getRoom = jest.fn().mockResolvedValue({});
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  const view = renderHook(
    () => {
      useQuery({ queryKey: roomQueryKey(ROOM.roomCode, ROOM.userId), queryFn: getRoom });
      const photos = useQuery({
        queryKey: photosQueryKey(ROOM.roomId, ROOM.userId),
        queryFn: getPhotos,
      });
      const { refreshRoom, refreshPhotos } = useGalleryRefresh(ROOM);
      useRoomEvents({
        roomId: ROOM.roomId,
        userId: ROOM.userId,
        token: "token",
        onReconnected: () => {
          void Promise.all([refreshRoom(), refreshPhotos()]);
        },
      });
      return photos.data?.items.map((item: { mediaId: number }) => item.mediaId);
    },
    { wrapper: Wrapper },
  );

  return { result: view.result, getRoom };
};

beforeEach(() => {
  FakeEventSource.instances = [];
  Object.defineProperty(globalThis, "EventSource", {
    value: FakeEventSource,
    configurable: true,
    writable: true,
  });
});

describe("갤러리 실시간 연결 재연결", () => {
  it("끊긴 동안 다른 사람이 올린 사진을 다시 붙을 때 받아 온다", async () => {
    const getPhotos = jest.fn().mockResolvedValue({ items: [{ mediaId: 1 }] });
    const { result, getRoom } = renderGallery(getPhotos);
    const source = FakeEventSource.instances[0];
    act(() => source.emit("open"));
    await waitFor(() => expect(result.current).toEqual([1]));

    // 기기 A 의 연결이 끊긴 동안 기기 B 가 사진을 올린다. media.created 는 A 에게 오지 않는다.
    act(() => source.emit("error"));
    getPhotos.mockResolvedValue({ items: [{ mediaId: 2 }, { mediaId: 1 }] });
    getRoom.mockClear();

    act(() => source.emit("open"));

    await waitFor(() => expect(result.current).toEqual([2, 1]));
    expect(getRoom).toHaveBeenCalledTimes(1);
  });

  it("처음 연결될 때는 다시 불러오지 않는다", async () => {
    const getPhotos = jest.fn().mockResolvedValue({ items: [] });
    renderGallery(getPhotos);
    await waitFor(() => expect(getPhotos).toHaveBeenCalledTimes(1));

    act(() => FakeEventSource.instances[0].emit("open"));

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(getPhotos).toHaveBeenCalledTimes(1);
  });
});
