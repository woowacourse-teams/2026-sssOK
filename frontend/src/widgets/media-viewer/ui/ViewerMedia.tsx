import { useEffect, useState } from "react";
import type { GalleryItem } from "@/entities/media";
import { isVideoItem } from "../lib/isVideoItem";
import {
  ViewerPhoto,
  ViewerPreparing,
  ViewerPreparingSpinner,
  ViewerVideoPlayer,
} from "./ViewerMedia.styles";

/**
 * 썸네일을 만드는 중인 서버 사진. 이때 displayUrl 은 원본(장당 수 MB)이라 띄우지 않고
 * 준비 중임을 보여 준다. 썸네일이 오면 목록 재조회로 item 이 바뀌어 사진을 그린다.
 */
const isPreparingPhoto = (item: GalleryItem): boolean =>
  item.type === "server" && item.media.status === "PROCESSING" && !item.media.thumbnailUrl?.trim();

export const ViewerMedia = ({ item, active = true }: { item: GalleryItem; active?: boolean }) => {
  if (!isVideoItem(item)) return <ViewerImage item={item} />;
  if (active) return <ViewerVideo item={item} />;
  return (
    <ViewerPhoto
      src={item.type === "server" ? (item.media.thumbnailUrl ?? undefined) : undefined}
      alt=""
      $visible
    />
  );
};

const ViewerImage = ({ item }: { item: GalleryItem }) => {
  const [localUrl] = useState(() =>
    item.type === "local" ? URL.createObjectURL(item.file) : null,
  );
  const [serverUrl, setServerUrl] = useState(() =>
    item.type === "local" || isPreparingPhoto(item)
      ? ""
      : (item.media.thumbnailUrl ?? item.media.displayUrl ?? ""),
  );
  const [isVisible, setIsVisible] = useState(true);
  const fileName = item.type === "local" ? item.file.name : item.media.fileName;

  useEffect(() => {
    return () => {
      if (localUrl !== null) URL.revokeObjectURL(localUrl);
    };
  }, [localUrl]);

  const isPreparing = isPreparingPhoto(item);
  // 준비 중이던 사진에 썸네일이 오면 큰 사진을 받는 동안 썸네일부터 보여 준다.
  const fallbackThumbnailUrl = item.type === "server" ? item.media.thumbnailUrl : null;

  useEffect(() => {
    if (item.type !== "server" || isPreparingPhoto(item)) return;

    const displayUrl = item.media.displayUrl;
    if (displayUrl === null) return;

    const display = new window.Image();
    display.onload = () => {
      setServerUrl(displayUrl);
      setIsVisible(true);
    };
    display.src = displayUrl;

    return () => {
      display.onload = null;
    };
  }, [item]);

  if (isPreparing) {
    return (
      <ViewerPreparing role="status">
        <ViewerPreparingSpinner aria-hidden="true" />
        사진을 준비하고 있어요
      </ViewerPreparing>
    );
  }

  return (
    <ViewerPhoto
      src={(localUrl ?? (serverUrl || fallbackThumbnailUrl)) || undefined}
      alt={fileName}
      draggable={false}
      $visible={isVisible}
      onLoad={() => setIsVisible(true)}
      onError={() => setIsVisible(false)}
    />
  );
};

const ViewerVideo = ({ item }: { item: GalleryItem }) => {
  const [localUrl] = useState(() =>
    item.type === "local" ? URL.createObjectURL(item.file) : null,
  );
  const source = item.type === "local" ? localUrl : item.media.displayUrl;
  const poster = item.type === "server" ? (item.media.thumbnailUrl ?? undefined) : undefined;

  useEffect(() => {
    return () => {
      if (localUrl !== null) URL.revokeObjectURL(localUrl);
    };
  }, [localUrl]);

  return (
    <ViewerVideoPlayer
      src={source ?? undefined}
      poster={poster}
      controls
      controlsList="nodownload noremoteplayback nofullscreen noplaybackrate"
      disablePictureInPicture
      disableRemotePlayback
      playsInline
    />
  );
};
