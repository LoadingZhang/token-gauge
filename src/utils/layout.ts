import { ChannelUsageResult } from '../types/usage';

const COLUMN_CARD_GAP = 12;

/**
 * Estimates the rendered height (in px) of a channel card to balance two masonry columns.
 */
export function estimateCardHeight(result: ChannelUsageResult): number {
  const baseChrome = 68;
  if (result.status !== 'ok' || result.metrics.length === 0) {
    return baseChrome + 88;
  }

  const groupNames = new Set<string>();
  let metricsHeight = 0;

  for (const metric of result.metrics) {
    if (metric.groupName) {
      groupNames.add(metric.groupName);
    }
    metricsHeight += 42;
    if (metric.totalDisplay && result.channelId !== 'tencent-token') metricsHeight += 18;
    if (metric.subLabel) metricsHeight += 20;
  }

  const groupsOverhead = groupNames.size * 38;
  const errorOverhead = result.errorMessage ? 40 : 0;
  return baseChrome + groupsOverhead + metricsHeight + errorOverhead;
}

function columnHeight(heights: number[]): number {
  if (heights.length === 0) return 0;
  let total = (heights.length - 1) * COLUMN_CARD_GAP;
  for (const h of heights) total += h;
  return total;
}

/**
 * Distributes ordered channel cards into two balanced columns while preserving
 * relative order within each column and keeping the first card at top-left.
 */
export function distributeToTwoColumns(
  results: ChannelUsageResult[],
): [ChannelUsageResult[], ChannelUsageResult[]] {
  const n = results.length;
  if (n <= 1) {
    return [results.slice(), []];
  }

  const heights = results.map(estimateCardHeight);

  // For typical channel counts (<= 16), find the exact minimum-imbalance partition.
  if (n <= 16) {
    const restCount = n - 1;
    const totalMasks = 1 << restCount;
    let bestMask = 0;
    let bestDiff = Number.POSITIVE_INFINITY;
    let bestCountDiff = Number.POSITIVE_INFINITY;
    let bestAlternationMismatch = Number.POSITIVE_INFINITY;

    for (let mask = 0; mask < totalMasks; mask++) {
      const leftHeights = [heights[0]];
      const rightHeights: number[] = [];
      let alternationMismatch = 0;

      for (let i = 1; i < n; i++) {
        const inRight = ((mask >> (i - 1)) & 1) === 1;
        if (inRight) {
          rightHeights.push(heights[i]);
          if (i % 2 === 0) alternationMismatch++;
        } else {
          leftHeights.push(heights[i]);
          if (i % 2 === 1) alternationMismatch++;
        }
      }

      if (rightHeights.length === 0) continue;

      const diff = Math.abs(columnHeight(leftHeights) - columnHeight(rightHeights));
      const countDiff = Math.abs(leftHeights.length - rightHeights.length);

      if (
        diff < bestDiff ||
        (diff === bestDiff && countDiff < bestCountDiff) ||
        (diff === bestDiff &&
          countDiff === bestCountDiff &&
          alternationMismatch < bestAlternationMismatch)
      ) {
        bestDiff = diff;
        bestCountDiff = countDiff;
        bestAlternationMismatch = alternationMismatch;
        bestMask = mask;
      }
    }

    const left: ChannelUsageResult[] = [results[0]];
    const right: ChannelUsageResult[] = [];
    for (let i = 1; i < n; i++) {
      if (((bestMask >> (i - 1)) & 1) === 1) {
        right.push(results[i]);
      } else {
        left.push(results[i]);
      }
    }
    return [left, right];
  }

  // Fallback greedy shortest-column packing for very large lists.
  const left: ChannelUsageResult[] = [];
  const right: ChannelUsageResult[] = [];
  let leftHeight = 0;
  let rightHeight = 0;

  for (let i = 0; i < n; i++) {
    const h = heights[i];
    if (leftHeight <= rightHeight) {
      left.push(results[i]);
      leftHeight += h + (left.length > 1 ? COLUMN_CARD_GAP : 0);
    } else {
      right.push(results[i]);
      rightHeight += h + (right.length > 1 ? COLUMN_CARD_GAP : 0);
    }
  }

  return [left, right];
}
