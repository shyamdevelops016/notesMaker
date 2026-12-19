import Defuddle from 'defuddle/full';

browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== 'PARSE_HTML_OFFSCREEN') return;

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(message.html, 'text/html');
    const result = new Defuddle(doc, {
      url: message.url,
      markdown: true,
    }).parse();

    sendResponse({
      ok: true,
      title: result.title || message.fallbackTitle || 'Untitled Page',
      markdown: result.content || '',
    });
  } catch (err) {
    sendResponse({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return true; // keep message channel open for async response
});