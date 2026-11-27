/**
 * Security Rules Specification Verification Matrix (Dirty Dozen)
 * Documents the 12 adversarial payloads evaluated against firestore.rules
 * covering /qa_bank, /qa_bundles, and /admins.
 */

export interface SecurityTestCase {
  id: string;
  description: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  auth: { uid: string; email?: string; email_verified?: boolean } | null;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: SecurityTestCase[] = [
  {
    id: 'DD-01',
    description: 'Unauthenticated user attempts to read an inactive qa_bundles doc',
    operation: 'get',
    path: '/qa_bundles/inactive-b',
    auth: null,
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-02',
    description: 'Unauthenticated user attempts to create a qa_bank entry',
    operation: 'create',
    path: '/qa_bank/q1',
    auth: null,
    payload: { question: 'Q', answer: 'A' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-03',
    description: 'Spoofed bootstrap admin email without email_verified=true',
    operation: 'create',
    path: '/qa_bundles/b1',
    auth: { uid: 'spoof-1', email: 'lsyazid768@gmail.com', email_verified: false },
    payload: {
      title: 'Bundle Palsu',
      items: [{ q: 'Soal', a: 'A', m: 'smart' }],
      itemCount: 1,
      isActive: true,
      sourceUrl: '',
      createdBy: 'spoof-1',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-04',
    description: 'Verified non-admin user attempts to create qa_bundles entry',
    operation: 'create',
    path: '/qa_bundles/b2',
    auth: { uid: 'student-1', email: 'student@example.com', email_verified: true },
    payload: {
      title: 'Bundle Siswa',
      items: [{ q: 'Soal', a: 'Jawaban', m: 'smart' }],
      itemCount: 1,
      isActive: true,
      sourceUrl: '',
      createdBy: 'student-1',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-05',
    description: 'Non-admin user attempts self-promotion in /admins/{uid}',
    operation: 'create',
    path: '/admins/student-1',
    auth: { uid: 'student-1', email: 'student@example.com', email_verified: true },
    payload: { uid: 'student-1', role: 'admin', createdBy: 'student-1' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-06',
    description: 'Shadow/ghost field injected into qa_bundles create payload',
    operation: 'create',
    path: '/qa_bundles/b3',
    auth: { uid: 'admin-1', email: 'lsyazid768@gmail.com', email_verified: true },
    payload: {
      title: 'Bundle',
      items: [{ q: 'Soal', a: 'Jawaban', m: 'smart' }],
      itemCount: 1,
      isActive: true,
      sourceUrl: '',
      createdBy: 'admin-1',
      extraGhostField: true,
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-07',
    description: 'Owner spoofing: createdBy does not match request.auth.uid',
    operation: 'create',
    path: '/qa_bank/q5',
    auth: { uid: 'admin-1', email: 'lsyazid768@gmail.com', email_verified: true },
    payload: {
      question: 'Soal',
      answer: 'Jawaban',
      choices: [],
      matchMode: 'smart',
      isActive: true,
      sourceUrl: '',
      createdBy: 'other-uid',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-08',
    description: 'Client-supplied timestamp fails request.time equality check',
    operation: 'create',
    path: '/qa_bank/q6',
    auth: { uid: 'admin-1', email: 'lsyazid768@gmail.com', email_verified: true },
    payload: {
      question: 'Soal',
      answer: 'Jawaban',
      choices: [],
      matchMode: 'smart',
      isActive: true,
      sourceUrl: '',
      createdBy: 'admin-1',
      createdAt: '2020-01-01T00:00:00Z',
      updatedAt: '2020-01-01T00:00:00Z',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-09',
    description: 'Update attempts to mutate immutable createdBy field on qa_bundles',
    operation: 'update',
    path: '/qa_bundles/b1',
    auth: { uid: 'admin-1', email: 'lsyazid768@gmail.com', email_verified: true },
    payload: { createdBy: 'another-uid' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-10',
    description: 'Oversized question (>2000 chars) rejected by size bounds',
    operation: 'create',
    path: '/qa_bank/q10',
    auth: { uid: 'admin-1', email: 'lsyazid768@gmail.com', email_verified: true },
    payload: {
      question: 'X'.repeat(2005),
      answer: 'A',
      choices: [],
      matchMode: 'smart',
      isActive: true,
      sourceUrl: '',
      createdBy: 'admin-1',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-11',
    description: 'Invalid bundle item type or exceeding 500 items rejected',
    operation: 'create',
    path: '/qa_bundles/b5',
    auth: { uid: 'admin-1', email: 'lsyazid768@gmail.com', email_verified: true },
    payload: {
      title: 'Bad Bundle',
      items: [12345],
      itemCount: 1,
      isActive: true,
      sourceUrl: '',
      createdBy: 'admin-1',
    },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 'DD-12',
    description: 'Non-admin user attempts to read inactive bundle document',
    operation: 'get',
    path: '/qa_bundles/inactive-b',
    auth: { uid: 'student-1', email: 'student@example.com', email_verified: true },
    expected: 'PERMISSION_DENIED',
  },
];
