import type { NormalizedSource } from '../types/pipeline';

async function ensureOffscreenDocument(): Promise<void> {
  const existing = await browser.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
  });
  if (existing.length > 0) return;

  await browser.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['DOM_PARSER'],
    justification: 'Parse webpage HTML into clean Markdown using Defuddle.',
  });
}

async function parseHtmlInOffscreen(
  html: string,
  url: string,
  fallbackTitle: string
): Promise<NormalizedSource> {
  await ensureOffscreenDocument();

  const res = (await browser.runtime.sendMessage({
    type: 'PARSE_HTML_OFFSCREEN',
    html,
    url,
    fallbackTitle,
  })) as { ok: boolean; title?: string; markdown?: string; error?: string };

  if (!res?.ok) {
    throw new Error(res?.error || 'Offscreen HTML parsing failed');
  }

  const markdown = (res.markdown || '').trim();
  const wordCount = markdown ? markdown.split(/\s+/).length : 0;

  return {
    sourceType: 'webpage',
    url,
    title: res.title || fallbackTitle,
    markdownContent: markdown,
    wordCount,
    capturedAt: new Date().toISOString(),
  };
}

async function extractViaBackgroundTab(url: string): Promise<NormalizedSource> {
  const tab = await browser.tabs.create({ url, active: false });
  if (!tab.id) throw new Error('Failed to create background tab.');

  try {
    // Wait for the tab to finish loading (15s timeout)
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        browser.tabs.onUpdated.removeListener(onUpdated);
        reject(new Error('Background tab timed out while loading.'));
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

    // Brief settle delay for client-side JS / academic viewers
    await new Promise((r) => setTimeout(r, 1200));

    const results = await browser.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({
        html: document.documentElement.outerHTML,
        title: document.title,
        url: window.location.href,
      }),
    });

    const payload = results[0]?.result;
    if (!payload?.html) {
      throw new Error('Could not read DOM from background tab.');
    }

    return parseHtmlInOffscreen(payload.html, payload.url, payload.title);
  } finally {
    await browser.tabs.remove(tab.id).catch(() => {});
  }
}

export async function extractPastedUrl(rawUrl: string): Promise<NormalizedSource> {
  const parsed = new URL(rawUrl.trim());
  const granted = await browser.permissions.request({
    origins: [`${parsed.origin}/*`],
  });
  if (!granted) {
    throw new Error(`Permission denied for ${parsed.origin}`);
  }

  try {
    const response = await fetch(parsed.href);
    if (response.ok) {
      const html = await response.text();
      const result = await parseHtmlInOffscreen(html, parsed.href, parsed.hostname);
      if (result.wordCount >= 150) {
        return result;
      }
    }
  } catch {
    // Fall through to background tab on network/bot-block errors
  }

  // Fallback: render in a real background tab for SPAs & JS-gated journals (like PMC)
  return extractViaBackgroundTab(parsed.href);
}

export async function extractActiveTab(): Promise<NormalizedSource> {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) {
    throw new Error('No active webpage tab found.');
  }

  const parsed = new URL(tab.url);
  const granted = await browser.permissions.request({
    origins: [`${parsed.origin}/*`],
  });
  if (!granted) {
    throw new Error(`Permission denied for ${parsed.origin}`);
  }

  const results = await browser.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({
      html: document.documentElement.outerHTML,
      title: document.title,
      url: window.location.href,
    }),
  });

  const payload = results[0]?.result;
  if (!payload?.html) {
    throw new Error('Could not read DOM from the active tab.');
  }

  return parseHtmlInOffscreen(payload.html, payload.url, payload.title);
}