import type { GalleryItem, Media, MediaItem } from "@/entities/media";
import {
  countItemsByFolder,
  filterGalleryItems,
  mergeGalleryItems,
  sortGalleryItems,
} from "./galleryItems";

const photo = (
  mediaId: number,
  folderIds: number[],
  uploaderId = 1,
  likeCount = 0,
  likedByMe = false,
): MediaItem => ({
  mediaId,
  folderIds,
  uploaderId,
  uploaderName: "사용자",
  type: "IMAGE",
  fileName: "photo.jpg",
  mimeType: "image/jpeg",
  size: 100,
  thumbnailUrl: "/thumbnail.jpg",
  displayUrl: "/original.jpg",
  width: 100,
  height: 100,
  duration: null,
  status: "READY",
  uploadedAt: "2026-09-28T00:00:00Z",
  likeCount,
  likedByMe,
});

/** 등록 직후 워커가 썸네일을 만들기 전의 서버 사진. displayUrl 은 원본이다. */
const processingPhoto = (mediaId: number, folderIds: number[], likeCount = 0): Media => ({
  ...photo(mediaId, folderIds, 1, likeCount),
  thumbnailUrl: null,
  width: null,
  height: null,
  status: "PROCESSING",
});

const preview = (mediaId: number, folderIds: number[]): GalleryItem => ({
  mediaId,
  folderIds,
  type: "local",
  file: new File(["photo"], "photo.jpg", { type: "image/jpeg" }),
});

describe("갤러리 목록에서 파생하는 개수", () => {
  it("서버 사진과 미리보기를 합쳐 전체와 폴더별 개수를 계산한다", () => {
    const items = mergeGalleryItems([photo(1, [10, 20])], [preview(2, [10]), preview(3, [])]);

    expect(items).toHaveLength(3);
    expect(countItemsByFolder(items)).toEqual(
      new Map([
        [10, 2],
        [20, 1],
      ]),
    );
  });

  it("미리보기가 SSE 서버 이미지로 바뀌고 재조회에 포함되어도 한 번만 센다", () => {
    const media = photo(1, [10]);
    const readySlot: GalleryItem = {
      type: "server",
      mediaId: 1,
      media,
      folderIds: media.folderIds,
    };

    for (const items of [
      mergeGalleryItems([], [preview(1, [10])]),
      mergeGalleryItems([], [readySlot]),
      mergeGalleryItems([media], [readySlot]),
    ]) {
      expect(items).toHaveLength(1);
      expect(countItemsByFolder(items).get(10)).toBe(1);
    }
  });

  it("재조회된 폴더 소속이 오래된 미리보기보다 우선한다", () => {
    const oldMedia = photo(1, [10]);
    const items = mergeGalleryItems(
      [photo(1, [20])],
      [
        {
          type: "server",
          mediaId: 1,
          media: oldMedia,
          folderIds: [10],
        },
      ],
    );

    expect(countItemsByFolder(items)).toEqual(new Map([[20, 1]]));
    expect(filterGalleryItems(items, 10, "all", 1)).toHaveLength(0);
    expect(filterGalleryItems(items, 20, "all", 1)).toHaveLength(1);
  });

  it("폴더·업로더 필터는 전체 및 폴더 개수의 원본을 바꾸지 않는다", () => {
    const items = mergeGalleryItems([photo(1, [10], 2)], [preview(2, [10])]);

    expect(filterGalleryItems(items, 10, "mine", 1).map((item) => item.mediaId)).toEqual([2]);
    expect(filterGalleryItems(items, 10, "others", 1).map((item) => item.mediaId)).toEqual([1]);
    expect(items).toHaveLength(2);
    expect(countItemsByFolder(items).get(10)).toBe(2);
  });

  it("화면에 표시하지 않는 빈 썸네일은 세지 않는다", () => {
    expect(mergeGalleryItems([{ ...photo(1, []), thumbnailUrl: " " }], [])).toHaveLength(0);
  });

  it("좋아요한 서버 사진만 필터링한다", () => {
    const items = mergeGalleryItems(
      [photo(1, [], 1, 3, true), photo(2, [], 2, 5, false)],
      [preview(3, [])],
    );

    expect(filterGalleryItems(items, null, "liked", 1).map((item) => item.mediaId)).toEqual([1]);
  });

  it("인기순은 좋아요 수가 높은 순서로 정렬하고 원본은 유지한다", () => {
    const items = mergeGalleryItems(
      [photo(1, [], 1, 2), photo(2, [], 1, 8), photo(3, [], 1, 2)],
      [],
    );

    expect(sortGalleryItems(items, "popular").map((item) => item.mediaId)).toEqual([2, 1, 3]);
    expect(items.map((item) => item.mediaId)).toEqual([1, 2, 3]);
  });

  it("업로드 순은 미리보기·서버 썸네일·재조회 전후 ID 내림차순을 유지한다", () => {
    const stages = [
      mergeGalleryItems([photo(1, [])], [preview(2, []), preview(4, []), preview(3, [])]),
      mergeGalleryItems([photo(2, []), photo(1, [])], [preview(4, []), preview(3, [])]),
      mergeGalleryItems([photo(3, []), photo(2, []), photo(1, []), photo(4, [])], []),
      mergeGalleryItems([photo(4, []), photo(3, []), photo(2, []), photo(1, [])], []),
    ];

    for (const items of stages) {
      const original = [...items];

      expect(sortGalleryItems(items, "upload").map((item) => item.mediaId)).toEqual([4, 3, 2, 1]);
      expect(items).toEqual(original);
    }
  });

  it("썸네일 생성 중에는 미리보기를 유지하고 서버의 최신 폴더 정보를 반영한다", () => {
    const items = mergeGalleryItems([{ ...photo(1, [20]), thumbnailUrl: "" }], [preview(1, [])]);

    expect(items).toEqual([{ ...preview(1, []), folderIds: [20] }]);
  });

  it("처리 중 서버 미리보기도 준비된 서버 사진으로 교체한다", () => {
    const media = photo(1, [10], 2);
    const processing: GalleryItem = {
      type: "server",
      mediaId: media.mediaId,
      media: { ...media, thumbnailUrl: null, width: null, height: null, status: "PROCESSING" },
      folderIds: media.folderIds,
    };

    expect(mergeGalleryItems([media], [processing])).toEqual([
      { type: "server", mediaId: media.mediaId, media, folderIds: media.folderIds },
    ]);
  });

  it("삭제가 원본 목록에 반영되면 전체와 폴더 개수도 줄어든다", () => {
    const remainingPhotos = [photo(1, [10]), photo(2, [10])].filter((item) => item.mediaId !== 1);
    const items = mergeGalleryItems(remainingPhotos, []);

    expect(items).toHaveLength(1);
    expect(countItemsByFolder(items).get(10)).toBe(1);
  });
});

describe("썸네일 처리 중인 사진", () => {
  it("미리보기가 없어도 로딩 칸으로 목록에 넣는다", () => {
    const items = mergeGalleryItems([photo(1, []), processingPhoto(2, [])], []);

    expect(items).toEqual([
      expect.objectContaining({ type: "server", mediaId: 1 }),
      expect.objectContaining({
        type: "server",
        mediaId: 2,
        media: expect.objectContaining({ status: "PROCESSING", thumbnailUrl: null }),
      }),
    ]);
  });

  it("전체와 폴더 사진 개수에 포함한다", () => {
    const items = mergeGalleryItems([photo(1, [10]), processingPhoto(2, [10, 20])], []);

    expect(items).toHaveLength(2);
    expect(countItemsByFolder(items)).toEqual(
      new Map([
        [10, 2],
        [20, 1],
      ]),
    );
  });

  it("업로드 전(RESERVED)이거나 실패한 사진은 썸네일이 없으면 넣지 않는다", () => {
    const reserved: Media = { ...processingPhoto(1, []), status: "RESERVED", displayUrl: null };
    const failed: Media = { ...processingPhoto(2, []), status: "FAILED", displayUrl: null };

    expect(mergeGalleryItems([reserved, failed], [])).toHaveLength(0);
  });

  it("썸네일이 생겨도 업로드 순·인기순에서 칸 위치가 바뀌지 않는다", () => {
    const before = mergeGalleryItems(
      [photo(3, [], 1, 1), processingPhoto(2, []), photo(1, [])],
      [],
    );
    const after = mergeGalleryItems([photo(3, [], 1, 1), photo(2, []), photo(1, [])], []);

    for (const sort of ["upload", "popular"] as const) {
      expect(sortGalleryItems(before, sort).map((item) => item.mediaId)).toEqual(
        sortGalleryItems(after, sort).map((item) => item.mediaId),
      );
    }
    expect(sortGalleryItems(after, "upload").map((item) => item.mediaId)).toEqual([3, 2, 1]);
  });

  it("내 기기 미리보기가 있으면 처리 중에는 미리보기를 그대로 쓴다", () => {
    expect(mergeGalleryItems([processingPhoto(1, [20])], [preview(1, [])])).toEqual([
      { ...preview(1, []), folderIds: [20] },
    ]);
  });
});
