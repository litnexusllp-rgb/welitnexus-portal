# Attendance correction approvals

## Before sending a request

Open **Clock → Request a correction** and check the recorded times. Choose
**Correct a recorded punch** to move an existing punch or **Add a missed
punch** if one is missing. The preview checks your proposed change against
your recorded workday. It does not create a request or notify an admin.

If there is a conflict, correct the selection or time. If several punches
need to change together, explain the issue and choose **Send for admin
review**. If attendance changed while you filled out the form, check again
before sending. Other pending requests only affect attendance after approval.

## Reviewing a conflict

From **Clock** or the dashboard’s **Live attendance and corrections** section,
find **Attendance correction requests** and choose **Review**. If a quick
approval conflicts with the recorded sequence, the portal opens review
automatically. Each review covers one request and one employee’s workday.

1. Compare the request and reason with the original punches. The displayed
   timezone belongs to that workday. Use the actual calendar date for a punch
   after midnight.
2. Use the requested time on the correct existing punch, or add a punch if it
   is missing. A request to correct a specific punch keeps that punch’s identity.
   Remove duplicates only after verifying them. Use **Undo** to restore a
   removal before saving. A break request can change only break punches.
3. Review the changes, enter an optional note for the employee, and choose
   **Save & approve**. **Cancel** discards the draft. Other requests for the same
   day stay pending until reviewed separately.

For example, if a break already ends at 7:06 PM and the employee requested a
missing end at 6:38 PM, use 6:38 PM on the existing end if that is the correct
time. If the requested end is already recorded in that minute, review can
confirm it without adding another punch or rounding the recorded seconds.

**Correction history** shows the complete original and approved sequences,
including removed punches, their break details, the reviewer, timestamp and
note. Full timelines start with approvals made after this release. Earlier
audit records are retained. No historical timeline is inferred.

## Data integrity

Employee submissions capture the operation, requested instant and original
event for a targeted edit. A quick approval retains the original neighbor
checks. For older requests without a target, quick approval matches only a
unique event or inserts a missing one. Multiple candidates require review.

Admin review reads the request, workday settings and punches together with
a version identifier. The approval transaction rechecks pending status,
the original edit target and the reviewed version under a SQLite write lock.
If attendance changes during review, reopen the request. If the original edit
target has already changed or disappeared, a fresh request is needed.

Only explicit moves, removals and additions are applied. Moves retain the ID,
metadata and break details. The final sequence must include the requested
punch, keep retained punches in order, pass workday validation and avoid
cross-day overlap. A failed save rolls back all changes, including the
decision, audit and notifications. Reports use the resulting event stream.

The existing `punch_request_changes` table records the primary event and
reviewer. The additive `punch_review_history` table stores both full workday
snapshots in the recorded timezone for quick and reviewed approvals. It
requires no changes to existing events or historical approvals.

Run `npm ci` and `npm test` with Node 20. Tests use local HTTP servers and
temporary databases.
