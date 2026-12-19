import type { NormalizedSource } from '../types/pipeline';

interface ActiveRecording {
  recorder: MediaRecorder;
  stream: MediaStream;
  audioCtx: AudioContext;
  chunks: Blob[];
  tabTitle: string;
  tabUrl: string;
}

let activeRecording: ActiveRecording | null = null;

function formatTime(seconds: number): string {
  const totalSec = Math.floor(seconds);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}:${s.toString().padStart(2, '0')}`;
}

export async function startTabAudioCapture(): Promise<void> {
  if (activeRecording) {
    throw new Error('A recording is already in progress.');
  }

  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url) {
    throw new Error('No active tab found to record.');
  }

  // Request a tabCapture stream ID for the active tab
  const streamId = await new Promise<string>((resolve, reject) => {
    browser.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
      if (browser.runtime.lastError || !id) {
        reject(
          new Error(
            browser.runtime.lastError?.message ||
              'Failed to get tab audio stream ID.'
          )
        );
      } else {
        resolve(id);
      }
    });
  });

  // Open the tab's audio stream via getUserMedia
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    } as MediaTrackConstraints,
    video: false,
  });

  // Pass audio through to speakers so the tab isn't muted while recording
  const audioCtx = new AudioContext();
  const sourceNode = audioCtx.createMediaStreamSource(stream);
  sourceNode.connect(audioCtx.destination);

  // Record as lightweight Opus WebM (~32kbps => ~240KB/min, well under Groq's 25MB limit)
  const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    ? 'audio/webm;codecs=opus'
    : 'audio/webm';

  const recorder = new MediaRecorder(stream, {
    mimeType,
    audioBitsPerSecond: 32000,
  });

  const chunks: Blob[] = [];
  recorder.ondataavailable = (e) => {
    if (e.data.size > 0) chunks.push(e.data);
  };

  recorder.start(1000);

  activeRecording = {
    recorder,
    stream,
    audioCtx,
    chunks,
    tabTitle: tab.title || 'Recorded Video',
    tabUrl: tab.url,
  };
}

export async function stopAndTranscribeTabAudio(
  groqKey: string
): Promise<NormalizedSource> {
  if (!activeRecording) {
    throw new Error('No active recording to stop.');
  }
  if (!groqKey.trim()) {
    throw new Error('Missing Groq API key. Add it in Settings first.');
  }

  const current = activeRecording;
  activeRecording = null;

  // Stop MediaRecorder and wait for final data chunk
  const audioBlob = await new Promise<Blob>((resolve) => {
    current.recorder.onstop = () => {
      const blob = new Blob(current.chunks, {
        type: current.recorder.mimeType || 'audio/webm',
      });
      resolve(blob);
    };
    current.recorder.stop();
  });

  // Release mic/tab stream and AudioContext
  current.stream.getTracks().forEach((t) => t.stop());
  await current.audioCtx.close().catch(() => {});

  if (audioBlob.size === 0) {
    throw new Error('Recorded audio was empty. Make sure the video is playing.');
  }

  // Send to Groq Whisper Large V3 Turbo with verbose_json for timestamps
  const formData = new FormData();
  formData.append('file', audioBlob, 'recording.webm');
  formData.append('model', 'whisper-large-v3-turbo');
  formData.append('response_format', 'verbose_json');

  const resp = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${groqKey.trim()}`,
    },
    body: formData,
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Groq Whisper failed (HTTP ${resp.status}): ${errText}`);
  }

  const json = (await resp.json()) as {
    text?: string;
    segments?: Array<{ start?: number; text?: string }>;
  };

  const lines =
    Array.isArray(json.segments) && json.segments.length > 0
      ? json.segments
          .map((seg) => {
            const text = (seg.text || '').trim();
            return text ? `[${formatTime(seg.start ?? 0)}] ${text}` : '';
          })
          .filter(Boolean)
      : json.text?.trim()
        ? [json.text.trim()]
        : [];

  if (lines.length === 0) {
    throw new Error('Groq Whisper returned an empty transcript.');
  }

  const markdownContent = lines.join('\n');
  const wordCount = markdownContent.split(/\s+/).filter(Boolean).length;

  return {
    sourceType: 'video_audio',
    url: current.tabUrl,
    title: current.tabTitle,
    markdownContent,
    wordCount,
    capturedAt: new Date().toISOString(),
  };
}