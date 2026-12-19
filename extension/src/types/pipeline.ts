export interface NormalizedSource {
  sourceType: 'selection' | 'webpage' | 'pdf' | 'youtube' | 'video_audio';
  url: string;
  title: string;
  markdownContent: string;
  wordCount: number;
  capturedAt: string;
}
export interface NoteSection {
  heading: string;
  paragraphs: string[];
  bullets: string[];
  realWorldExample?: string;
}

export interface RelatedDocLink {
  docId: string;
  reason: string;
}

export interface GeneratedNote {
  title: string;
  executiveSummary: string;
  keyTakeaways: string[];
  sections: NoteSection[];
  followUpQuestions: string[];
  relatedDocs?: RelatedDocLink[];
}

export interface DocHeadingSlot {
  heading: string;
  level: number;
  insertIndex: number; // character index at the end of this section
  preview: string;
}

export interface MergePatchOp {
  action: 'insert_into_section' | 'add_new_section';
  targetHeading?: string; // must match an existing heading when action === 'insert_into_section'
  newHeading?: string; // required when action === 'add_new_section'
  paragraphs: string[];
  bullets: string[];
  realWorldExample?: string;
}

export interface MergePlan {
  summaryOfChanges: string;
  operations: MergePatchOp[];
  relatedDocs?: RelatedDocLink[];
}