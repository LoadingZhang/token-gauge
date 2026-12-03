import {
  fetchEnabledChannelsUsage,
  getProviderById,
  sortResultsByChannelOrder,
} from '../providers/registry';
import { tencentTokenHubProvider } from '../providers/tencentTokenHub';
import {
  ChannelId,
  ChannelUsageResult,
  DEFAULT_SETTINGS,
  ExtensionSettings,
  RuntimeRequest,
  RuntimeResponse,
} from '../types/usage';
import {
  loadCachedUsage,
  loadSettings,
  updateCachedUsageAtomic,
  updateSettingsAtomic,
} from '../utils/storage';
import { registerAutoCaptureListeners } from './autoCapture';
import { ensureHeaderRules } from './dnr';

registerAutoCaptureListeners();

let rulesReadyPromise: Promise<void> | null = null;

function initRulesOnce(): Promise<void> {
  if (!rulesReadyPromise) {
    rulesReadyPromise = ensureHeaderRules().catch((err) => {
      rulesReadyPromise = null;
      throw err;
    });
  }
  return rulesReadyPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  void initRulesOnce();
});

chrome.runtime.onStartup.addListener(() => {
  void initRulesOnce();
});

function filterAndOrderEnabled(
  results: ChannelUsageResult[],
  settings: ExtensionSettings,
): ChannelUsageResult[] {
  return sortResultsByChannelOrder(
    results.filter(
      (item) => settings.enabledChannels[item.channelId as ChannelId] !== false,
    ),
    settings.channelOrder,
  );
}

async function handleRequest(message: RuntimeRequest): Promise<RuntimeResponse> {
  await initRulesOnce();

  switch (message.type) {
    case 'GET_SETTINGS': {
      const settings = await loadSettings();
      return { ok: true, data: settings };
    }

    case 'SAVE_SETTINGS': {
      // Preserve passively auto-captured Google client parameters that are not edited in the settings UI.
      const saved = await updateSettingsAtomic((current) => ({
        ...message.settings,
        antigravity: {
          ...message.settings.antigravity,
          authUser: current.antigravity.authUser || message.settings.antigravity.authUser,
          apiKey: current.antigravity.apiKey || message.settings.antigravity.apiKey,
        },
        geminiWeb: {
          ...message.settings.geminiWeb,
          querySignature:
            current.geminiWeb.querySignature || message.settings.geminiWeb.querySignature,
          extHeaderBin:
            current.geminiWeb.extHeaderBin || message.settings.geminiWeb.extHeaderBin,
        },
      }));
      return { ok: true, data: saved };
    }

    case 'TEST_TENCENT_CREDENTIALS': {
      const testResult = await tencentTokenHubProvider.fetchUsage({
        ...DEFAULT_SETTINGS,
        tencentTokenHub: {
          secretId: message.secretId,
          secretKey: message.secretKey,
          region: message.region || DEFAULT_SETTINGS.tencentTokenHub.region,
          productTypes: message.productTypes,
        },
      });
      return { ok: true, data: testResult };
    }

    case 'GET_USAGE': {
      const settings = await loadSettings();
      if (message.cacheOnly && !message.channelId) {
        const cached = await loadCachedUsage();
        return { ok: true, data: filterAndOrderEnabled(cached, settings) };
      }

      if (!message.forceRefresh && !message.channelId) {
        const cached = await loadCachedUsage();
        const filtered = filterAndOrderEnabled(cached, settings);
        if (filtered.length > 0) {
          return { ok: true, data: filtered };
        }
      }

      if (message.channelId) {
        const provider = getProviderById(message.channelId);
        if (!provider) {
          return { ok: false, error: `未知渠道: ${message.channelId}` };
        }
        const single = await provider.fetchUsage(settings);
        const latestSettings = await loadSettings();
        const ordered = await updateCachedUsageAtomic((existing) => {
          const merged: ChannelUsageResult[] = [];
          let replaced = false;
          for (const item of existing) {
            if (item.channelId === single.channelId) {
              merged.push(single);
              replaced = true;
            } else {
              merged.push(item);
            }
          }
          if (!replaced) merged.push(single);
          return sortResultsByChannelOrder(merged, latestSettings.channelOrder);
        });
        return {
          ok: true,
          data: filterAndOrderEnabled(ordered, latestSettings).map((item) =>
            item.channelId === single.channelId ? single : item,
          ),
        };
      }

      const results = await fetchEnabledChannelsUsage(settings);
      await updateCachedUsageAtomic((existing) => {
        const resultMap = new Map(results.map((item) => [item.channelId, item]));
        const merged = existing
          .filter((item) => !resultMap.has(item.channelId))
          .concat(results);
        return sortResultsByChannelOrder(merged, settings.channelOrder);
      });
      return { ok: true, data: results };
    }
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeRequest, _sender, sendResponse) => {
  handleRequest(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error instanceof Error ? error.message : '后台服务异常',
      });
    });
  return true;
});
