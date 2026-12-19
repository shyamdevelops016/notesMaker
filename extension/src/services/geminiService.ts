import type {
  DocHeadingSlot,
  GeneratedNote,
  MergePlan,
  NormalizedSource,
} from '../types/pipeline';

const MODEL_FALLBACK_CHAIN = ['gemini-3.8-flash', 'gemini-3.5-flash-lite'] as const;

async function callGeminiJson<T>(
  apiKey: string,
  systemPrompt: string,
  userPrompt: string
): Promise<{ data: T; modelUsed: string }> {
  const key = apiKey.trim();
  if (!key) {
    throw new Error('Missing Gemini API key. Add it in Settings first.');
  }

  let lastError = 'Unknown Gemini API error';

  for (const model of MODEL_FALLBACK_CHAIN) {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key,
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemPrompt }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: userPrompt }],
            },
          ],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json',
          },
        }),
      }
    );

    if (resp.status === 503 || resp.status === 429) {
      lastError = `${model} returned HTTP ${resp.status}`;
      continue;
    }

    if (!resp.ok) {
      const errText = await resp.text().catch(() => '');
      throw new Error(`Gemini (${model}) failed (HTTP ${resp.status}): ${errText}`);
    }

    const json = (await resp.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };

    const rawText = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!rawText) {
      throw new Error(`Gemini (${model}) returned an empty response.`);
    }

    try {
      return { data: JSON.parse(rawText) as T, modelUsed: model };
    } catch {
      throw new Error(`Gemini (${model}) returned invalid JSON.`);
    }
  }

  throw new Error(`All Gemini models unavailable (${lastError}). Try again shortly.`);
}

export async function synthesizeNewNote(
  apiKey: string,
  source: NormalizedSource,
  existingDocs: Array<{ id: string; name: string }> = []
): Promise<{ note: GeneratedNote; modelUsed: string }> {
  const systemPrompt = `You are a PhD-level tutor creating crystal-clear, structured study notes.
Ground every claim strictly in the provided source material. Do not invent facts or citations.
Explain complex ideas intuitively and include concrete real-world examples where helpful.
If any of the user's Existing Notes in the same folder are genuinely related to this source, include them in "relatedDocs" using ONLY their exact "docId" from the list. If none are relevant, return an empty array [].
Return ONLY valid JSON matching this exact schema:
{
  "title": "Concise, descriptive note title",
  "executiveSummary": "2-3 sentence high-level synthesis",
  "keyTakeaways": ["bullet 1", "bullet 2", "bullet 3"],
  "sections": [
    {
      "heading": "Section Title",
      "paragraphs": ["Clear explanation paragraph"],
      "bullets": ["Key detail or step"],
      "realWorldExample": "Optional concrete real-world example"
    }
  ],
  "followUpQuestions": ["Deepening question 1", "Deepening question 2"],
  "relatedDocs": [
    { "docId": "exact_id_from_list", "reason": "Short 1-line connection" }
  ]
}`;

  const docsCatalog =
    existingDocs.length > 0
      ? existingDocs.map((d) => `- docId: "${d.id}" | Title: "${d.name}"`).join('\n')
      : '(None)';

  const clippedContent = source.markdownContent.slice(0, 60000);
  const userPrompt = `Source Type: ${source.sourceType}
Title: ${source.title}
URL: ${source.url}

Existing Notes in Folder:
${docsCatalog}

Content:
${clippedContent}`;

  const { data, modelUsed } = await callGeminiJson<GeneratedNote>(
    apiKey,
    systemPrompt,
    userPrompt
  );
  return { note: data, modelUsed };
}

export async function planSmartMerge(
  apiKey: string,
  docTitle: string,
  existingHeadings: DocHeadingSlot[],
  source: NormalizedSource,
  existingDocs: Array<{ id: string; name: string }> = []
): Promise<{ plan: MergePlan; modelUsed: string }> {
  const systemPrompt = `You are a PhD-level tutor updating an existing Google Doc with new source material.
Given the existing document's section headings and brief previews, decide where each new insight belongs.
- Use "insert_into_section" when new info deepens an existing section (targetHeading MUST match an existing heading verbatim).
- Use "add_new_section" only when the source introduces a genuinely new subtopic.
- Do not repeat information already covered in the preview.
- If any other Existing Notes in the folder are genuinely related to the new source, include them in "relatedDocs" using ONLY their exact "docId" from the list (otherwise []).
Return ONLY valid JSON matching this exact schema:
{
  "summaryOfChanges": "1-2 sentence summary of what will be added and where",
  "operations": [
    {
      "action": "insert_into_section" | "add_new_section",
      "targetHeading": "Exact existing heading (for insert_into_section)",
      "newHeading": "New section title (for add_new_section)",
      "paragraphs": ["New explanation paragraph"],
      "bullets": ["New concise bullet"],
      "realWorldExample": "Optional concrete real-world example"
    }
  ],
  "relatedDocs": [
    { "docId": "exact_id_from_list", "reason": "Short 1-line connection" }
  ]
}`;

  const outlineText = existingHeadings
    .map((h, i) => `${i + 1}. [H${h.level}] ${h.heading}\n   Preview: ${h.preview}`)
    .join('\n');

  const docsCatalog =
    existingDocs.length > 0
      ? existingDocs.map((d) => `- docId: "${d.id}" | Title: "${d.name}"`).join('\n')
      : '(None)';

  const clippedContent = source.markdownContent.slice(0, 60000);
  const userPrompt = `Existing Document Title: ${docTitle}

Existing Sections:
${outlineText || '(No existing headings)'}

Other Existing Notes in Folder:
${docsCatalog}

New Source (${source.sourceType}):
Title: ${source.title}
URL: ${source.url}

Content:
${clippedContent}`;

  const { data, modelUsed } = await callGeminiJson<MergePlan>(
    apiKey,
    systemPrompt,
    userPrompt
  );
  return { plan: data, modelUsed };
}