import React, { useMemo } from 'react';
import { FileText, Loader2, RefreshCw, X } from './Icon.jsx';
import { imageAttachmentSrc } from '../utils/attachments.js';
import { useAttachmentImageSrc } from '../hooks/useAttachmentImageSrc.js';
import {
  detectDuplicateBasenames,
  formatAttachmentTitle,
  formatSmartFileParts,
  resolveAttachmentLabelSource,
  shouldSplitFileExt,
} from '../utils/fileLabel.js';

function AttachmentFileLabel({
  fileParts,
  fallbackName,
  fullPathTitle,
  maxCols,
  as = 'div',
  baseClassName,
  splitClassName,
  plainClassName,
  parentClassName,
}) {
  const Tag = as;
  if (shouldSplitFileExt(fileParts, maxCols)) {
    return (
      <Tag title={fullPathTitle} className={`${baseClassName} ${splitClassName}`}>
        {fileParts.parentDir && <span className={`${parentClassName} shrink-0`}>{fileParts.parentDir}/</span>}
        <span className="truncate min-w-0">{fileParts.stem}</span>
        <span className="shrink-0">{fileParts.ext}</span>
      </Tag>
    );
  }
  return (
    <Tag title={fullPathTitle} className={`${baseClassName} ${plainClassName}`}>
      {fileParts.parentDir && <span className={parentClassName}>{fileParts.parentDir}/</span>}
      <span>{fileParts.basename || fallbackName}</span>
    </Tag>
  );
}

// r192:单张卡片。图片来源用 imageAttachmentSrc(预览优先;没有预览——大图、从待发列表取出的图、
// 编辑重发放回来的图——就按路径读原图),按路径读的来源经 useAttachmentImageSrc 加载(并发闸门 +
// 429 退避)。加载中 / 加载失败画成文件名卡片,不画破图;上传中、上传失败不读图,画法不变。
function PendingAttachmentCard({ attachment, duplicateBasenames, onRemove, onRetry, onPreview }) {
  const isImage = attachment?.kind === 'image' && attachment?.status !== 'failed';
  // 上传中只认现成预览(与原画法一致),不按路径读图;上传完成后才退回按路径读原图。
  const imageSrc = !isImage ? null
    : attachment?.status === 'uploading' ? (attachment?.preview || null)
    : imageAttachmentSrc(attachment);
  const { src: displaySrc } = useAttachmentImageSrc(imageSrc);
  if (!attachment) return null;
  const uploadedImage = isImage && !!displaySrc;
  const rawLabelPath = resolveAttachmentLabelSource(attachment);
  const fileParts = formatSmartFileParts(rawLabelPath, duplicateBasenames);
  const fullPathTitle = formatAttachmentTitle(attachment, fileParts);
  return (
    <div data-testid="attachment-item" className="relative group/att">
      {uploadedImage ? (
        <div
          onClick={() => onPreview?.(attachment, displaySrc)}
          title={fullPathTitle}
          className="h-16 w-16 rounded-lg border border-canvas-deep bg-canvas-warm shadow-panel overflow-hidden flex items-center justify-center cursor-zoom-in"
        >
          <img
            src={displaySrc}
            alt={fileParts.displayName || attachment?.name}
            className="w-full h-full object-contain"
          />
        </div>
      ) : (
        <div className={`h-16 w-40 rounded-lg border px-2 py-2 flex items-center gap-2 ${attachment?.status === 'failed' ? 'border-error/40 bg-error-subtle/40' : 'border-canvas-deep bg-canvas-warm shadow-panel'}`}>
          {attachment?.status === 'uploading'
            ? <Loader2 size={18} className="text-accent shrink-0 animate-spin" />
            : <FileText size={18} className={attachment?.status === 'failed' ? 'text-error shrink-0' : 'text-accent shrink-0'} />}
          <div className="min-w-0 flex-1">
            <AttachmentFileLabel
              fileParts={fileParts}
              fallbackName={attachment?.name}
              fullPathTitle={fullPathTitle}
              maxCols={16}
              as="div"
              baseClassName="text-[0.75rem] text-ink font-body"
              splitClassName="flex items-baseline min-w-0 overflow-hidden"
              plainClassName="truncate"
              parentClassName="text-ink-faint"
            />
            <div className={`text-[0.6875rem] font-body truncate ${attachment?.status === 'failed' ? 'text-error' : 'text-ink-faint'}`}>
              {attachment?.status === 'uploading' ? '上传中…'
                : attachment?.status === 'failed' ? (attachment?.error || '上传失败')
                : `${Math.ceil((attachment?.bytes || 0) / 1024)} KB`}
            </div>
          </div>
          {attachment?.status === 'failed' && onRetry && (
            <button type="button" onClick={() => onRetry(attachment)} title="重试上传"
              className="p-1 rounded text-error hover:bg-error/10 shrink-0">
              <RefreshCw size={12} />
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        data-testid="attachment-remove"
        onClick={() => onRemove?.(attachment)}
        className="cgui-hit-safe absolute -top-1.5 -right-1.5 w-5 h-5 rounded-full bg-canvas-deep text-ink-soft hover:bg-error hover:text-white flex items-center justify-center transition-colors opacity-100 md:opacity-0 md:group-hover/att:opacity-100"
        title="移除"
        aria-label={`移除附件 ${fileParts.displayName || attachment?.name || ''}`}
      >
        <X size={11} />
      </button>
      {uploadedImage && (
        <AttachmentFileLabel
          fileParts={fileParts}
          fallbackName={attachment?.name}
          fullPathTitle={fullPathTitle}
          maxCols={14}
          as="span"
          baseClassName="absolute bottom-0 left-0 right-0 text-[0.6875rem] text-white bg-black/60 px-1 py-px rounded-b-lg pointer-events-none"
          splitClassName="flex items-baseline justify-center overflow-hidden"
          plainClassName="block text-center truncate"
          parentClassName="opacity-80"
        />
      )}
    </div>
  );
}

export function PendingAttachmentList({ attachments, onRemove, onRetry, onPreview }) {
  const duplicateBasenames = useMemo(
    () => detectDuplicateBasenames(
      Array.isArray(attachments) ? attachments.map((a) => resolveAttachmentLabelSource(a)) : [],
    ),
    [attachments],
  );
  if (!Array.isArray(attachments) || attachments.length === 0) return null;
  const validAttachments = attachments.filter(Boolean);
  if (validAttachments.length === 0) return null;
  return (
    <div className="flex flex-wrap gap-2 mb-2 px-2">
      {validAttachments.map((attachment) => (
        <PendingAttachmentCard
          key={attachment?.id || attachment?.path || attachment?.name}
          attachment={attachment}
          duplicateBasenames={duplicateBasenames}
          onRemove={onRemove}
          onRetry={onRetry}
          onPreview={onPreview}
        />
      ))}
    </div>
  );
}
