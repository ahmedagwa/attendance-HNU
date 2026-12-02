# Staff workbook and numbered-session workflow

## Cohort rules

- Group 1 contains Sections 1, 2 and 3.
- Group 2 contains Sections 4, 5 and 6.
- A teaching assistant opens one physical meeting for one section.
- A professor opens one physical meeting for one complete group (all enrolled sections in that group).
- The uploaded workbook must contain every student enrolled in the subject exactly once, with a university ID, Group No. and Section No. column. Headers are detected by name, not by column position.
- Every section must map to its corresponding group. The import is all-or-nothing.

## Physical meeting vs. numbered teaching session

A physical meeting is one actual class occurrence with its own QR code, date, dashboard, attendance records and CSV export. A numbered teaching session is the shared workbook column, scoped independently to one teaching-staff account and one subject.

For example, a TA can create Session 1 and hold Section 1 on Monday, Section 2 on Tuesday and Section 3 on Wednesday. Those three meetings write to the same `Session 1` column, but each meeting changes only the rows for its section. A professor can do the same for Group 1 and Group 2. A cohort cannot be added twice to the same numbered session because one cell cannot represent two separate attendance outcomes.

Closing a physical meeting does not close its numbered session. The staff member can continue that numbered session for another section/group. Starting a new numbered session closes the previous open numbered session for that same staff member and subject only. It also closes any still-active physical meetings under it, syncs all its closed meetings to the workbook, and fills all remaining blank cells in its Session N column with numeric zero. The previous Continue option then disappears.

Workbook finalization waits if any earlier meeting could not be synchronized. The staff member can retry the pending workbook update. Manual attendance corrections and resolved attendance reviews after finalization rewrite the same Session N cell; they do not reopen the numbered session.

## Attendance values

| Dashboard state | Workbook / CSV |
|---|---:|
| Present | `1` |
| Late | `1` |
| Absent | `0` |
| Rejected | `0` |
| Review still pending | blank until logical-session finalization; then `0` |

The dashboard continues showing its full statuses, including Late and Needs review. Only the workbook and CSV use binary attendance.

## Numbering and privacy

Session numbering and workbook columns are independent for each `(staff user, subject)` pair. A staff member's Session 1 in one subject does not close or affect their sessions in another subject. Another TA or professor has a separate workbook and separate numbering even for the same subject. Only the staff member who uploaded the workbook and opened the meeting can update that workbook; administrators retain their existing oversight privileges.
