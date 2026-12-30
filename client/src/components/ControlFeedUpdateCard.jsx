// r377: 总控推送公告条与分级更新提醒卡（security 常驻置顶 / major 非模态亮点卡 / minor 更新浮层徽标）。
// 安全约束：纯文本安全渲染（零 dangerouslySetInnerHTML）、全外链走 openExternalUrl、
// localBuild !== false 时保守隐藏公开包一键覆盖升级按钮、订阅 remoteAuth 双层 Fail-Closed。
import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ExternalLink,
  Info,
  ShieldAlert,
  Sparkles,
  X,
} from './Icon.jsx';
import { openExternalUrl } from '../utils/openExternal.js';
import { useStore } from '../stores/sessionStore.js';
import { useUpdateStore } from '../stores/updateStore.js';
import {
  isControlFeedRestricted,
  isSafeExternalHttpsUrl,
  mergeGuiUpdateWithFeed,
  useControlFeed,
} from '../hooks/useControlFeed.js';

export function ControlFeedAnnouncementBanner({
  announcement,
  isRestricted = true,
  onDismiss = null,
}) {
  const [busy, setBusy] = useState(false);

  if (!announcement) return null;

  const toneClass = announcement.level === 'critical'
    ? 'bg-error/10 border-error/35 text-ink'
    : announcement.level === 'warn'
      ? 'cg-tone-warn'
      : 'bg-canvas-warm border-canvas-deep text-ink';

  const iconNode = announcement.level === 'critical'
    ? <ShieldAlert size={15} className="shrink-0 text-error mt-0.5" />
    : announcement.level === 'warn'
      ? <AlertTriangle size={15} className="shrink-0 mt-0.5" />
      : <Info size={15} className="shrink-0 text-accent mt-0.5" />;

  const handleDismiss = async () => {
    if (isRestricted || busy || !onDismiss) return;
    setBusy(true);
    try {
      await onDismiss(`ann:${announcement.id}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      data-testid="control-feed-announcement"
      data-announcement-id={announcement.id}
      data-level={announcement.level}
      role={announcement.level === 'critical' ? 'alert' : 'status'}
      className={`shrink-0 mx-3 mt-2 rounded-lg border px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body space-y-1 ${toneClass}`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 min-w-0 flex-1">
          {iconNode}
          <span className="font-medium text-ink break-words">{announcement.title}</span>
        </div>
        {!isRestricted && (
          <button
            type="button"
            data-testid="control-feed-announcement-dismiss"
            disabled={busy}
            onClick={handleDismiss}
            aria-label="关闭公告"
            title="标记已读并关闭"
            className="shrink-0 w-6 h-6 rounded-control inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover disabled:opacity-50 transition-colors"
          >
            <X size={14} />
          </button>
        )}
      </div>
      <div className="pl-6 text-[length:var(--fs-meta)] leading-relaxed text-ink-soft whitespace-pre-line break-words">
        {announcement.body}
      </div>
      {!isRestricted && isSafeExternalHttpsUrl(announcement.url) && (
        <div className="pl-6 pt-0.5">
          <button
            type="button"
            data-testid="control-feed-announcement-link"
            onClick={() => {
              if (isSafeExternalHttpsUrl(announcement.url)) openExternalUrl(announcement.url);
            }}
            className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-accent underline bg-transparent border-0 p-0 cursor-pointer"
          >
            <span>查看详情</span>
            <ExternalLink size={12} className="shrink-0" />
          </button>
        </div>
      )}
    </div>
  );
}

export function ControlFeedUpdateCard({
  merged,
  isRestricted = true,
  onDismissRelease = null,
  onOpenUpdatePopover = null,
}) {
  const [dismissBusy, setDismissBusy] = useState(false);
  const [minorClosed, setMinorClosed] = useState(false);

  if (!merged || !merged.hasUpdate) return null;
  const safeReleaseUrl = isSafeExternalHttpsUrl(merged.releaseUrl) ? merged.releaseUrl : '';

  if (merged.showSecurityBanner) {
    return (
      <div
        data-testid="control-feed-security-banner"
        data-level="security"
        data-urgent={merged.isFeedUrgent ? 'true' : 'false'}
        data-target-version={merged.maxVersion || ''}
        role="alert"
        className="shrink-0 mx-3 mt-2 rounded-lg border border-error/45 bg-error/10 px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink space-y-1.5"
      >
        <div className="flex items-start justify-between gap-2 flex-wrap">
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <ShieldAlert size={16} className="shrink-0 text-error mt-0.5" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-error text-white text-[length:var(--fs-meta)] leading-[1.2] font-medium">
                  {merged.isFeedUrgent ? '紧急安全更新' : '安全更新'}
                </span>
                <span className="font-medium text-ink break-words">
                  {merged.title || `请尽快升级至 v${merged.maxVersion}`}
                </span>
                <span className="font-mono text-[length:var(--fs-meta)] leading-[1.2] text-error font-semibold">
                  v{merged.maxVersion}
                </span>
              </div>
              {merged.isFeedUrgent && merged.minSafeVersion && (
                <div
                  data-testid="control-feed-urgent-note"
                  className="text-[length:var(--fs-meta)] leading-[1.35] text-error font-medium"
                >
                  当前版本低于最低安全版本 v{merged.minSafeVersion}，建议立即完成升级。
                </div>
              )}
              {merged.versionCheckIsHigher && merged.feedVersion && (
                <div className="text-[length:var(--fs-meta)] leading-[1.35] text-ink-soft">
                  已检测到更新版本 v{merged.maxVersion}（高于安全公告版本 v{merged.feedVersion}），升级至 v{merged.maxVersion} 可一并包含安全修复。
                </div>
              )}
              {merged.summary && (
                <div className="text-[length:var(--fs-meta)] leading-relaxed text-ink-soft whitespace-pre-line break-words">
                  {merged.summary}
                </div>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {merged.canPublicOneClick && !isRestricted && onOpenUpdatePopover && (
              <button
                type="button"
                data-testid="control-feed-upgrade-btn"
                onClick={() => onOpenUpdatePopover('gui-update')}
                className="px-2.5 py-1 rounded-md bg-error text-white text-[length:var(--fs-meta)] leading-[1.2] font-medium hover:opacity-90 transition-opacity"
              >
                前往升级 v{merged.maxVersion}
              </button>
            )}
            {!isRestricted && safeReleaseUrl && (
              <button
                type="button"
                data-testid="control-feed-release-link"
                onClick={() => openExternalUrl(safeReleaseUrl)}
                className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-error/40 text-error hover:bg-error/10 text-[length:var(--fs-meta)] leading-[1.2] transition-colors"
              >
                <span>查看发布说明</span>
                <ExternalLink size={12} className="shrink-0" />
              </button>
            )}
          </div>
        </div>

        {merged.highlights.length > 0 && (
          <ul className="pl-6 list-disc space-y-0.5 text-[length:var(--fs-meta)] leading-[1.35] text-ink-soft">
            {merged.highlights.map((item, idx) => (
              <li key={idx} className="whitespace-pre-line break-words">{item}</li>
            ))}
          </ul>
        )}

        {!merged.canPublicOneClick && (
          <div
            data-testid="control-feed-local-build-hint"
            className="text-[length:var(--fs-meta)] leading-[1.3] text-ink-muted pl-6"
          >
            当前为本地定制构建或构建类型尚未确认，已隐藏公开安装包一键覆盖按钮；请查看发布说明后按本机方式升级。
          </div>
        )}
      </div>
    );
  }

  if (merged.showMajorCard) {
    const handleDismiss = async () => {
      if (isRestricted || dismissBusy || !onDismissRelease || !merged.releaseDismissKey) return;
      setDismissBusy(true);
      try {
        await onDismissRelease(merged.releaseDismissKey);
      } finally {
        setDismissBusy(false);
      }
    };

    return (
      <div
        data-testid="control-feed-major-card"
        data-level="major"
        data-target-version={merged.maxVersion || ''}
        role="status"
        className="shrink-0 mx-3 mt-2 rounded-lg border border-accent/40 bg-canvas-warm px-3 py-2.5 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink space-y-1.5"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <Sparkles size={15} className="shrink-0 text-accent mt-0.5" />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-accent/15 text-accent border border-accent/30 text-[length:var(--fs-meta)] leading-[1.2] font-medium">
                  重大更新
                </span>
                <span className="font-medium text-ink break-words">
                  {merged.title || `新版本 v${merged.maxVersion} 已发布`}
                </span>
                <span className="font-mono text-[length:var(--fs-meta)] leading-[1.2] text-accent">
                  v{merged.maxVersion}
                </span>
              </div>
              {merged.summary && (
                <div className="text-[length:var(--fs-meta)] leading-relaxed text-ink-soft whitespace-pre-line break-words">
                  {merged.summary}
                </div>
              )}
            </div>
          </div>

          {!isRestricted && (
            <button
              type="button"
              data-testid="control-feed-major-dismiss"
              disabled={dismissBusy}
              onClick={handleDismiss}
              aria-label="忽略此版本提醒"
              title="不再提醒此版本"
              className="shrink-0 w-6 h-6 rounded-control inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover disabled:opacity-50 transition-colors"
            >
              <X size={14} />
            </button>
          )}
        </div>

        {merged.highlights.length > 0 && (
          <ul className="pl-6 list-disc space-y-0.5 text-[length:var(--fs-meta)] leading-[1.35] text-ink-soft">
            {merged.highlights.map((item, idx) => (
              <li key={idx} className="whitespace-pre-line break-words">{item}</li>
            ))}
          </ul>
        )}

        <div className="pl-6 flex items-center gap-2.5 flex-wrap pt-0.5">
          {merged.canPublicOneClick && !isRestricted && onOpenUpdatePopover && (
            <button
              type="button"
              data-testid="control-feed-upgrade-btn"
              onClick={() => onOpenUpdatePopover('gui-update')}
              className="px-2.5 py-1 rounded-md bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] font-medium hover:bg-accent/90 transition-colors"
            >
              前往更新
            </button>
          )}
          {!isRestricted && safeReleaseUrl && (
            <button
              type="button"
              data-testid="control-feed-release-link"
              onClick={() => openExternalUrl(safeReleaseUrl)}
              className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-accent underline bg-transparent border-0 p-0 cursor-pointer"
            >
              <span>查看发布说明</span>
              <ExternalLink size={12} className="shrink-0" />
            </button>
          )}
          {!merged.canPublicOneClick && (
            <span
              data-testid="control-feed-local-build-hint"
              className="text-[length:var(--fs-meta)] leading-[1.3] text-ink-faint"
            >
              本机构建或构建类型未知，已隐藏公开包一键覆盖升级按钮。
            </span>
          )}
        </div>
      </div>
    );
  }

  if (merged.showMinorHint && !minorClosed) {
    const minorVer = merged.feedVersion || merged.maxVersion;
    return (
      <div
        data-testid="control-feed-minor-banner"
        data-level="minor"
        data-target-version={minorVer || ''}
        role="status"
        className="shrink-0 mx-3 mt-2 rounded-lg border border-canvas-deep bg-canvas-warm px-3 py-2 text-[length:var(--fs-ui)] leading-[var(--lh-ui)] font-body text-ink flex items-center justify-between gap-2 flex-wrap"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
          <Info size={14} className="shrink-0 text-accent" />
          <span className="inline-flex items-center px-1.5 py-0.5 rounded border border-canvas-deep bg-canvas text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted">
            常规更新
          </span>
          <span className="font-medium text-ink break-words">
            {merged.title || `新版本 v${minorVer} 可用`}
          </span>
          {minorVer && (
            <span className="font-mono text-[length:var(--fs-meta)] leading-[1.2] text-ink-muted">
              v{minorVer}
            </span>
          )}
          {merged.summary && (
            <span className="text-[length:var(--fs-meta)] leading-[1.3] text-ink-soft truncate max-w-full">
              {merged.summary}
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {merged.canPublicOneClick && !isRestricted && onOpenUpdatePopover && (
            <button
              type="button"
              data-testid="control-feed-upgrade-btn"
              onClick={() => onOpenUpdatePopover('gui-update')}
              className="px-2 py-0.5 rounded-md bg-accent text-on-accent text-[length:var(--fs-meta)] leading-[1.2] font-medium hover:bg-accent/90 transition-colors"
            >
              前往更新
            </button>
          )}
          {!isRestricted && safeReleaseUrl && (
            <button
              type="button"
              data-testid="control-feed-release-link"
              onClick={() => openExternalUrl(safeReleaseUrl)}
              className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-accent underline bg-transparent border-0 p-0 cursor-pointer"
            >
              <span>查看说明</span>
              <ExternalLink size={12} className="shrink-0" />
            </button>
          )}
          <button
            type="button"
            data-testid="control-feed-minor-dismiss"
            onClick={() => setMinorClosed(true)}
            aria-label="稍后提醒"
            title="稍后提醒"
            className="w-6 h-6 rounded-control inline-flex items-center justify-center text-ink-muted hover:text-ink cg-hover transition-colors"
          >
            <X size={14} />
          </button>
        </div>
      </div>
    );
  }

  return null;
}

/** 供侧栏更新浮层 GuiUpdateCard 叠加展示推送分级徽标与亮点。 */
export function ControlFeedReleaseBadgeBlock({ merged, isRestricted = true }) {
  if (!merged || !merged.hasUpdate || !merged.feedVersion) return null;
  const safeReleaseUrl = isSafeExternalHttpsUrl(merged.releaseUrl) ? merged.releaseUrl : '';

  const badgeText = merged.effectiveLevel === 'security'
    ? (merged.isFeedUrgent ? '紧急安全更新' : '安全更新')
    : merged.effectiveLevel === 'major'
      ? '重大更新'
      : '常规更新';

  const badgeClass = merged.effectiveLevel === 'security'
    ? 'bg-error/15 text-error border-error/40'
    : merged.effectiveLevel === 'major'
      ? 'bg-accent/15 text-accent border-accent/35'
      : 'bg-canvas text-ink-muted border-canvas-deep';

  return (
    <div
      data-testid="control-feed-popover-release"
      data-level={merged.effectiveLevel || 'minor'}
      className="rounded-md border border-canvas-deep bg-canvas p-2 space-y-1.5"
    >
      <div className="flex items-center gap-1.5 flex-wrap">
        <span className={`inline-flex items-center px-1.5 py-0.5 rounded border text-[length:var(--fs-meta)] leading-[1.2] font-medium ${badgeClass}`}>
          {badgeText}
        </span>
        {merged.maxVersion && (
          <span className="font-mono text-[length:var(--fs-meta)] leading-[1.2] text-ink">
            目标版本 v{merged.maxVersion}
          </span>
        )}
      </div>
      {merged.isFeedUrgent && merged.minSafeVersion && (
        <div className="text-[length:var(--fs-meta)] leading-[1.3] text-error font-medium">
          当前版本低于最低安全版本 v{merged.minSafeVersion}，请尽快升级。
        </div>
      )}
      {merged.summary && (
        <div className="text-[length:var(--fs-meta)] leading-relaxed text-ink-soft whitespace-pre-line break-words">
          {merged.summary}
        </div>
      )}
      {merged.highlights.length > 0 && (
        <ul className="pl-4 list-disc space-y-0.5 text-[length:var(--fs-meta)] leading-[1.3] text-ink-soft">
          {merged.highlights.map((h, i) => (
            <li key={i} className="whitespace-pre-line break-words">{h}</li>
          ))}
        </ul>
      )}
      {!isRestricted && safeReleaseUrl && (
        <button
          type="button"
          onClick={() => openExternalUrl(safeReleaseUrl)}
          className="inline-flex items-center gap-1 text-[length:var(--fs-meta)] leading-[1.2] text-accent underline bg-transparent border-0 p-0 cursor-pointer"
        >
          <span>查看推送发布说明</span>
          <ExternalLink size={12} className="shrink-0" />
        </button>
      )}
    </div>
  );
}

/** 挂于主区顶栏下方（桌面与移动端共用），承载常驻安全更新横幅、重大更新非模态卡片与单条最高优先级公告。 */
export function ControlFeedTopBanners({
  updateNotice = null,
  onOpenUpdatePopover = null,
}) {
  const { feed, dismiss } = useControlFeed();
  const guiInfo = useUpdateStore((s) => s.guiInfo);
  const remoteAuth = useStore((s) => s.remoteAuth);
  const isRestricted = isControlFeedRestricted(remoteAuth);

  const merged = useMemo(
    () => mergeGuiUpdateWithFeed({
      guiInfo,
      updateNotice,
      feedRelease: feed?.release || null,
      dismissedReleases: feed?.dismissed?.release || [],
    }),
    [guiInfo, updateNotice, feed],
  );

  const announcement = feed?.announcement || null;
  if (!merged.showSecurityBanner && !merged.showMajorCard && !merged.showMinorHint && !announcement) {
    return null;
  }

  return (
    <div data-testid="control-feed-top-banners" className="shrink-0 flex flex-col">
      <ControlFeedUpdateCard
        merged={merged}
        isRestricted={isRestricted}
        onDismissRelease={dismiss}
        onOpenUpdatePopover={onOpenUpdatePopover}
      />
      <ControlFeedAnnouncementBanner
        announcement={announcement}
        isRestricted={isRestricted}
        onDismiss={dismiss}
      />
    </div>
  );
}

export default ControlFeedUpdateCard;
