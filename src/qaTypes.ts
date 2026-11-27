export const QA_LIMITS = {
  QUESTION_MIN: 1,
  QUESTION_MAX: 2000,
  ANSWER_MIN: 1,
  ANSWER_MAX: 2000,
  CHOICE_MAX: 500,
  CHOICES_MAX_ITEMS: 10,
  SOURCE_URL_MAX: 500,
  TITLE_MAX: 200,
  BUNDLE_MAX_ITEMS: 500,
  ID_MAX: 128,
  ID_REGEX: /^[a-zA-Z0-9_-]+$/,
} as const;

export type MatchMode = 'smart' | 'exact';

export interface QaEntry {
  id: string;
  question: string;
  answer: string;
  choices: string[];
  matchMode: MatchMode;
  isActive: boolean;
  sourceUrl: string;
  createdBy: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  cloudDocType?: 'bundle' | 'single';
  cloudBundleId?: string;
  cloudBundleIndex?: number;
}

export interface BulkQaInputRow {
  question: string;
  answer: string;
  choices?: string[];
  matchMode?: MatchMode;
  isActive?: boolean;
}
