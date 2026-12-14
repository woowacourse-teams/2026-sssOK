import { z } from "zod";
import { MediaSchema } from "@/entities/media/model/types";
import {
  MediaReadyEventSchema,
  UploadRequestedEventSchema,
  MediaFoldersUpdatedEventSchema,
  MediaLikesUpdatedEventSchema,
  OrganizeRoomChangedEventSchema,
  OrganizeJobUpdatedEventSchema,
} from "./roomEventTypes";
import { readRoomEvent } from "./readRoomEvent";
import { useEffect, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { photosQueryKey, type Media, type MediaList } from "@/entities/media";
import { API_BASE_URL } from "@/shared/config";
import { captureException } from "@/shared/lib";
import type {
  UploadRequestedEvent,
  MediaFoldersUpdatedEvent,
  OrganizeJobUpdatedEvent,
  OrganizeRoomChangedEvent,
} from "./roomEventTypes";
import { updateMediaReadyCache } from "./updateMediaReadyCache";
import { updateMediaDeletedCache } from "./updateMediaDeletedCache";

interface UseRoomEventsParams {
  roomId: number;
  roomCode?: string;
  userId: number;
  token: string;
  onUploadRequested?: (event: UploadRequestedEvent) => void;
  onMediaCreated?: (media: Media) => void;
  onMediaDeleted?: (mediaIds: number[]) => void;
  onFoldersChanged?: () => void;
  onFolderDeleted?: (folderId: number) => void;
  onMediaFoldersUpdated?: (event: MediaFoldersUpdatedEvent) => void;
  onOrganizeRoomChanged?: (event: OrganizeRoomChangedEvent) => void;
  onOrganizeJobUpdated?: (event: OrganizeJobUpdatedEvent) => void;
  /** 끊겼던 연결이 다시 붙었다. 그사이 놓친 상태를 한 번 다시 읽는 데 쓴다. */
  onReconnected?: () => void;
}

const FOLDER_CHANGE_EVENTS = ["folder.created", "folder.renamed", "folder.deleted"] as const;

/** `EventSource.CLOSED`. 브라우저가 스스로는 더 이상 다시 붙지 않는 상태다. */
const EVENT_SOURCE_CLOSED = 2;
const RETRY_BASE_DELAY_MS = 1_000;
const RETRY_MAX_DELAY_MS = 30_000;

export const useRoomEvents = ({
  roomId,
  roomCode,
  userId,
  token,
  onUploadRequested,
  onMediaCreated,
  onMediaDeleted,
  onFoldersChanged,
  onFolderDeleted,
  onMediaFoldersUpdated,
  onOrganizeRoomChanged,
  onOrganizeJobUpdated,
  onReconnected,
}: UseRoomEventsParams): void => {
  const queryClient = useQueryClient();
  const onUploadRequestedRef = useRef(onUploadRequested);
  useEffect(() => {
    onUploadRequestedRef.current = onUploadRequested;
  }, [onUploadRequested]);
  const onMediaCreatedRef = useRef(onMediaCreated);
  const onMediaDeletedRef = useRef(onMediaDeleted);
  const onFoldersChangedRef = useRef(onFoldersChanged);
  const onFolderDeletedRef = useRef(onFolderDeleted);
  const onMediaFoldersUpdatedRef = useRef(onMediaFoldersUpdated);
  const onOrganizeRoomChangedRef = useRef(onOrganizeRoomChanged);
  const onOrganizeJobUpdatedRef = useRef(onOrganizeJobUpdated);
  const onReconnectedRef = useRef(onReconnected);

  useEffect(() => {
    onMediaCreatedRef.current = onMediaCreated;
  }, [onMediaCreated]);

  useEffect(() => {
    onMediaDeletedRef.current = onMediaDeleted;
  }, [onMediaDeleted]);

  useEffect(() => {
    onFoldersChangedRef.current = onFoldersChanged;
  }, [onFoldersChanged]);

  useEffect(() => {
    onFolderDeletedRef.current = onFolderDeleted;
  }, [onFolderDeleted]);

  useEffect(() => {
    onMediaFoldersUpdatedRef.current = onMediaFoldersUpdated;
  }, [onMediaFoldersUpdated]);

  useEffect(() => {
    onOrganizeRoomChangedRef.current = onOrganizeRoomChanged;
  }, [onOrganizeRoomChanged]);

  useEffect(() => {
    onOrganizeJobUpdatedRef.current = onOrganizeJobUpdated;
  }, [onOrganizeJobUpdated]);

  useEffect(() => {
    onReconnectedRef.current = onReconnected;
  }, [onReconnected]);

  useEffect(() => {
    const url = new URL(`${API_BASE_URL}/rooms/${roomId}/events`, window.location.origin);
    url.searchParams.set("token", token);

    const reportRoom = (code: string | null): void | undefined =>
      window.ReactNativeWebView?.postMessage(
        JSON.stringify({ type: "push/current-room", roomCode: code }),
      );
    let eventSource: EventSource | null = null;
    let retryTimer: number | undefined;
    let retryCount = 0;
    let hasReportedConnectionError = false;
    let hasDisconnected = false;

    const handleOpen = (): void => {
      retryCount = 0;
      if (roomCode) reportRoom(roomCode);
      if (!hasDisconnected) return;
      hasDisconnected = false;
      onReconnectedRef.current?.();
    };

    const handleConnectionError = (): void => {
      if (roomCode) reportRoom(null);
      hasDisconnected = true;
      // 네트워크가 잠깐 끊긴 정도면 브라우저가 알아서 다시 붙는다(CONNECTING).
      // 서버가 오류로 응답하면 연결을 닫고(CLOSED) 다시 시도하지 않아서 직접 붙인다.
      if (eventSource?.readyState === EVENT_SOURCE_CLOSED) scheduleReconnect();
      if (hasReportedConnectionError) return;

      hasReportedConnectionError = true;
      captureException(new Error("실시간 구독 연결에 실패했습니다."), {
        level: "warning",
        operation: "room_events.subscribe",
        method: "GET",
        route: "/rooms/:roomId/events",
        code: "EVENT_SOURCE_ERROR",
      });
    };

    const handleUploadRequested = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(UploadRequestedEventSchema, event.data);
      if (!payload) return;
      if (payload.roomId === roomId && payload.requesterId !== userId)
        onUploadRequestedRef.current?.(payload);
    };

    const handleMediaCreated = (event: MessageEvent<string>): void => {
      const media = readRoomEvent(MediaSchema, event.data);
      if (!media) return;
      onMediaCreatedRef.current?.(media);
    };

    const handleMediaReady = (event: MessageEvent<string>): void => {
      const media = readRoomEvent(MediaReadyEventSchema, event.data);
      if (!media) return;
      updateMediaReadyCache({
        queryClient,
        roomId,
        userId,
        media,
        replacedPending: false,
      });
    };

    const handleMediaDeleted = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(z.object({ mediaIds: z.array(z.number()) }), event.data);
      if (!payload) return;
      const { mediaIds } = payload;

      updateMediaDeletedCache({ queryClient, roomId, userId, mediaIds });
      onMediaDeletedRef.current?.(mediaIds);
    };

    const handleFoldersChanged = (): void => {
      onFoldersChangedRef.current?.();
    };

    const handleFolderDeleted = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(z.object({ folderId: z.number() }), event.data);
      if (!payload) return;
      const { folderId } = payload;
      onFolderDeletedRef.current?.(folderId);
    };

    const handleMediaFoldersUpdated = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(MediaFoldersUpdatedEventSchema, event.data);
      if (!payload) return;

      onMediaFoldersUpdatedRef.current?.(payload);
    };

    const handleMediaLikesUpdated = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(MediaLikesUpdatedEventSchema, event.data);
      if (!payload) return;

      queryClient.setQueryData<MediaList>(photosQueryKey(roomId, userId), (current) =>
        current
          ? {
              ...current,
              items: current.items.map((media) =>
                media.mediaId === payload.mediaId
                  ? { ...media, likeCount: payload.likeCount }
                  : media,
              ),
            }
          : current,
      );
    };

    const handleOrganizeRoomChanged = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(OrganizeRoomChangedEventSchema, event.data);
      if (payload) onOrganizeRoomChangedRef.current?.(payload);
    };

    const handleOrganizeJobUpdated = (event: MessageEvent<string>): void => {
      const payload = readRoomEvent(OrganizeJobUpdatedEventSchema, event.data);
      if (payload) onOrganizeJobUpdatedRef.current?.(payload);
    };

    const listeners: [string, (event: MessageEvent<string>) => void][] = [
      ["upload.requested", handleUploadRequested],
      ["open", handleOpen],
      ["organize.room.changed", handleOrganizeRoomChanged],
      ["organize.job.updated", handleOrganizeJobUpdated],
      ["media.created", handleMediaCreated],
      ["media.ready", handleMediaReady],
      ["media.deleted", handleMediaDeleted],
      ...FOLDER_CHANGE_EVENTS.map((type): [string, (event: MessageEvent<string>) => void] => [
        type,
        handleFoldersChanged,
      ]),
      ["folder.deleted", handleFolderDeleted],
      ["media.folders.updated", handleMediaFoldersUpdated],
      ["media.likes.updated", handleMediaLikesUpdated],
      ["error", handleConnectionError],
    ];

    const connect = (): void => {
      const source = new EventSource(url);
      listeners.forEach(([type, listener]) => source.addEventListener(type, listener));
      eventSource = source;
    };

    const disconnect = (): void => {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
      if (!eventSource) return;
      const source = eventSource;
      eventSource = null;
      listeners.forEach(([type, listener]) => source.removeEventListener(type, listener));
      source.close();
    };

    const reconnect = (): void => {
      disconnect();
      connect();
    };

    function scheduleReconnect(): void {
      if (retryTimer !== undefined) return;
      const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** retryCount, RETRY_MAX_DELAY_MS);
      retryCount += 1;
      retryTimer = window.setTimeout(reconnect, delay);
    }

    // 망이 돌아왔다. 열려 있던 연결은 죽은 채 남았을 수 있어 새로 붙이고, 그사이 놓친 것은 다시 읽는다.
    const handleOnline = (): void => {
      hasDisconnected = true;
      reconnect();
    };

    // 앱이 뒤에 있는 동안 연결이 닫혔으면 다음 재시도를 기다리지 않고 바로 붙인다.
    const handleVisibilityChange = (): void => {
      if (document.visibilityState !== "visible") return;
      if (eventSource?.readyState === EVENT_SOURCE_CLOSED) reconnect();
    };

    connect();
    window.addEventListener("online", handleOnline);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.removeEventListener("online", handleOnline);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      disconnect();
      if (roomCode) reportRoom(null);
    };
  }, [queryClient, roomId, roomCode, userId, token]);
};
