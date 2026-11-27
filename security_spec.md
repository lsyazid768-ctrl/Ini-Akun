# Security Specification — AlfaLearning Q&A Bank & Packed Cloud Bundles

## 1. Data Invariants
1. **Default Deny**: All unspecified paths under `/databases/{database}/documents` are denied (`read, write: if false`).
2. **Verified Admin Writes**: Only authenticated users with `email_verified == true` who are either the verified bootstrap admin (`lsyazid768@gmail.com`) or listed in `/admins/{uid}` may create, update, or delete `/qa_bank/{qaId}` or `/qa_bundles/{bundleId}` documents.
3. **Strict Schema & Bounds (`qa_bank` & `qa_bundles`)**:
   - Every `/qa_bank/{qaId}` document must contain exact allowed/required keys (`question`, `answer`, `choices`, `matchMode`, `isActive`, `sourceUrl`, `createdBy`, `createdAt`, `updatedAt`), enforce `question` (1..2000 chars), `answer` (1..2000 chars), `sourceUrl` (0..500 chars), `choices` list (max 10 items), and `matchMode` in `['smart', 'exact']`.
   - Every `/qa_bundles/{bundleId}` document must contain exact allowed/required keys (`title`, `items`, `itemCount`, `isActive`, `sourceUrl`, `createdBy`, `createdAt`, `updatedAt`), enforce `title` (1..200 chars), `items` native list bounded to `1..500` items with first-item map shape validation (`q`, `a`, `m`, optional `act` bool), `itemCount == items.size()`, and `sourceUrl` (0..500 chars).
4. **Temporal & Ownership Immutability**: `createdAt` must equal `request.time` on create and remain unchanged on update; `updatedAt` must equal `request.time` on create and update; `createdBy` must equal `request.auth.uid` on create and remain immutable on update.
5. **Active-Only Public Play Reads & Zero Blanket Inactive List**: No `get()` or `exists()` calls inside `allow list`. Active Q&A bundles/entries (`resource.data.isActive == true`, containing zero PII) are readable during Play mode in published apps; inactive/draft documents are strictly restricted to their creator or verified bootstrap admin.
6. **Privilege Escalation Prevention**: Users cannot create or modify their own `/admins/{uid}` document; only the verified bootstrap admin may create or delete admin grants, and `/admins/{uid}` stores no PII (`email`).

## 2. The "Dirty Dozen" Adversarial Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated Inactive Read/List**: Anonymous request `get` or `list` of inactive `/qa_bundles` (`isActive == false`) -> DENIED.
2. **Unauthenticated Write**: Anonymous request `create /qa_bank/q1` -> DENIED.
3. **Unverified Admin Email Spoof**: Signed-in user with `email: "lsyazid768@gmail.com"` and `email_verified: false` attempting `create /qa_bank/q2` or `create /qa_bundles/b1` -> DENIED.
4. **Non-Admin Student Write**: Signed-in verified non-admin user attempting `create /qa_bank/q3` or `create /qa_bundles/b2` -> DENIED.
5. **Self-Assigned Admin Escalation**: Non-admin user creating `/admins/<ownUid>` with `{ uid: ownUid, role: "admin" }` -> DENIED.
6. **Shadow / Ghost Field Injection**: Admin creating `/qa_bank/q4` or `/qa_bundles/b3` with an extra field `{ ..., isVerified: true }` -> DENIED.
7. **Owner Spoofing**: Admin creating `/qa_bank/q5` or `/qa_bundles/b4` with `createdBy: "anotherUserUid"` -> DENIED.
8. **Backdated Timestamp Spoofing**: Admin creating `/qa_bank/q6` with client-supplied past `createdAt` instead of `request.time` -> DENIED.
9. **Immortal Field Tampering on Update**: Admin updating `/qa_bank/q1` or `/qa_bundles/b1` trying to mutate `createdBy` or `createdAt` -> DENIED.
10. **Denial-of-Wallet Oversized Question/ID**: Admin creating `/qa_bank/<200-char-invalid-id>` or `question` > 2000 chars -> DENIED.
11. **Unbounded Array / Invalid Bundle Item Type**: Admin creating `/qa_bank/q7` with 11 choices or `/qa_bundles/b5` with >500 items or invalid `items[0]` shape (`items: [12345]`) -> DENIED.
12. **Blanket Inactive List Scrape**: Non-admin signed-in user attempting to read inactive `/qa_bank` or `/qa_bundles` docs -> DENIED.
