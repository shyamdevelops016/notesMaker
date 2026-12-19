import { useEffect, useState } from 'react';
import { extractActiveTab, extractPastedUrl } from '../../src/services/webExtractor';
import {
  extractActiveYouTubeTab,
  extractPastedYouTubeUrl,
  isYouTubeUrl,
} from '../../src/services/youtubeExtractor';
import {
  startTabAudioCapture,
  stopAndTranscribeTabAudio,
} from '../../src/services/audioExtractor';
import { planSmartMerge, synthesizeNewNote } from '../../src/services/geminiService';
import {
  appendNoteToDoc,
  applySmartMerge,
  createDriveFolder,
  createNoteDoc,
  ensureDefaultFolder,
  getDocOutline,
  listDocsInFolder,
  listDriveFolders,
  type DriveItem,
} from '../../src/services/googleDocsService';
import type { NormalizedSource } from '../../src/types/pipeline';

interface PendingCapture {
  sourceType: NormalizedSource['sourceType'];
  text: string;
  url: string;
  title: string;
  capturedAt: string;
}

interface SaveResult {
  docUrl: string;
  message: string;
  modelUsed: string;
}

function isPendingCapture(value: unknown): value is PendingCapture {
  return (
    typeof value === 'object' &&
    value !== null &&
    'sourceType' in value &&
    'text' in value &&
    'url' in value &&
    'title' in value &&
    'capturedAt' in value &&
    typeof value.sourceType === 'string' &&
    typeof value.text === 'string' &&
    typeof value.url === 'string' &&
    typeof value.title === 'string' &&
    typeof value.capturedAt === 'string'
  );
}

export default function App() {
  const [tab, setTab] = useState<'capture' | 'settings'>('capture');
  const [urlInput, setUrlInput] = useState('');

  // Settings state
  const [geminiKey, setGeminiKey] = useState('');
  const [groqKey, setGroqKey] = useState('');
  const [driveStatus, setDriveStatus] = useState<'unknown' | 'connected' | 'disconnected'>('unknown');
  const [savedMsg, setSavedMsg] = useState('');

  // Extraction state
  const [extracted, setExtracted] = useState<NormalizedSource | null>(null);
  const [loading, setLoading] = useState(false);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState('');

  // Drive Folder & Doc Browser state
  const [folders, setFolders] = useState<DriveItem[]>([]);
  const [selectedFolderId, setSelectedFolderId] = useState('');
  const [docsInFolder, setDocsInFolder] = useState<DriveItem[]>([]);
  const [docSearch, setDocSearch] = useState('');
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null); // null => Create New Doc
  const [newDocTitle, setNewDocTitle] = useState('');
  const [updateMode, setUpdateMode] = useState<'smart_merge' | 'append'>('smart_merge');
  const [loadingDrive, setLoadingDrive] = useState(false);

  // Generation / Save state
  const [generating, setGenerating] = useState(false);
  const [statusStep, setStatusStep] = useState('');
  const [saveResult, setSaveResult] = useState<SaveResult | null>(null);

  const loadFolderDocs = async (folderId: string) => {
    if (!folderId) return;
    setLoadingDrive(true);
    try {
      const docs = await listDocsInFolder(folderId);
      setDocsInFolder(docs);
      setSelectedDocId((prev) => (prev && docs.some((d) => d.id === prev) ? prev : null));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDrive(false);
    }
  };

  const refreshDriveWorkspace = async (preferredFolderId?: string) => {
    setLoadingDrive(true);
    setError('');
    try {
      let folderList = await listDriveFolders();
      if (folderList.length === 0) {
        const def = await ensureDefaultFolder();
        folderList = [def];
      }
      setFolders(folderList);

      const targetId =
        (preferredFolderId && folderList.some((f) => f.id === preferredFolderId)
          ? preferredFolderId
          : folderList[0]?.id) ?? '';

      setSelectedFolderId(targetId);
      if (targetId) {
        await browser.storage.local.set({ selectedFolderId: targetId });
        const docs = await listDocsInFolder(targetId);
        setDocsInFolder(docs);
      }
      setDriveStatus('connected');
    } catch (err) {
      setDriveStatus('disconnected');
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDrive(false);
    }
  };

  useEffect(() => {
    browser.storage.local.get(['geminiKey', 'groqKey', 'selectedFolderId']).then((res) => {
      if (typeof res.geminiKey === 'string') setGeminiKey(res.geminiKey);
      if (typeof res.groqKey === 'string') setGroqKey(res.groqKey);

      const savedFolder = typeof res.selectedFolderId === 'string' ? res.selectedFolderId : undefined;
      browser.identity
        .getAuthToken({ interactive: false })
        .then((tok) => {
          if (tok.token) {
            setDriveStatus('connected');
            refreshDriveWorkspace(savedFolder);
          }
        })
        .catch(() => setDriveStatus('disconnected'));
    });

    browser.storage.session.get(['pendingCapture']).then((res) => {
      if (isPendingCapture(res.pendingCapture)) {
        const c = res.pendingCapture;
        setExtracted({
          sourceType: c.sourceType,
          url: c.url,
          title: c.title,
          markdownContent: c.text,
          wordCount: c.text.split(/\s+/).filter(Boolean).length,
          capturedAt: c.capturedAt,
        });
      }
    });

    const listener = (
      changes: Record<string, Browser.storage.StorageChange>,
      area: Browser.storage.AreaName
    ) => {
      if (area === 'session' && isPendingCapture(changes.pendingCapture?.newValue)) {
        const c = changes.pendingCapture.newValue;
        setExtracted({
          sourceType: c.sourceType,
          url: c.url,
          title: c.title,
          markdownContent: c.text,
          wordCount: c.text.split(/\s+/).filter(Boolean).length,
          capturedAt: c.capturedAt,
        });
        setSaveResult(null);
        setTab('capture');
      }
    };
    browser.storage.onChanged.addListener(listener);
    return () => browser.storage.onChanged.removeListener(listener);
  }, []);

  const saveSettings = async () => {
    await browser.storage.local.set({ geminiKey: geminiKey.trim(), groqKey: groqKey.trim() });
    setSavedMsg('Saved locally!');
    setTimeout(() => setSavedMsg(''), 2000);
  };

  const connectGoogleDrive = async () => {
    try {
      const res = await browser.identity.getAuthToken({ interactive: true });
      if (res.token) {
        setDriveStatus('connected');
        await refreshDriveWorkspace(selectedFolderId || undefined);
      } else {
        setDriveStatus('disconnected');
      }
    } catch {
      setDriveStatus('disconnected');
    }
  };

  const handleFolderChange = async (folderId: string) => {
    setSelectedFolderId(folderId);
    setSelectedDocId(null);
    await browser.storage.local.set({ selectedFolderId: folderId });
    await loadFolderDocs(folderId);
  };

  const handleCreateFolder = async () => {
    const name = window.prompt('New Google Drive folder name:');
    if (!name?.trim()) return;
    setLoadingDrive(true);
    setError('');
    try {
      const created = await createDriveFolder(name.trim());
      setFolders((prev) => [created, ...prev]);
      await handleFolderChange(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingDrive(false);
    }
  };

  const handleFetchUrl = async () => {
    if (!urlInput.trim()) return;
    setLoading(true);
    setError('');
    setSaveResult(null);
    try {
      const source = isYouTubeUrl(urlInput)
        ? await extractPastedYouTubeUrl(urlInput)
        : await extractPastedUrl(urlInput);
      setExtracted(source);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleCaptureCurrentPage = async () => {
    setLoading(true);
    setError('');
    setSaveResult(null);
    try {
      const [activeTab] = await browser.tabs.query({ active: true, currentWindow: true });
      const source =
        activeTab?.url && isYouTubeUrl(activeTab.url)
          ? await extractActiveYouTubeTab()
          : await extractActiveTab();
      setExtracted(source);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleAudioCapture = async () => {
    setError('');
    setSaveResult(null);
    if (!recording) {
      try {
        await startTabAudioCapture();
        setRecording(true);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } else {
      setRecording(false);
      setLoading(true);
      try {
        const source = await stopAndTranscribeTabAudio(groqKey);
        setExtracted(source);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    }
  };

  const handleGenerateOrUpdateDoc = async () => {
    if (!extracted) return;
    if (!geminiKey.trim()) {
      setError('Add your Gemini API key in Settings first.');
      return;
    }
    if (!selectedFolderId) {
      setError('Connect Google Drive and select a folder first.');
      return;
    }

    setGenerating(true);
    setError('');
    setSaveResult(null);

    try {
      if (!selectedDocId) {
        // Mode 1: Create a brand-new formatted Google Doc with cross-note links
        setStatusStep('Synthesizing PhD-level notes with Gemini...');
        const { note, modelUsed } = await synthesizeNewNote(
          geminiKey,
          extracted,
          docsInFolder
        );

        setStatusStep('Creating formatted Google Doc...');
        const created = await createNoteDoc(
          selectedFolderId,
          note,
          extracted,
          newDocTitle,
          docsInFolder
        );

        setNewDocTitle('');
        setSaveResult({
          docUrl: created.docUrl,
          message: `Created "${created.title}"`,
          modelUsed,
        });
        await loadFolderDocs(selectedFolderId);
      } else if (updateMode === 'smart_merge') {
        // Mode 2: Smart Section-Aware Merge into selected existing Doc
        setStatusStep('Reading existing Google Doc outline...');
        const outline = await getDocOutline(selectedDocId);
        const otherDocs = docsInFolder.filter((d) => d.id !== selectedDocId);

        setStatusStep('Planning section-aware merge with Gemini...');
        const { plan, modelUsed } = await planSmartMerge(
          geminiKey,
          outline.title,
          outline.headings,
          extracted,
          otherDocs
        );

        setStatusStep('Applying targeted updates to Google Doc...');
        const merged = await applySmartMerge(
          selectedDocId,
          outline.headings,
          outline.endIndex,
          plan,
          extracted,
          otherDocs
        );

        setSaveResult({
          docUrl: merged.docUrl,
          message: `Smart merged (${merged.appliedOps} edits): ${plan.summaryOfChanges}`,
          modelUsed,
        });
      } else {
        // Mode 3: Append to Bottom of selected existing Doc
        setStatusStep('Synthesizing notes with Gemini...');
        const { note, modelUsed } = await synthesizeNewNote(geminiKey, extracted);

        setStatusStep('Appending section to Google Doc...');
        const outline = await getDocOutline(selectedDocId);
        const appended = await appendNoteToDoc(
          selectedDocId,
          outline.endIndex,
          note,
          extracted
        );

        setSaveResult({
          docUrl: appended.docUrl,
          message: `Appended new section to "${outline.title}"`,
          modelUsed,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
      setStatusStep('');
    }
  };

  const filteredDocs = docsInFolder.filter((d) =>
    d.name.toLowerCase().includes(docSearch.trim().toLowerCase())
  );

  const selectedDocName =
    docsInFolder.find((d) => d.id === selectedDocId)?.name ?? null;

  return (
    <div style={{ padding: 16 }}>
      <h2 style={{ marginTop: 0, marginBottom: 12 }}>notesMaker</h2>

      <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <button onClick={() => setTab('capture')} disabled={tab === 'capture'}>
          Capture
        </button>
        <button onClick={() => setTab('settings')} disabled={tab === 'settings'}>
          Settings
        </button>
      </div>

      {tab === 'capture' ? (
        <div>
          {/* 1. Source Capture Controls */}
          <label style={{ display: 'block', fontWeight: 600, marginBottom: 4 }}>
            Paste Website or Video URL
          </label>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            <input
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://youtube.com/... or article URL"
              style={{ flex: 1, padding: 6 }}
            />
            <button onClick={handleFetchUrl} disabled={loading || generating}>
              {loading ? '...' : 'Fetch'}
            </button>
          </div>

          <div style={{ display: 'flex', gap: 6, marginBottom: 14 }}>
            <button
              onClick={handleCaptureCurrentPage}
              disabled={loading || generating}
              style={{ flex: 1, padding: 8 }}
            >
              {loading ? 'Extracting...' : 'Capture Current Page'}
            </button>
            <button
              onClick={handleToggleAudioCapture}
              disabled={loading || generating}
              style={{
                flex: 1,
                padding: 8,
                background: recording ? '#dc2626' : undefined,
                color: recording ? '#fff' : undefined,
              }}
            >
              {recording ? 'Stop & Transcribe' : 'Record Tab Audio'}
            </button>
          </div>

          {/* 2. Connected Drive Folder & Doc Target Picker */}
          <div
            style={{
              padding: 10,
              border: '1px solid #e4e4e7',
              borderRadius: 6,
              marginBottom: 14,
              background: '#fafafa',
            }}
          >
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: 6,
              }}
            >
              <span style={{ fontWeight: 600, fontSize: 13 }}>Target Google Drive Folder</span>
              {driveStatus === 'connected' ? (
                <div style={{ display: 'flex', gap: 4 }}>
                  <button
                    onClick={() => refreshDriveWorkspace(selectedFolderId || undefined)}
                    disabled={loadingDrive}
                    style={{ fontSize: 11 }}
                  >
                    ↻
                  </button>
                  <button
                    onClick={handleCreateFolder}
                    disabled={loadingDrive}
                    style={{ fontSize: 11 }}
                  >
                    + Folder
                  </button>
                </div>
              ) : (
                <button onClick={connectGoogleDrive} style={{ fontSize: 11 }}>
                  Connect Drive
                </button>
              )}
            </div>

            {driveStatus === 'connected' && (
              <>
                <select
                  value={selectedFolderId}
                  onChange={(e) => handleFolderChange(e.target.value)}
                  style={{ width: '100%', padding: 5, marginBottom: 8 }}
                >
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      📁 {f.name}
                    </option>
                  ))}
                </select>

                <input
                  type="text"
                  value={docSearch}
                  onChange={(e) => setDocSearch(e.target.value)}
                  placeholder="Filter docs in folder..."
                  style={{
                    width: '100%',
                    padding: 5,
                    boxSizing: 'border-box',
                    marginBottom: 6,
                    fontSize: 12,
                  }}
                />

                <div
                  style={{
                    maxHeight: 130,
                    overflowY: 'auto',
                    border: '1px solid #e4e4e7',
                    borderRadius: 4,
                    background: '#fff',
                  }}
                >
                  <div
                    onClick={() => setSelectedDocId(null)}
                    style={{
                      padding: '6px 8px',
                      fontSize: 12,
                      cursor: 'pointer',
                      fontWeight: selectedDocId === null ? 700 : 400,
                      background: selectedDocId === null ? '#dbeafe' : 'transparent',
                      borderBottom: '1px solid #f4f4f5',
                    }}
                  >
                    + Create New Google Doc
                  </div>
                  {filteredDocs.map((doc) => (
                    <div
                      key={doc.id}
                      onClick={() => setSelectedDocId(doc.id)}
                      style={{
                        padding: '6px 8px',
                        fontSize: 12,
                        cursor: 'pointer',
                        fontWeight: selectedDocId === doc.id ? 700 : 400,
                        background: selectedDocId === doc.id ? '#dbeafe' : 'transparent',
                        borderBottom: '1px solid #f4f4f5',
                      }}
                    >
                      📄 {doc.name}
                    </div>
                  ))}
                  {filteredDocs.length === 0 && (
                    <div style={{ padding: 8, fontSize: 11, color: '#71717a' }}>
                      No docs in this folder yet.
                    </div>
                  )}
                </div>

                {selectedDocId ? (
                  <div style={{ display: 'flex', gap: 12, marginTop: 8, fontSize: 12 }}>
                    <label style={{ cursor: 'pointer' }}>
                      <input
                        type="radio"
                        checked={updateMode === 'smart_merge'}
                        onChange={() => setUpdateMode('smart_merge')}
                      />{' '}
                      Smart Merge
                    </label>
                    <label style={{ cursor: 'pointer' }}>
                      <input
                        type="radio"
                        checked={updateMode === 'append'}
                        onChange={() => setUpdateMode('append')}
                      />{' '}
                      Append to Bottom
                    </label>
                  </div>
                ) : (
                  <input
                    type="text"
                    value={newDocTitle}
                    onChange={(e) => setNewDocTitle(e.target.value)}
                    placeholder="New doc name (optional — defaults to AI title)"
                    style={{
                      width: '100%',
                      padding: 6,
                      boxSizing: 'border-box',
                      marginTop: 8,
                      fontSize: 12,
                    }}
                  />
                )}
              </>
            )}
          </div>

          {/* 3. Errors & Live Save Result */}
          {error && (
            <div
              style={{
                padding: 10,
                background: '#fee2e2',
                color: '#991b1b',
                borderRadius: 6,
                marginBottom: 12,
                fontSize: 13,
              }}
            >
              <b>Error:</b> {error}
            </div>
          )}

          {saveResult && (
            <div
              style={{
                padding: 10,
                background: '#dcfce7',
                color: '#166534',
                borderRadius: 6,
                marginBottom: 12,
                fontSize: 13,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{saveResult.message}</div>
              <div style={{ fontSize: 11, marginBottom: 6 }}>Model: {saveResult.modelUsed}</div>
              <a
                href={saveResult.docUrl}
                target="_blank"
                rel="noreferrer"
                style={{ fontWeight: 600, color: '#15803d' }}
              >
                Open in Google Docs ↗
              </a>
            </div>
          )}

          {/* 4. Extracted Content Preview + Generate/Update CTA */}
          {extracted ? (
            <div style={{ padding: 12, background: '#eef2ff', borderRadius: 6 }}>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{extracted.title}</div>
              <div style={{ fontSize: 12, color: '#555', marginBottom: 8 }}>
                {extracted.sourceType} • {extracted.wordCount} words
              </div>

              <button
                onClick={handleGenerateOrUpdateDoc}
                disabled={generating || driveStatus !== 'connected'}
                style={{
                  width: '100%',
                  padding: 10,
                  marginBottom: 10,
                  fontWeight: 600,
                  background: '#2563eb',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 6,
                  cursor: generating ? 'wait' : 'pointer',
                }}
              >
                {generating
                  ? statusStep || 'Working...'
                  : selectedDocName
                    ? `${updateMode === 'smart_merge' ? 'Smart Merge into' : 'Append to'} "${selectedDocName}"`
                    : 'Generate & Save New Google Doc'}
              </button>

              <pre
                style={{
                  fontSize: 12,
                  whiteSpace: 'pre-wrap',
                  maxHeight: 200,
                  overflowY: 'auto',
                  margin: 0,
                }}
              >
                {extracted.markdownContent.slice(0, 800)}
                {extracted.markdownContent.length > 800 ? '\n\n...' : ''}
              </pre>
            </div>
          ) : (
            <p style={{ fontSize: 13, color: '#666' }}>
              Paste a URL above, click <b>Capture Current Page</b>, record tab audio, or highlight
              text and right-click.
            </p>
          )}
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div>
            <label style={{ display: 'block', fontWeight: 600 }}>Gemini API Key</label>
            <input
              type="password"
              value={geminiKey}
              onChange={(e) => setGeminiKey(e.target.value)}
              style={{ width: '100%', padding: 6, boxSizing: 'border-box' }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontWeight: 600 }}>Groq API Key</label>
            <input
              type="password"
              value={groqKey}
              onChange={(e) => setGroqKey(e.target.value)}
              style={{ width: '100%', padding: 6, boxSizing: 'border-box' }}
            />
          </div>

          <button onClick={saveSettings}>Save Keys</button>
          {savedMsg && <span style={{ color: 'green', fontSize: 13 }}>{savedMsg}</span>}

          <hr style={{ width: '100%' }} />

          <div>
            <button onClick={connectGoogleDrive}>Connect Google Drive</button>
            <span style={{ marginLeft: 10, fontSize: 13 }}>
              Status: <b>{driveStatus}</b>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}