import { ChannelId, ChannelUsageResult } from '../types/usage';
import { formatPercent } from '../utils/format';
import {
  BitmapFont,
  drawBitmapText,
  measureBitmapText,
} from './bitmapFont';
import { encodeBwrPlanes, quantizeBwrRgba } from './encoder';
import {
  buildEpdDashboardModel,
  computeContentFingerprint,
  EpdChannelItem,
  EpdDashboardModel,
  EpdMetricItem,
  planOverviewRows,
  selectFocusChannel,
} from './layoutModel';
import { EPD_HEIGHT, EPD_WIDTH, EpdLayoutMode } from './types';

const COLOR_WHITE = '#FFFFFF';
const COLOR_BLACK = '#000000';
const COLOR_RED = '#FF0000';

const CJK_FONT = '"Hiragino Sans GB", "STHeiti Medium", "PingFang SC", "Microsoft YaHei", sans-serif';
const LATIN_FONT = '"Helvetica Neue", Arial, sans-serif';
const CJK_REGEX = /[\u3000-\u9fff\uf900-\ufaff]/;

const MARGIN_X = 8;
const CONTENT_W = EPD_WIDTH - MARGIN_X * 2;
const BODY_TOP = 30;
const BODY_BOTTOM = 294;
const BODY_H = BODY_BOTTOM - BODY_TOP;
const ROW_GAP = 6;
const COL_GAP = 8;

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface EpdRenderOptions {
  layoutMode: EpdLayoutMode;
  focusChannelId: ChannelId | 'auto';
  updatedAt?: number;
  bitmapFont?: BitmapFont | null;
}

export interface EpdRenderOutput {
  black: Uint8Array;
  red: Uint8Array;
  model: EpdDashboardModel;
  fingerprint: string;
}

type FontWeight = 500 | 600 | 700;

interface UiTextOptions {
  size: number;
  color?: string;
  weight?: FontWeight;
  align?: 'left' | 'right' | 'center';
  maxWidth?: number;
  preferVector?: boolean;
  bitmapOffsetY?: number;
}

function setVectorFont(
  ctx: CanvasRenderingContext2D,
  size: number,
  text: string,
  weight: FontWeight = 500,
): void {
  const hasCjk = CJK_REGEX.test(text);
  // Vector fallback uses 600 weight for CJK so thin strokes do not break after thresholding.
  const finalWeight = hasCjk ? 600 : weight;
  const family = hasCjk ? CJK_FONT : LATIN_FONT;
  ctx.font = `${finalWeight} ${size}px ${family}`;
}

function fitVectorText(ctx: CanvasRenderingContext2D, raw: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (ctx.measureText(raw).width <= maxWidth) return raw;
  let end = raw.length;
  while (end > 0 && ctx.measureText(`${raw.slice(0, end)}…`).width > maxWidth) {
    end--;
  }
  return end > 0 ? `${raw.slice(0, end)}…` : '…';
}

function shouldUseBitmap(
  bitmapFont: BitmapFont | null | undefined,
  text: string,
  preferVector = false,
): bitmapFont is BitmapFont {
  if (!bitmapFont) return false;
  if (CJK_REGEX.test(text)) return true;
  return !preferVector;
}

function measureUiTextWidth(
  ctx: CanvasRenderingContext2D,
  bitmapFont: BitmapFont | null | undefined,
  text: string,
  size: number,
  weight: FontWeight = 500,
  preferVector = false,
): number {
  if (shouldUseBitmap(bitmapFont, text, preferVector)) {
    return measureBitmapText(bitmapFont, text);
  }
  setVectorFont(ctx, size, text, weight);
  return ctx.measureText(text).width;
}

function drawFallbackChar(
  ctx: CanvasRenderingContext2D,
  ch: string,
  cx: number,
  topY: number,
  color: string,
  fallbackSize: number,
): number {
  setVectorFont(ctx, fallbackSize, ch, 600);
  ctx.fillStyle = color;
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillText(ch, cx, topY + 1);
  return Math.max(8, Math.round(ctx.measureText(ch).width));
}

function drawUiText(
  ctx: CanvasRenderingContext2D,
  bitmapFont: BitmapFont | null | undefined,
  text: string,
  x: number,
  y: number,
  options: UiTextOptions,
): number {
  const {
    size,
    color = COLOR_BLACK,
    weight = 500,
    align = 'left',
    maxWidth,
    preferVector = false,
    bitmapOffsetY = 0,
  } = options;

  if (shouldUseBitmap(bitmapFont, text, preferVector)) {
    return drawBitmapText(ctx, bitmapFont, text, x, y + bitmapOffsetY, {
      color,
      align,
      maxWidth,
      onMissingChar: (targetCtx, ch, cx, topY, fill) =>
        drawFallbackChar(targetCtx, ch, cx, topY, fill, 14),
    });
  }

  setVectorFont(ctx, size, text, weight);
  ctx.fillStyle = color;
  ctx.textBaseline = 'top';
  ctx.textAlign = align;
  const rendered = maxWidth !== undefined ? fitVectorText(ctx, text, maxWidth) : text;
  ctx.fillText(rendered, Math.round(x), Math.round(y));
  return ctx.measureText(rendered).width;
}

function drawSharpBorder(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  color: string,
): void {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, thickness);
  ctx.fillRect(x, y + h - thickness, w, thickness);
  ctx.fillRect(x, y, thickness, h);
  ctx.fillRect(x + w - thickness, y, thickness, h);
}

function drawDashedLine(ctx: CanvasRenderingContext2D, x: number, y: number, w: number): void {
  ctx.fillStyle = COLOR_BLACK;
  for (let dx = x; dx < x + w - 1; dx += 6) {
    ctx.fillRect(dx, y, 2, 1);
  }
}

function drawProgressBar(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  percent: number,
  alert: boolean,
  showTicks = false,
): void {
  ctx.fillStyle = COLOR_WHITE;
  ctx.fillRect(x, y, w, h);
  drawSharpBorder(ctx, x, y, w, h, 1, COLOR_BLACK);

  const innerW = Math.max(0, w - 2);
  const innerH = Math.max(0, h - 2);
  const clamped = Math.min(100, Math.max(0, percent));
  const fillW = clamped > 0 ? Math.max(2, Math.round((clamped / 100) * innerW)) : 0;

  if (fillW > 0 && innerH > 0) {
    ctx.fillStyle = alert ? COLOR_RED : COLOR_BLACK;
    ctx.fillRect(x + 1, y + 1, Math.min(innerW, fillW), innerH);
  }

  if (showTicks && innerW >= 72 && innerH >= 6) {
    for (const ratio of [0.25, 0.5, 0.75]) {
      const tx = x + 1 + Math.round(innerW * ratio);
      const insideFill = tx < x + 1 + fillW;
      ctx.fillStyle = insideFill ? COLOR_WHITE : COLOR_BLACK;
      ctx.fillRect(tx, y + 1, 1, Math.max(2, Math.floor(innerH / 2)));
    }
  }
}

function wrapUiLines(
  ctx: CanvasRenderingContext2D,
  bitmapFont: BitmapFont | null | undefined,
  text: string,
  size: number,
  maxWidth: number,
  maxLines: number,
): string[] {
  const lines: string[] = [];
  let current = '';

  const measure = (value: string) =>
    measureUiTextWidth(ctx, bitmapFont, value, size, 500, false);

  const fit = (value: string) => {
    if (measure(value) <= maxWidth) return value;
    let end = value.length;
    while (end > 0 && measure(`${value.slice(0, end)}…`) > maxWidth) {
      end--;
    }
    return end > 0 ? `${value.slice(0, end)}…` : '…';
  };

  for (const ch of text) {
    if (ch === '\n') {
      lines.push(current);
      current = '';
      if (lines.length === maxLines) break;
      continue;
    }
    const next = current + ch;
    if (measure(next) > maxWidth && current.length > 0) {
      lines.push(current);
      current = ch;
      if (lines.length === maxLines) {
        lines[maxLines - 1] = fit(`${lines[maxLines - 1]}…`);
        return lines;
      }
    } else {
      current = next;
    }
  }

  if (current && lines.length < maxLines) {
    lines.push(current);
  } else if (current && lines.length === maxLines) {
    lines[maxLines - 1] = fit(`${lines[maxLines - 1]}…`);
  }

  return lines.slice(0, maxLines);
}

function formatHeaderStamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return '--/-- --:--';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${month}/${day} ${hour}:${minute}`;
}

function allocateRowHeights(weights: number[], totalH: number, gap: number): number[] {
  if (weights.length === 0) return [];
  if (weights.length === 1) return [totalH];

  const avail = totalH - gap * (weights.length - 1);
  const minH = weights.length >= 3 ? 52 : 56;
  const totalWeight = weights.reduce((sum, w) => sum + Math.max(1, w), 0);

  const heights = weights.map((w) =>
    Math.max(minH, Math.floor((Math.max(1, w) / totalWeight) * avail)),
  );

  let diff = avail - heights.reduce((sum, h) => sum + h, 0);
  if (diff > 0) {
    let maxIdx = 0;
    for (let i = 1; i < weights.length; i++) {
      if (weights[i] > weights[maxIdx]) maxIdx = i;
    }
    heights[maxIdx] += diff;
  } else if (diff < 0) {
    let safety = 0;
    while (diff < 0 && safety < 200) {
      safety++;
      let donorIdx = -1;
      for (let i = 0; i < heights.length; i++) {
        if (heights[i] > minH && (donorIdx === -1 || heights[i] > heights[donorIdx])) {
          donorIdx = i;
        }
      }
      if (donorIdx === -1) break;
      heights[donorIdx]--;
      diff++;
    }
  }

  return heights;
}

function drawHeader(
  ctx: CanvasRenderingContext2D,
  model: EpdDashboardModel,
  updatedAt: number,
  bitmapFont: BitmapFont | null | undefined,
): void {
  drawUiText(ctx, bitmapFont, 'Token 用量', MARGIN_X, 4, {
    size: 16,
    color: COLOR_BLACK,
    weight: 600,
  });

  const stampText = `更新 ${formatHeaderStamp(updatedAt)}`;
  const stampW = drawUiText(ctx, bitmapFont, stampText, EPD_WIDTH - MARGIN_X, 5, {
    size: 13,
    color: COLOR_BLACK,
    weight: 500,
    align: 'right',
  });

  if (model.hasAlert && model.peakPercent !== undefined) {
    const alertText = `告警 ${formatPercent(model.peakPercent)}`;
    drawUiText(ctx, bitmapFont, alertText, EPD_WIDTH - MARGIN_X - stampW - 10, 5, {
      size: 13,
      color: COLOR_RED,
      weight: 600,
      align: 'right',
    });
  }

  ctx.fillStyle = COLOR_BLACK;
  ctx.fillRect(MARGIN_X, 24, CONTENT_W, 2);
}

function drawCardTitleBar(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  bitmapFont: BitmapFont | null | undefined,
  options?: { rightText?: string; divider?: boolean; compact?: boolean },
): number {
  const padX = 7;
  const compact = options?.compact ?? false;
  const headerY = box.y + (compact ? 5 : 6);
  const titleHasCjk = CJK_REGEX.test(channel.title);
  const accentH = compact ? 13 : 14;

  ctx.fillStyle = channel.hasAlert ? COLOR_RED : COLOR_BLACK;
  ctx.fillRect(box.x + padX, headerY + 1, 4, accentH);

  let rightW = 0;
  if (options?.rightText) {
    const rightHasCjk = CJK_REGEX.test(options.rightText);
    rightW =
      drawUiText(ctx, bitmapFont, options.rightText, box.x + box.w - padX, headerY + (rightHasCjk ? -1 : 1), {
        size: 12,
        color: channel.hasAlert ? COLOR_RED : COLOR_BLACK,
        weight: 700,
        align: 'right',
        preferVector: !rightHasCjk,
      }) + 6;
  }

  drawUiText(
    ctx,
    bitmapFont,
    channel.title,
    box.x + padX + 8,
    headerY + (titleHasCjk ? -1 : 1),
    {
      size: compact ? 13 : 14,
      color: COLOR_BLACK,
      weight: 700,
      preferVector: !titleHasCjk,
      maxWidth: box.w - padX * 2 - 10 - rightW,
    },
  );

  const nextY = box.y + (compact ? 22 : 24);
  if (options?.divider) {
    ctx.fillStyle = COLOR_BLACK;
    ctx.fillRect(box.x, nextY, box.w, 1);
    return nextY + 2;
  }
  return nextY;
}

function drawErrorCardBody(
  ctx: CanvasRenderingContext2D,
  box: Box,
  bodyY: number,
  channel: EpdChannelItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const padX = 7;
  const contentW = box.w - padX * 2;
  const badgeColor = channel.status === 'error' ? COLOR_RED : COLOR_BLACK;
  const badgeH = 20;
  const badgeTextW = measureUiTextWidth(ctx, bitmapFont, channel.statusTitle, 13, 500);
  const badgeW = Math.min(contentW, Math.ceil(badgeTextW) + 12);

  drawSharpBorder(ctx, box.x + padX, bodyY + 4, badgeW, badgeH, 1, badgeColor);
  drawUiText(ctx, bitmapFont, channel.statusTitle, box.x + padX + 6, bodyY + 6, {
    size: 13,
    color: badgeColor,
    weight: 500,
    maxWidth: contentW - 12,
  });

  const availLines = Math.floor((box.y + box.h - (bodyY + 28)) / 18);
  if (channel.errorSummary && availLines >= 1) {
    const lines = wrapUiLines(ctx, bitmapFont, channel.errorSummary, 13, contentW, Math.min(3, availLines));
    lines.forEach((line, idx) => {
      drawUiText(ctx, bitmapFont, line, box.x + padX, bodyY + 28 + idx * 18, {
        size: 13,
        color: COLOR_BLACK,
        weight: 500,
        maxWidth: contentW,
      });
    });
  }
}

function drawCompactSingleMetricCard(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  metric: EpdMetricItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const padX = 7;
  const contentW = box.w - padX * 2;
  const pctColor = metric.alert ? COLOR_RED : COLOR_BLACK;

  const pctW =
    drawUiText(ctx, bitmapFont, metric.percentText, box.x + box.w - padX, box.y + 6, {
      size: 18,
      color: pctColor,
      weight: 700,
      align: 'right',
      preferVector: true,
    }) + 6;

  const titleHasCjk = CJK_REGEX.test(channel.title);
  ctx.fillStyle = channel.hasAlert ? COLOR_RED : COLOR_BLACK;
  ctx.fillRect(box.x + padX, box.y + 7, 4, 14);
  drawUiText(
    ctx,
    bitmapFont,
    channel.title,
    box.x + padX + 8,
    box.y + (titleHasCjk ? 5 : 8),
    {
      size: 14,
      color: COLOR_BLACK,
      weight: 700,
      preferVector: !titleHasCjk,
      maxWidth: contentW - 10 - pctW,
    },
  );

  const barY = Math.round(box.y + Math.min(32, Math.max(27, box.h * 0.4)));
  const barH = box.h >= 66 ? 10 : 8;
  drawProgressBar(ctx, box.x + padX, barY, contentW, barH, metric.usedPercent, metric.alert, true);

  const footerY = Math.min(box.y + box.h - 17, barY + barH + 6);
  const hasDistinctDetail =
    Boolean(metric.detailText) &&
    metric.detailText !== metric.label &&
    metric.detailText !== metric.statusBadge;

  let rightMeta: string | undefined;
  if (channel.channelId === 'tencent-token') {
    rightMeta = metric.remainingText;
  } else if (metric.compactCountdown) {
    rightMeta = metric.compactCountdown;
  } else if (metric.detailText && metric.detailText !== metric.label) {
    rightMeta = metric.detailText;
  }

  let rightMetaW = 0;
  if (rightMeta) {
    rightMetaW =
      drawUiText(ctx, bitmapFont, rightMeta, box.x + box.w - padX, footerY, {
        size: 13,
        color: COLOR_BLACK,
        weight: 500,
        align: 'right',
      }) + 6;
  }

  let leftMeta =
    channel.channelId === 'tencent-token'
      ? metric.dailyBadge || metric.label
      : metric.label;

  if (channel.channelId !== 'tencent-token' && metric.compactCountdown && hasDistinctDetail) {
    const combined = `${metric.label} ${metric.detailText}`;
    const combinedW = measureUiTextWidth(ctx, bitmapFont, combined, 13, 500);
    if (combinedW <= contentW - rightMetaW) {
      leftMeta = combined;
    }
  }

  drawUiText(ctx, bitmapFont, leftMeta, box.x + padX, footerY, {
    size: 13,
    color: COLOR_BLACK,
    weight: 500,
    maxWidth: contentW - rightMetaW,
  });
}

function drawWideSingleMetricCard(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  metric: EpdMetricItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const padX = 10;
  const contentW = box.w - padX * 2;
  const pctColor = metric.alert ? COLOR_RED : COLOR_BLACK;

  if (box.h < 88) {
    const pctW =
      drawUiText(ctx, bitmapFont, metric.percentText, box.x + box.w - padX, box.y + 5, {
        size: 20,
        color: pctColor,
        weight: 700,
        align: 'right',
        preferVector: true,
      }) + 10;

    const titleHasCjk = CJK_REGEX.test(channel.title);
    ctx.fillStyle = channel.hasAlert ? COLOR_RED : COLOR_BLACK;
    ctx.fillRect(box.x + padX, box.y + 8, 4, 14);
    const titleW = drawUiText(
      ctx,
      bitmapFont,
      channel.title,
      box.x + padX + 9,
      box.y + (titleHasCjk ? 6 : 8),
      {
        size: 15,
        color: COLOR_BLACK,
        weight: 700,
        preferVector: !titleHasCjk,
      },
    );

    const inlineMeta = [
      channel.channelId === 'tencent-token' ? metric.detailText : metric.label,
      metric.compactCountdown,
    ]
      .filter((v): v is string => Boolean(v))
      .join(' · ');

    if (inlineMeta) {
      drawUiText(ctx, bitmapFont, inlineMeta, box.x + padX + 18 + titleW, box.y + 6, {
        size: 13,
        color: COLOR_BLACK,
        weight: 500,
        maxWidth: contentW - 20 - titleW - pctW,
      });
    }

    drawProgressBar(
      ctx,
      box.x + padX,
      box.y + Math.min(box.h - 17, 33),
      contentW,
      11,
      metric.usedPercent,
      metric.alert,
      true,
    );
    return;
  }

  const bodyY = drawCardTitleBar(ctx, box, channel, bitmapFont, {
    rightText: channel.tierBadge || (channel.hasAlert ? '告警' : undefined),
    divider: true,
  });

  const bigSize = box.h >= 140 ? 38 : 30;
  drawUiText(ctx, bitmapFont, metric.percentText, box.x + padX, bodyY + 8, {
    size: bigSize,
    color: pctColor,
    weight: 700,
    preferVector: true,
  });

  drawUiText(ctx, bitmapFont, metric.label, box.x + box.w - padX, bodyY + 8, {
    size: 14,
    color: COLOR_BLACK,
    weight: 600,
    align: 'right',
    maxWidth: contentW * 0.52,
  });

  if (metric.detailText) {
    drawUiText(ctx, bitmapFont, metric.detailText, box.x + box.w - padX, bodyY + 28, {
      size: 13,
      color: COLOR_BLACK,
      weight: 500,
      align: 'right',
      maxWidth: contentW * 0.58,
    });
  }

  const barY = bodyY + (box.h >= 140 ? 60 : 50);
  drawProgressBar(ctx, box.x + padX, barY, contentW, 14, metric.usedPercent, metric.alert, true);

  if (metric.compactCountdown && barY + 34 <= box.y + box.h) {
    drawUiText(ctx, bitmapFont, `重置 ${metric.compactCountdown}`, box.x + padX, barY + 20, {
      size: 13,
      color: COLOR_BLACK,
      weight: 500,
      maxWidth: contentW,
    });
  }
}

function drawInlineMetricBlock(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  metric: EpdMetricItem,
  bitmapFont: BitmapFont | null | undefined,
  options?: { barH?: number; pctSize?: number; showDetailBelow?: boolean },
): void {
  const barH = options?.barH ?? 8;
  const pctSize = options?.pctSize ?? 14;
  const pctColor = metric.alert ? COLOR_RED : COLOR_BLACK;

  const pctW =
    drawUiText(ctx, bitmapFont, metric.percentText, x + w, y + 2, {
      size: pctSize,
      color: pctColor,
      weight: 700,
      align: 'right',
      preferVector: true,
    }) + 6;

  const labelW =
    drawUiText(ctx, bitmapFont, metric.label, x, y, {
      size: 13,
      color: COLOR_BLACK,
      weight: 600,
      maxWidth: Math.max(28, w - pctW),
    }) + 6;

  const subMeta = metric.compactCountdown || metric.detailText;
  if (subMeta && w - labelW - pctW >= 30) {
    drawUiText(ctx, bitmapFont, subMeta, x + w - pctW, y, {
      size: 13,
      color: COLOR_BLACK,
      weight: 500,
      align: 'right',
      maxWidth: w - labelW - pctW,
    });
  }

  const barY = y + (bitmapFont ? 18 : 17);
  drawProgressBar(ctx, x, barY, w, barH, metric.usedPercent, metric.alert, w >= 120 && barH >= 7);

  if (options?.showDetailBelow && metric.detailText && metric.detailText !== subMeta) {
    drawUiText(ctx, bitmapFont, metric.detailText, x, barY + barH + 4, {
      size: 13,
      color: COLOR_BLACK,
      weight: 500,
      maxWidth: w,
    });
  }
}

function drawWideDualMetricCard(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const bodyY = drawCardTitleBar(ctx, box, channel, bitmapFont, {
    rightText: channel.tierBadge || (channel.hasAlert ? '告警' : undefined),
    divider: box.h >= 78,
    compact: box.h < 68,
  });

  const padX = 8;
  const innerGap = 16;
  const colW = Math.floor((box.w - padX * 2 - innerGap) / 2);
  const availH = box.y + box.h - bodyY;
  const topOffset = availH >= 48 ? Math.floor((availH - 34) / 2) : 2;
  const barH = availH >= 48 ? 9 : 8;
  const showDetailBelow = availH >= 58;

  const midX = box.x + Math.floor(box.w / 2);
  ctx.fillStyle = COLOR_BLACK;
  ctx.fillRect(midX, bodyY + 2, 1, Math.max(18, availH - 7));

  channel.metrics.slice(0, 2).forEach((metric, idx) => {
    const colX = box.x + padX + idx * (colW + innerGap);
    drawInlineMetricBlock(ctx, colX, bodyY + topOffset, colW, metric, bitmapFont, {
      barH,
      pctSize: 14,
      showDetailBelow,
    });
  });
}

function groupChannelMetrics(
  metrics: EpdMetricItem[],
): Array<{ groupName?: string; items: EpdMetricItem[] }> {
  const groups: Array<{ groupName?: string; items: EpdMetricItem[] }> = [];
  const indexMap = new Map<string, number>();

  for (const metric of metrics) {
    const key = metric.groupName ?? '__ungrouped__';
    const existing = indexMap.get(key);
    if (existing !== undefined) {
      groups[existing].items.push(metric);
    } else {
      indexMap.set(key, groups.length);
      groups.push({ groupName: metric.groupName, items: [metric] });
    }
  }
  return groups;
}

function drawWideMultiMetricCard(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const groups = groupChannelMetrics(channel.metrics);
  const hasNamedGroups = groups.some((g) => Boolean(g.groupName));

  if (hasNamedGroups) {
    const maxGroups = box.h >= 134 ? 3 : 2;
    const shownGroups = groups.slice(0, maxGroups);
    const hiddenGroups = groups.length - shownGroups.length;
    const rightText =
      hiddenGroups > 0
        ? `+${hiddenGroups} 组`
        : channel.tierBadge || (channel.hasAlert ? '告警' : undefined);

    const bodyY = drawCardTitleBar(ctx, box, channel, bitmapFont, {
      rightText,
      divider: true,
    });

    const padX = 8;
    const innerW = box.w - padX * 2;
    const bodyH = box.y + box.h - bodyY - 2;
    const groupH = Math.floor(bodyH / shownGroups.length);
    const colGap = 16;
    const colW = Math.floor((innerW - colGap) / 2);

    shownGroups.forEach((group, gIdx) => {
      const gy = bodyY + gIdx * groupH;
      const isTight = groupH < 41;
      const groupTitle = group.groupName || '默认分组';
      const groupHasCjk = CJK_REGEX.test(groupTitle);
      drawUiText(ctx, bitmapFont, groupTitle, box.x + padX, gy + (isTight ? 1 : 3), {
        size: 13,
        color: COLOR_BLACK,
        weight: 700,
        preferVector: !groupHasCjk,
        bitmapOffsetY: -1,
        maxWidth: innerW,
      });

      const metricsY = gy + (isTight ? 15 : 19);
      const barH = isTight ? 4 : 5;
      group.items.slice(0, 2).forEach((metric, mIdx) => {
        const mx = box.x + padX + mIdx * (colW + colGap);
        drawInlineMetricBlock(ctx, mx, metricsY, colW, metric, bitmapFont, {
          barH,
          pctSize: 14,
        });
      });

      if (gIdx < shownGroups.length - 1) {
        drawDashedLine(ctx, box.x + padX, gy + groupH - 1, innerW);
      }
    });
    return;
  }

  // Flat 3-6 metrics on a wide card -> balanced 2-column grid
  const maxItems = box.h >= 130 ? 6 : 4;
  const shown = channel.metrics.slice(0, maxItems);
  const hidden = channel.metrics.length - shown.length;
  const bodyY = drawCardTitleBar(ctx, box, channel, bitmapFont, {
    rightText: hidden > 0 ? `+${hidden}` : channel.tierBadge,
    divider: true,
  });

  const padX = 8;
  const innerW = box.w - padX * 2;
  const colGap = 16;
  const colW = Math.floor((innerW - colGap) / 2);
  const rows = Math.ceil(shown.length / 2);
  const rowH = Math.floor((box.y + box.h - bodyY - 4) / rows);

  shown.forEach((metric, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const rx = box.x + padX + col * (colW + colGap);
    const ry = bodyY + 4 + row * rowH;
    drawInlineMetricBlock(ctx, rx, ry, colW, metric, bitmapFont, {
      barH: rowH >= 38 ? 7 : 5,
      pctSize: 14,
    });
  });
}

function drawNarrowMultiMetricCard(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const maxItems = box.h >= 112 ? 3 : 2;
  const shown = channel.metrics.slice(0, maxItems);
  const hidden = channel.metrics.length - shown.length;
  const bodyY = drawCardTitleBar(ctx, box, channel, bitmapFont, {
    rightText: hidden > 0 ? `+${hidden}` : channel.tierBadge,
    divider: true,
    compact: true,
  });

  const padX = 7;
  const innerW = box.w - padX * 2;
  const availH = box.y + box.h - bodyY - 2;
  const rowH = Math.floor(availH / shown.length);

  shown.forEach((metric, idx) => {
    const ry = bodyY + 3 + idx * rowH;
    const label = metric.groupName ? `${metric.groupName}·${metric.label}` : metric.label;
    drawInlineMetricBlock(
      ctx,
      box.x + padX,
      ry,
      innerW,
      { ...metric, label },
      bitmapFont,
      {
        barH: rowH >= 36 ? 7 : 5,
        pctSize: 14,
      },
    );
  });
}

function drawChannelCard(
  ctx: CanvasRenderingContext2D,
  box: Box,
  channel: EpdChannelItem,
  bitmapFont: BitmapFont | null | undefined,
): void {
  ctx.fillStyle = COLOR_WHITE;
  ctx.fillRect(box.x, box.y, box.w, box.h);

  const isWide = box.w >= 280;

  if (channel.status !== 'ok' || channel.metrics.length === 0) {
    const bodyY = drawCardTitleBar(ctx, box, channel, bitmapFont, {
      divider: true,
      compact: box.h < 80,
    });
    drawErrorCardBody(ctx, box, bodyY, channel, bitmapFont);
  } else if (channel.metrics.length === 1) {
    if (isWide) {
      drawWideSingleMetricCard(ctx, box, channel, channel.metrics[0], bitmapFont);
    } else {
      drawCompactSingleMetricCard(ctx, box, channel, channel.metrics[0], bitmapFont);
    }
  } else if (isWide && channel.metrics.length === 2) {
    drawWideDualMetricCard(ctx, box, channel, bitmapFont);
  } else if (isWide) {
    drawWideMultiMetricCard(ctx, box, channel, bitmapFont);
  } else {
    drawNarrowMultiMetricCard(ctx, box, channel, bitmapFont);
  }

  drawSharpBorder(
    ctx,
    box.x,
    box.y,
    box.w,
    box.h,
    channel.hasAlert ? 2 : 1,
    channel.hasAlert ? COLOR_RED : COLOR_BLACK,
  );
}

function drawOverviewLayout(
  ctx: CanvasRenderingContext2D,
  model: EpdDashboardModel,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const rows = planOverviewRows(model.channels);
  if (rows.length === 0) {
    drawEmptyState(ctx, bitmapFont);
    return;
  }

  const rowHeights = allocateRowHeights(
    rows.map((r) => r.weight),
    BODY_H,
    ROW_GAP,
  );

  let currentY = BODY_TOP;
  rows.forEach((row, rIdx) => {
    const rowH = rowHeights[rIdx];
    if (row.channels.length === 1) {
      drawChannelCard(
        ctx,
        { x: MARGIN_X, y: currentY, w: CONTENT_W, h: rowH },
        row.channels[0],
        bitmapFont,
      );
    } else {
      const colW = Math.floor((CONTENT_W - COL_GAP) / 2);
      row.channels.slice(0, 2).forEach((ch, cIdx) => {
        const cx = MARGIN_X + cIdx * (colW + COL_GAP);
        drawChannelCard(ctx, { x: cx, y: currentY, w: colW, h: rowH }, ch, bitmapFont);
      });
    }
    currentY += rowH + ROW_GAP;
  });
}

function drawFocusLayout(
  ctx: CanvasRenderingContext2D,
  model: EpdDashboardModel,
  focusChannelId: ChannelId | 'auto',
  bitmapFont: BitmapFont | null | undefined,
): void {
  const focus = selectFocusChannel(model.channels, focusChannelId);
  if (!focus) {
    drawEmptyState(ctx, bitmapFont);
    return;
  }

  const others = model.channels.filter((c) => c.channelId !== focus.channelId).slice(0, 3);
  const stripH = 68;
  const mainH = others.length === 0 ? BODY_H : BODY_H - stripH - ROW_GAP;
  drawChannelCard(ctx, { x: MARGIN_X, y: BODY_TOP, w: CONTENT_W, h: mainH }, focus, bitmapFont);

  if (others.length > 0) {
    const stripY = BODY_TOP + mainH + ROW_GAP;
    const cardW = Math.floor((CONTENT_W - COL_GAP * (others.length - 1)) / others.length);

    others.forEach((ch, idx) => {
      const cx = MARGIN_X + idx * (cardW + COL_GAP);
      ctx.fillStyle = COLOR_WHITE;
      ctx.fillRect(cx, stripY, cardW, stripH);

      const titleHasCjk = CJK_REGEX.test(ch.title);
      drawUiText(ctx, bitmapFont, ch.title, cx + 6, stripY + (titleHasCjk ? 4 : 6), {
        size: 13,
        color: COLOR_BLACK,
        weight: 700,
        preferVector: !titleHasCjk,
        maxWidth: cardW - 12,
      });

      if (ch.status === 'ok' && ch.peakPercent !== undefined) {
        drawUiText(ctx, bitmapFont, formatPercent(ch.peakPercent), cx + 6, stripY + 25, {
          size: 16,
          color: ch.hasAlert ? COLOR_RED : COLOR_BLACK,
          weight: 700,
          preferVector: true,
        });
        if (ch.metrics[0]?.dailyBadge && others.length <= 2) {
          drawUiText(ctx, bitmapFont, ch.metrics[0].dailyBadge, cx + cardW - 6, stripY + 25, {
            size: 13,
            color: COLOR_BLACK,
            weight: 500,
            align: 'right',
            maxWidth: cardW - 70,
          });
        }
        drawProgressBar(
          ctx,
          cx + 6,
          stripY + 49,
          cardW - 12,
          8,
          ch.peakPercent,
          ch.hasAlert,
          cardW >= 140,
        );
      } else {
        drawUiText(ctx, bitmapFont, ch.statusTitle, cx + 6, stripY + 28, {
          size: 13,
          color: ch.status === 'error' ? COLOR_RED : COLOR_BLACK,
          weight: 500,
          maxWidth: cardW - 12,
        });
      }

      drawSharpBorder(
        ctx,
        cx,
        stripY,
        cardW,
        stripH,
        ch.hasAlert ? 2 : 1,
        ch.hasAlert ? COLOR_RED : COLOR_BLACK,
      );
    });
  }
}

function drawEmptyState(
  ctx: CanvasRenderingContext2D,
  bitmapFont: BitmapFont | null | undefined,
): void {
  const box = { x: MARGIN_X, y: BODY_TOP, w: CONTENT_W, h: BODY_H };
  ctx.fillStyle = COLOR_WHITE;
  ctx.fillRect(box.x, box.y, box.w, box.h);
  drawSharpBorder(ctx, box.x, box.y, box.w, box.h, 1, COLOR_BLACK);
  drawUiText(ctx, bitmapFont, '暂无已启用的监控渠道', 200, 140, {
    size: 16,
    color: COLOR_BLACK,
    weight: 600,
    align: 'center',
  });
  drawUiText(ctx, bitmapFont, '请在插件设置页开启渠道或切换示例数据预览', 200, 168, {
    size: 13,
    color: COLOR_BLACK,
    weight: 500,
    align: 'center',
  });
}

export function renderEpdDashboard(
  ctx: CanvasRenderingContext2D,
  results: ChannelUsageResult[],
  options: EpdRenderOptions,
): EpdRenderOutput {
  const nowMs = options.updatedAt ?? Date.now();
  const model = buildEpdDashboardModel(results, nowMs);
  const fingerprint = computeContentFingerprint(
    results,
    options.layoutMode,
    options.focusChannelId,
  );

  ctx.imageSmoothingEnabled = false;
  ctx.fillStyle = COLOR_WHITE;
  ctx.fillRect(0, 0, EPD_WIDTH, EPD_HEIGHT);

  drawHeader(ctx, model, nowMs, options.bitmapFont);

  if (model.channels.length === 0) {
    drawEmptyState(ctx, options.bitmapFont);
  } else if (options.layoutMode === 'focus') {
    drawFocusLayout(ctx, model, options.focusChannelId, options.bitmapFont);
  } else {
    drawOverviewLayout(ctx, model, options.bitmapFont);
  }

  const imageData = ctx.getImageData(0, 0, EPD_WIDTH, EPD_HEIGHT);
  const quantized = quantizeBwrRgba(imageData.data, EPD_WIDTH, EPD_HEIGHT);
  imageData.data.set(quantized);
  ctx.putImageData(imageData, 0, 0);

  const { black, red } = encodeBwrPlanes(quantized, EPD_WIDTH, EPD_HEIGHT);
  return { black, red, model, fingerprint };
}
