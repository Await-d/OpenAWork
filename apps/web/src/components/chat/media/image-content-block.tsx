import { useState } from 'react';
import { ImageZoomTrigger } from '../../common/display/ImageZoomTrigger.js';
import { ImageLightbox } from '../image/image-lightbox.js';
import { MediaCardStatus } from './media-card-status.js';
import { useMediaArtifact } from './use-media-artifact.js';
import './image-content-block.css';

/**
 * 消息中的图片内容块渲染（与 `AudioContentBlock` / `VideoContentBlock` 同层）。
 *
 * 接收 `artifactId` 时走 `useMediaArtifact` 异步加载（内容型产物，`GET /artifacts/:id`），
 * 也接受直接给出的 `imageUrl`（data URL / http(s)）。点击图片打开统一灯箱。
 *
 * 此前 `convert_media` 只渲染音频 / 视频两个分支，图片输出（png / jpg / webp / gif）
 * 没有任何展示，转换完只能看到一张「10 个字段」的 JSON 字段表。
 */
export function ImageContentBlock({
  artifactId,
  imageUrl,
  fileName,
  mimeType,
  width,
  height,
}: {
  artifactId?: string;
  imageUrl?: string;
  fileName?: string;
  mimeType?: string;
  width?: number;
  height?: number;
}) {
  const {
    mediaSrc,
    loading,
    error,
    fileName: loadedFileName,
    retry,
  } = useMediaArtifact(artifactId);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const src = imageUrl ?? mediaSrc;
  const displayName = fileName ?? loadedFileName;

  if (loading) {
    return <MediaCardStatus fileName={displayName} kind="pending" />;
  }

  if (error) {
    return <MediaCardStatus fileName={displayName} kind="error" detail={error} onRetry={retry} />;
  }

  if (!src) {
    return null;
  }

  const sizeLabel = width && height ? `${width} × ${height}` : undefined;

  return (
    <div className="image-content-block" data-mime-type={mimeType}>
      <ImageZoomTrigger
        src={src}
        alt={displayName}
        label={`放大查看图片：${displayName}`}
        style={{ maxWidth: '100%' }}
        imageStyle={{
          maxWidth: '100%',
          maxHeight: 420,
          objectFit: 'contain',
          borderRadius: 8,
        }}
        onOpen={() => setLightboxOpen(true)}
      />
      {sizeLabel ? <span className="image-content-block__size">{sizeLabel}</span> : null}
      <ImageLightbox
        open={lightboxOpen}
        src={src}
        alt={displayName}
        caption={displayName}
        fileName={displayName}
        onClose={() => setLightboxOpen(false)}
      />
    </div>
  );
}
