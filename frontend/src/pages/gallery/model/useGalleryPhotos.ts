import { useMemo } from "react";

import { usePhotosQuery } from "@/entities/media";
import { hasProcessingPhotos } from "@/features/organize-media";
import type { GalleryItem, PhotoFilter, PhotoSort } from "@/entities/media";
import type { RoomFolder } from "@/entities/room";
import {
  countItemsByFolder,
  filterGalleryItems,
  mergeGalleryItems,
  sortGalleryItems,
} from "./galleryItems";

const EMPTY_UPLOAD_SLOTS: GalleryItem[] = [];

interface UseGalleryPhotosParams {
  roomId: number;
  accessToken: string;
  userId: number;
  selectedFolderId: number | null;
  selectedOption: PhotoFilter;
  selectedSort: PhotoSort;
  initialTotalCount: number;
  initialFolders: RoomFolder[];
  uploadSlots?: GalleryItem[];
}

/**
 * 갤러리에 그릴 사진. 방 전체를 한 번 받아 두고 폴더·업로더는 여기서 거른다.
 * 옵션을 바꿔도 다시 부르지 않고, 거른 결과가 곧 전체 선택의 대상이다.
 */
export const useGalleryPhotos = ({
  roomId,
  accessToken,
  userId,
  selectedFolderId,
  selectedOption,
  selectedSort,
  initialTotalCount,
  initialFolders,
  uploadSlots = EMPTY_UPLOAD_SLOTS,
}: UseGalleryPhotosParams): {
  galleryItems: GalleryItem[];
  allGalleryItems: GalleryItem[];
  completedUploadIds: number[];
  isProcessingPhotos: boolean;
  totalCount: number;
  folderCounts: Map<number, number>;
  isPending: boolean;
  isError: boolean;
} => {
  /**
   * 실시간 알림(media.created)으로 들어와 서버 목록에는 아직 없는 처리 중 사진.
   * 이것도 짧은 주기 재조회 대상에 넣어야 media.ready 를 놓쳐도 로딩 칸이 풀린다.
   */
  const pendingProcessingIds = useMemo(
    () =>
      uploadSlots
        .filter(
          (slot) =>
            slot.type === "server" &&
            slot.media.status === "PROCESSING" &&
            !slot.media.thumbnailUrl?.trim(),
        )
        .map((slot) => slot.mediaId),
    [uploadSlots],
  );
  const photosQuery = usePhotosQuery({
    roomId,
    token: accessToken,
    userId,
    pendingProcessingIds,
  });

  const allGalleryItems = useMemo(
    () => mergeGalleryItems(photosQuery.data?.items ?? [], uploadSlots),
    [photosQuery.data?.items, uploadSlots],
  );
  const completedUploadIds = useMemo(() => {
    const serverMediaIds = new Set(
      (photosQuery.data?.items ?? [])
        .filter((item) => item.thumbnailUrl?.trim())
        .map((item) => item.mediaId),
    );
    return uploadSlots
      .filter((slot) => serverMediaIds.has(slot.mediaId))
      .map((slot) => slot.mediaId);
  }, [photosQuery.data?.items, uploadSlots]);
  /** 미리보기 자리에 가려져 목록에 안 잡힌 서버 상태까지 보도록 서버 목록 원본을 함께 본다. */
  const isProcessingPhotos = useMemo(
    () =>
      hasProcessingPhotos([
        ...uploadSlots,
        ...(photosQuery.data?.items ?? []).map((media): GalleryItem => ({
          mediaId: media.mediaId,
          type: "server",
          media,
          folderIds: media.folderIds,
        })),
      ]),
    [photosQuery.data?.items, uploadSlots],
  );
  const hasLoadedPhotos = photosQuery.data !== undefined;
  const folderCounts = useMemo(
    () =>
      hasLoadedPhotos
        ? countItemsByFolder(allGalleryItems)
        : new Map(initialFolders.map((folder) => [folder.id, folder.photoCount])),
    [allGalleryItems, hasLoadedPhotos, initialFolders],
  );
  const visibleItems = useMemo(() => {
    const filteredItems = filterGalleryItems(
      allGalleryItems,
      selectedFolderId,
      selectedOption,
      userId,
    );

    return sortGalleryItems(filteredItems, selectedSort);
  }, [allGalleryItems, selectedFolderId, selectedOption, selectedSort, userId]);

  return {
    galleryItems: visibleItems,
    allGalleryItems,
    completedUploadIds,
    isProcessingPhotos,
    totalCount: hasLoadedPhotos ? allGalleryItems.length : initialTotalCount,
    folderCounts,
    isPending: photosQuery.isPending,
    isError: photosQuery.isError,
  };
};
