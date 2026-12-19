import type {
  DocHeadingSlot,
  GeneratedNote,
  MergePlan,
  NormalizedSource,
  RelatedDocLink,
} from '../types/pipeline';

export interface DriveItem {
  id: string;
  name: string;
  modifiedTime?: string;
}

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DOCS_API = 'https://docs.googleapis.com/v1';

async function getAccessToken(interactive = true): Promise<string> {
  const res = await browser.identity.getAuthToken({ interactive });
  if (!res.token) {
    throw new Error('Google Drive is not connected. Connect it in Settings first.');
  }
  return res.token;
}

async function googleFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const token = await getAccessToken(true);
  const resp = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Google API error (HTTP ${resp.status}): ${errText}`);
  }

  return (await resp.json()) as T;
}

// --- 1. Drive Folder & Doc Browser ---

export async function listDriveFolders(): Promise<DriveItem[]> {
  const q = encodeURIComponent(
    "mimeType='application/vnd.google-apps.folder' and trashed=false"
  );
  const data = await googleFetch<{ files?: DriveItem[] }>(
    `${DRIVE_API}/files?q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&pageSize=50`
  );
  return data.files ?? [];
}

export async function createDriveFolder(name: string): Promise<DriveItem> {
  return googleFetch<DriveItem>(`${DRIVE_API}/files?fields=id,name,modifiedTime`, {
    method: 'POST',
    body: JSON.stringify({
      name: name.trim(),
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
}

export async function ensureDefaultFolder(): Promise<DriveItem> {
  const folders = await listDriveFolders();
  const existing = folders.find((f) => f.name === 'Notes-Maker');
  if (existing) return existing;
  return createDriveFolder('Notes-Maker');
}

export async function listDocsInFolder(folderId: string): Promise<DriveItem[]> {
  const q = encodeURIComponent(
    `'${folderId}' in parents and mimeType='application/vnd.google-apps.document' and trashed=false`
  );
  const data = await googleFetch<{ files?: DriveItem[] }>(
    `${DRIVE_API}/files?q=${q}&fields=files(id,name,modifiedTime)&orderBy=modifiedTime desc&pageSize=50`
  );
  return data.files ?? [];
}

// --- 2. BatchUpdate Request Builder & Cross-Note Link Helper ---

interface TextBlock {
  text: string;
  style?: 'HEADING_1' | 'HEADING_2' | 'HEADING_3' | 'NORMAL_TEXT';
  isBullet?: boolean;
  italic?: boolean;
  link?: { text: string; url: string };
}

function buildInsertRequests(startIndex: number, blocks: TextBlock[]): unknown[] {
  const requests: unknown[] = [];
  let cursor = startIndex;

  for (const block of blocks) {
    const content = block.text.endsWith('\n') ? block.text : `${block.text}\n`;
    const end = cursor + content.length;

    requests.push({
      insertText: {
        location: { index: cursor },
        text: content,
      },
    });

    if (block.style) {
      requests.push({
        updateParagraphStyle: {
          range: { startIndex: cursor, endIndex: end },
          paragraphStyle: { namedStyleType: block.style },
          fields: 'namedStyleType',
        },
      });
    }

    if (block.isBullet) {
      requests.push({
        createParagraphBullets: {
          range: { startIndex: cursor, endIndex: end },
          bulletPreset: 'BULLET_DISC_CIRCLE_SQUARE',
        },
      });
    }

    if (block.italic) {
      requests.push({
        updateTextStyle: {
          range: { startIndex: cursor, endIndex: end - 1 },
          textStyle: { italic: true },
          fields: 'italic',
        },
      });
    }

    if (block.link) {
      const offset = content.indexOf(block.link.text);
      if (offset !== -1) {
        requests.push({
          updateTextStyle: {
            range: {
              startIndex: cursor + offset,
              endIndex: cursor + offset + block.link.text.length,
            },
            textStyle: {
              link: { url: block.link.url },
            },
            fields: 'link',
          },
        });
      }
    }

    cursor = end;
  }

  return requests;
}

function buildRelatedDocBlocks(
  relatedDocs: RelatedDocLink[] | undefined,
  existingDocs: DriveItem[],
  excludeDocId?: string
): TextBlock[] {
  if (!relatedDocs?.length || existingDocs.length === 0) return [];
  const docMap = new Map(existingDocs.map((d) => [d.id, d]));
  const seen = new Set<string>();
  const blocks: TextBlock[] = [];

  for (const rel of relatedDocs) {
    if (!rel.docId || rel.docId === excludeDocId || seen.has(rel.docId)) continue;
    const match = docMap.get(rel.docId);
    if (!match) continue;
    seen.add(rel.docId);

    const url = `https://docs.google.com/document/d/${match.id}/edit`;
    const reason = rel.reason?.trim() ? ` — ${rel.reason.trim()}` : '';
    blocks.push({
      text: `${match.name}${reason}`,
      style: 'NORMAL_TEXT',
      isBullet: true,
      link: { text: match.name, url },
    });
  }

  return blocks;
}

// --- 3. Create Formatted New Google Doc ---

export async function createNoteDoc(
  folderId: string,
  note: GeneratedNote,
  source: NormalizedSource,
  customTitle?: string,
  existingDocs: DriveItem[] = []
): Promise<{ docId: string; docUrl: string; title: string }> {
  const finalTitle = customTitle?.trim() || note.title || source.title;

  const created = await googleFetch<{ id: string; name: string }>(
    `${DRIVE_API}/files?fields=id,name`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: finalTitle,
        mimeType: 'application/vnd.google-apps.document',
        parents: [folderId],
      }),
    }
  );

  const blocks: TextBlock[] = [
    { text: finalTitle, style: 'HEADING_1' },
    {
      text: `Source: ${source.url} (${source.sourceType} • captured ${new Date(
        source.capturedAt
      ).toLocaleDateString()})`,
      style: 'NORMAL_TEXT',
      italic: true,
    },
    { text: 'Executive Summary', style: 'HEADING_2' },
    { text: note.executiveSummary, style: 'NORMAL_TEXT' },
    { text: 'Key Takeaways', style: 'HEADING_2' },
    ...note.keyTakeaways.map((t) => ({
      text: t,
      style: 'NORMAL_TEXT' as const,
      isBullet: true,
    })),
  ];

  for (const sec of note.sections) {
    blocks.push({ text: sec.heading, style: 'HEADING_2' });
    for (const p of sec.paragraphs) {
      blocks.push({ text: p, style: 'NORMAL_TEXT' });
    }
    for (const b of sec.bullets) {
      blocks.push({ text: b, style: 'NORMAL_TEXT', isBullet: true });
    }
    if (sec.realWorldExample) {
      blocks.push({
        text: `Real-World Example: ${sec.realWorldExample}`,
        style: 'NORMAL_TEXT',
        italic: true,
      });
    }
  }

  if (note.followUpQuestions.length > 0) {
    blocks.push({ text: 'Follow-Up Questions', style: 'HEADING_2' });
    for (const q of note.followUpQuestions) {
      blocks.push({ text: q, style: 'NORMAL_TEXT', isBullet: true });
    }
  }

  const relatedBlocks = buildRelatedDocBlocks(note.relatedDocs, existingDocs);
  if (relatedBlocks.length > 0) {
    blocks.push({ text: 'Related Notes', style: 'HEADING_2' });
    blocks.push(...relatedBlocks);
  }

  blocks.push({ text: 'Sources', style: 'HEADING_2' });
  blocks.push({
    text: `${source.title} — ${source.url}`,
    style: 'NORMAL_TEXT',
    isBullet: true,
  });

  const requests = buildInsertRequests(1, blocks);
  await googleFetch(`${DOCS_API}/documents/${created.id}:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });

  return {
    docId: created.id,
    docUrl: `https://docs.google.com/document/d/${created.id}/edit`,
    title: created.name,
  };
}

// --- 4. Read Existing Doc Outline for Smart Merge ---

interface RawDoc {
  title?: string;
  body?: {
    content?: Array<{
      startIndex?: number;
      endIndex?: number;
      paragraph?: {
        paragraphStyle?: { namedStyleType?: string };
        elements?: Array<{ textRun?: { content?: string } }>;
      };
    }>;
  };
}

export async function getDocOutline(docId: string): Promise<{
  title: string;
  endIndex: number;
  headings: DocHeadingSlot[];
}> {
  const doc = await googleFetch<RawDoc>(`${DOCS_API}/documents/${docId}`);
  const content = doc.body?.content ?? [];
  const lastEl = content[content.length - 1];
  const docEndIndex = Math.max(1, (lastEl?.endIndex ?? 2) - 1);

  const rawHeadings: Array<{
    heading: string;
    level: number;
    startIndex: number;
    bodyText: string[];
  }> = [];

  for (const el of content) {
    const para = el.paragraph;
    if (!para) continue;

    const text = (para.elements ?? [])
      .map((e) => e.textRun?.content ?? '')
      .join('')
      .trim();
    if (!text) continue;

    const style = para.paragraphStyle?.namedStyleType ?? '';
    const match = /^HEADING_([1-3])$/.exec(style);

    if (match) {
      rawHeadings.push({
        heading: text,
        level: Number(match[1]),
        startIndex: el.startIndex ?? 1,
        bodyText: [],
      });
    } else if (rawHeadings.length > 0) {
      rawHeadings[rawHeadings.length - 1]?.bodyText.push(text);
    }
  }

  const headings: DocHeadingSlot[] = rawHeadings.map((h, idx) => {
    const next = rawHeadings[idx + 1];
    return {
      heading: h.heading,
      level: h.level,
      insertIndex: next ? next.startIndex : docEndIndex,
      preview: h.bodyText.join(' ').slice(0, 220),
    };
  });

  return {
    title: doc.title ?? 'Untitled Doc',
    endIndex: docEndIndex,
    headings,
  };
}

// --- 5. Apply Smart Section-Aware Merge (Reverse Index Order) ---

export async function applySmartMerge(
  docId: string,
  headings: DocHeadingSlot[],
  docEndIndex: number,
  plan: MergePlan,
  source: NormalizedSource,
  existingDocs: DriveItem[] = []
): Promise<{ docUrl: string; appliedOps: number }> {
  interface PlannedInsertion {
    index: number;
    blocks: TextBlock[];
  }

  const insertions: PlannedInsertion[] = [];

  for (const op of plan.operations) {
    const blocks: TextBlock[] = [];

    if (op.action === 'add_new_section' && op.newHeading) {
      blocks.push({ text: op.newHeading, style: 'HEADING_2' });
    }
    for (const p of op.paragraphs) {
      blocks.push({ text: p, style: 'NORMAL_TEXT' });
    }
    for (const b of op.bullets) {
      blocks.push({ text: b, style: 'NORMAL_TEXT', isBullet: true });
    }
    if (op.realWorldExample) {
      blocks.push({
        text: `Real-World Example: ${op.realWorldExample}`,
        style: 'NORMAL_TEXT',
        italic: true,
      });
    }

    if (blocks.length === 0) continue;

    if (op.action === 'insert_into_section' && op.targetHeading) {
      const slot = headings.find(
        (h) => h.heading.toLowerCase() === op.targetHeading?.toLowerCase()
      );
      insertions.push({
        index: slot ? slot.insertIndex : docEndIndex,
        blocks,
      });
    } else {
      insertions.push({ index: docEndIndex, blocks });
    }
  }

  // Add validated cross-note hyperlinks under "Related Notes"
  const relatedBlocks = buildRelatedDocBlocks(plan.relatedDocs, existingDocs, docId);
  if (relatedBlocks.length > 0) {
    const relatedSlot = headings.find(
      (h) => h.heading.toLowerCase() === 'related notes'
    );
    if (relatedSlot) {
      insertions.push({ index: relatedSlot.insertIndex, blocks: relatedBlocks });
    } else {
      insertions.push({
        index: docEndIndex,
        blocks: [{ text: 'Related Notes', style: 'HEADING_2' }, ...relatedBlocks],
      });
    }
  }

  // Always log the new source under "Sources" (or at the bottom)
  const sourcesSlot = headings.find((h) => h.heading.toLowerCase() === 'sources');
  insertions.push({
    index: sourcesSlot ? sourcesSlot.insertIndex : docEndIndex,
    blocks: [
      {
        text: `${source.title} — ${source.url} (added ${new Date().toLocaleDateString()})`,
        style: 'NORMAL_TEXT',
        isBullet: true,
      },
    ],
  });

  // Sort descending by index so earlier edits never shift later character indices
  insertions.sort((a, b) => b.index - a.index);

  const requests = insertions.flatMap((ins) =>
    buildInsertRequests(ins.index, ins.blocks)
  );

  if (requests.length > 0) {
    await googleFetch(`${DOCS_API}/documents/${docId}:batchUpdate`, {
      method: 'POST',
      body: JSON.stringify({ requests }),
    });
  }

  return {
    docUrl: `https://docs.google.com/document/d/${docId}/edit`,
    appliedOps: plan.operations.length,
  };
}

// --- 6. Simple Append Mode ---

export async function appendNoteToDoc(
  docId: string,
  docEndIndex: number,
  note: GeneratedNote,
  source: NormalizedSource
): Promise<{ docUrl: string }> {
  const blocks: TextBlock[] = [
    { text: `Update: ${note.title || source.title}`, style: 'HEADING_2' },
    {
      text: `Source: ${source.url} (added ${new Date().toLocaleDateString()})`,
      style: 'NORMAL_TEXT',
      italic: true,
    },
    { text: note.executiveSummary, style: 'NORMAL_TEXT' },
    ...note.keyTakeaways.map((t) => ({
      text: t,
      style: 'NORMAL_TEXT' as const,
      isBullet: true,
    })),
  ];

  for (const sec of note.sections) {
    blocks.push({ text: sec.heading, style: 'HEADING_3' });
    for (const p of sec.paragraphs) {
      blocks.push({ text: p, style: 'NORMAL_TEXT' });
    }
    for (const b of sec.bullets) {
      blocks.push({ text: b, style: 'NORMAL_TEXT', isBullet: true });
    }
    if (sec.realWorldExample) {
      blocks.push({
        text: `Real-World Example: ${sec.realWorldExample}`,
        style: 'NORMAL_TEXT',
        italic: true,
      });
    }
  }

  const requests = buildInsertRequests(docEndIndex, blocks);
  await googleFetch(`${DOCS_API}/documents/${docId}:batchUpdate`, {
    method: 'POST',
    body: JSON.stringify({ requests }),
  });

  return {
    docUrl: `https://docs.google.com/document/d/${docId}/edit`,
  };
}