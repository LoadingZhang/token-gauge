import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelUsageResult } from '../src/types/usage';
import {
  loadCachedUsage,
  loadSettings,
  updateCachedUsageAtomic,
  updateSettingsAtomic,
} from '../src/utils/storage';

function mockChromeStorage() {
  const store = new Map<string, unknown>();
  vi.stubGlobal('chrome', {
    storage: {
      local: {
        get: vi.fn(async (key: string) => ({ [key]: store.get(key) })),
        set: vi.fn(async (items: Record<string, unknown>) => {
          // Simulate async storage latency so concurrent callers would race without serialization.
          await new Promise((resolve) => setTimeout(resolve, 5));
          for (const [k, v] of Object.entries(items)) {
            store.set(k, structuredClone(v));
          }
        }),
      },
    },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('atomic storage helpers', () => {
  it('serializes concurrent cache updates without losing writes', async () => {
    mockChromeStorage();

    const makeResult = (channelId: string): ChannelUsageResult => ({
      channelId,
      channelName: channelId,
      status: 'ok',
      metrics: [],
      updatedAt: 1000,
    });

    await Promise.all([
      updateCachedUsageAtomic((existing) => [...existing, makeResult('cursor')]),
      updateCachedUsageAtomic((existing) => [...existing, makeResult('antigravity')]),
      updateCachedUsageAtomic((existing) => [...existing, makeResult('gemini-web')]),
    ]);

    const cached = await loadCachedUsage();
    expect(cached.map((item) => item.channelId).sort()).toEqual([
      'antigravity',
      'cursor',
      'gemini-web',
    ]);
  });

  it('serializes concurrent settings updates without clobbering fields', async () => {
    mockChromeStorage();

    await Promise.all([
      updateSettingsAtomic((current) => ({
        ...current,
        antigravity: { ...current.antigravity, apiKey: 'AIzaTestKey123' },
      })),
      updateSettingsAtomic((current) => ({
        ...current,
        developerMode: true,
      })),
    ]);

    const saved = await loadSettings();
    expect(saved.antigravity.apiKey).toBe('AIzaTestKey123');
    expect(saved.developerMode).toBe(true);
  });
});
