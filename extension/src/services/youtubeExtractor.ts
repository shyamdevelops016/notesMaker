import type { NormalizedSource } from '../types/pipeline';

export function isYouTubeUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl.trim());
    return (
      u.hostname === 'youtu.be' ||
      u.hostname === 'youtube.com' ||
      u.hostname.endsWith('.youtube.com')
    );
  } catch {
    return false;
  }
}

async function scrapeYouTubeTab(tabId: number): Promise<NormalizedSource> {
  const results = await browser.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: async () => {
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

      const formatTime = (ms: number) => {
        const totalSec = Math.floor(ms / 1000);
        const m = Math.floor(totalSec / 60);
        const s = totalSec % 60;
        return `${m}:${s.toString().padStart(2, '0')}`;
      };

      type PlayerResponse = {
        videoDetails?: {
          videoId?: string;
          title?: string;
        };
      };
      type YouTubePlayer = HTMLElement & {
        getPlayerResponse?: () => PlayerResponse;
      };

      const isRecord = (value: unknown): value is Record<string, unknown> =>
        typeof value === 'object' && value !== null;

      const player = document.getElementById('movie_player') as YouTubePlayer | null;
      const initialResponse = (
        window as typeof window & { ytInitialPlayerResponse?: PlayerResponse }
      ).ytInitialPlayerResponse;
      const playerResponse = player?.getPlayerResponse?.() || initialResponse;

      const videoId =
        new URLSearchParams(window.location.search).get('v') ||
        playerResponse?.videoDetails?.videoId ||
        '';

      const title =
        playerResponse?.videoDetails?.title ||
        document.title.replace(/ - YouTube$/, '');

      const parseTimedText = (raw: string): string[] => {
        const trimmed = raw.trim();
        if (!trimmed) return [];

        const lines: string[] = [];
        if (trimmed.startsWith('{')) {
          const parsed: unknown = JSON.parse(trimmed);
          const events = isRecord(parsed) && Array.isArray(parsed.events)
            ? parsed.events
            : [];

          for (const event of events) {
            if (!isRecord(event) || !Array.isArray(event.segs)) continue;

            const text = event.segs
              .map((segment) => (
                isRecord(segment) && typeof segment.utf8 === 'string'
                  ? segment.utf8
                  : ''
              ))
              .join('')
              .replace(/\s+/g, ' ')
              .trim();
            if (!text) continue;

            const startMs =
              typeof event.tStartMs === 'number' ? event.tStartMs : 0;
            lines.push(`[${formatTime(startMs)}] ${text}`);
          }
        } else {
          const doc = new DOMParser().parseFromString(trimmed, 'text/xml');
          const nodes = doc.querySelectorAll('p, text');
          nodes.forEach((node) => {
            const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text) return;

            const tAttribute = node.getAttribute('t');
            const startAttribute = node.getAttribute('start');
            const milliseconds = tAttribute
              ? Number(tAttribute)
              : startAttribute
                ? Math.round(Number(startAttribute) * 1000)
                : 0;
            if (!Number.isFinite(milliseconds)) return;

            lines.push(`[${formatTime(milliseconds)}] ${text}`);
          });
        }

        return lines;
      };

      const isMatchingTimedTextUrl = (rawUrl: string): boolean => {
        try {
          const parsed = new URL(rawUrl, window.location.href);
          if (!parsed.pathname.includes('/api/timedtext')) return false;
          if (parsed.searchParams.get('type') === 'list') return false;

          const requestedVideoId = parsed.searchParams.get('v');
          return !videoId || !requestedVideoId || requestedVideoId === videoId;
        } catch {
          return false;
        }
      };

      const requestUrl = (input: RequestInfo | URL): string => {
        if (input instanceof Request) return input.url;
        return input.toString();
      };

      const originalFetch = window.fetch;
      const originalOpen = XMLHttpRequest.prototype.open;
      const originalSend = XMLHttpRequest.prototype.send;
      const xhrUrls = new WeakMap<XMLHttpRequest, string>();
      const ccButton =
        document.querySelector<HTMLElement>('.ytp-subtitles-button');
      const captionsWereEnabled =
        ccButton?.getAttribute('aria-pressed') === 'true';
      let timeoutId: number | undefined;
      let resolveCapture: (payload: string) => void = () => {};

      const capturePromise = new Promise<string>((resolve) => {
        resolveCapture = resolve;
      });
      const timeoutPromise = new Promise<null>((resolve) => {
        timeoutId = window.setTimeout(() => resolve(null), 6000);
      });

      const acceptPayload = (request: string, raw: string) => {
        if (!isMatchingTimedTextUrl(request) || !raw.trim()) return;
        try {
          if (parseTimedText(raw).length > 0) resolveCapture(raw);
        } catch {
          // A list or partial response is not a usable caption payload.
        }
      };

      let capturedPayload: string | null = null;
      try {
        window.fetch = async (input, init) => {
          const url = requestUrl(input);
          const response = await originalFetch.call(window, input, init);
          if (isMatchingTimedTextUrl(url)) {
            void response
              .clone()
              .text()
              .then((raw) => acceptPayload(url, raw))
              .catch(() => {});
          }
          return response;
        };

        function patchedOpen(
          this: XMLHttpRequest,
          method: string,
          url: string | URL
        ): void;
        function patchedOpen(
          this: XMLHttpRequest,
          method: string,
          url: string | URL,
          async: boolean,
          username?: string | null,
          password?: string | null
        ): void;
        function patchedOpen(
          this: XMLHttpRequest,
          method: string,
          url: string | URL,
          async?: boolean,
          username?: string | null,
          password?: string | null
        ): void {
          xhrUrls.set(this, url.toString());
          if (async === undefined) {
            Reflect.apply(originalOpen, this, [method, url]);
            return;
          }
          Reflect.apply(originalOpen, this, [
            method,
            url,
            async,
            username,
            password,
          ]);
        }
        XMLHttpRequest.prototype.open = patchedOpen;

        XMLHttpRequest.prototype.send = function (body) {
          const url = xhrUrls.get(this);
          if (url && isMatchingTimedTextUrl(url)) {
            this.addEventListener(
              'load',
              () => {
                try {
                  acceptPayload(url, this.responseText);
                } catch {
                  // Ignore non-text XHR responses without affecting the player.
                }
              },
              { once: true }
            );
          }
          return originalSend.call(this, body);
        };

        if (ccButton) {
          if (captionsWereEnabled) {
            ccButton.click();
            await sleep(300);
            ccButton.click();
          } else {
            ccButton.click();
          }
        }

        capturedPayload = await Promise.race([capturePromise, timeoutPromise]);
      } finally {
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        window.fetch = originalFetch;
        XMLHttpRequest.prototype.open = originalOpen;
        XMLHttpRequest.prototype.send = originalSend;

        if (ccButton) {
          const captionsAreEnabled =
            ccButton.getAttribute('aria-pressed') === 'true';
          if (captionsAreEnabled !== captionsWereEnabled) ccButton.click();
        }
      }

      const lines = capturedPayload ? parseTimedText(capturedPayload) : [];

      return {
        ok: lines.length > 0,
        reason: lines.length > 0 ? 'OK' : 'NO_CAPTION_RESPONSE_INTERCEPTED',
        title,
        url: window.location.href,
        lines,
      };
    },
  });

  const payload = results[0]?.result;
  if (!payload?.ok || payload.lines.length === 0) {
    throw new Error(`No transcript found (${payload?.reason || 'UNKNOWN'}).`);
  }

  const markdownContent = payload.lines.join('\n');
  const wordCount = payload.lines
    .map((line) => line.replace(/^\[\d+:\d{2}\]\s*/, ''))
    .join(' ')
    .split(/\s+/)
    .filter(Boolean).length;

  return {
    sourceType: 'youtube',
    url: payload.url,
    title: payload.title,
    markdownContent,
    wordCount,
    capturedAt: new Date().toISOString(),
  };
}

export async function extractActiveYouTubeTab(): Promise<NormalizedSource> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) throw new Error('No active YouTube tab found.');

  const granted = await browser.permissions.request({
    origins: ['https://www.youtube.com/*', 'https://youtu.be/*'],
  });
  if (!granted) throw new Error('Permission denied for YouTube.');

  return scrapeYouTubeTab(tab.id);
}

export async function extractPastedYouTubeUrl(
  rawUrl: string
): Promise<NormalizedSource> {
  const granted = await browser.permissions.request({
    origins: ['https://www.youtube.com/*', 'https://youtu.be/*'],
  });
  if (!granted) throw new Error('Permission denied for YouTube.');

  const tab = await browser.tabs.create({ url: rawUrl.trim(), active: false });
  if (!tab.id) throw new Error('Failed to open background YouTube tab.');

  try {
    // Mute immediately so audio doesn't play in the background
    await browser.tabs.update(tab.id, { muted: true });

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        browser.tabs.onUpdated.removeListener(onUpdated);
        reject(new Error('Background YouTube tab timed out.'));
      }, 15000);

      const onUpdated = (tabId: number, info: Browser.tabs.OnUpdatedInfo) => {
        if (tabId === tab.id && info.status === 'complete') {
          clearTimeout(timeout);
          browser.tabs.onUpdated.removeListener(onUpdated);
          resolve();
        }
      };
      browser.tabs.onUpdated.addListener(onUpdated);
    });

    // Brief settle delay for YouTube's Polymer/metadata components
    await new Promise((r) => setTimeout(r, 1500));
    return await scrapeYouTubeTab(tab.id);
  } finally {
    await browser.tabs.remove(tab.id).catch(() => {});
  }
}