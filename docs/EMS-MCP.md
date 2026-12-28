# LIT Nexus EMS assistant connections

Both owners can connect independently to **https://portal.welitnexus.com/mcp**. The endpoint uses Streamable HTTP and OAuth. It runs in the existing EMS service and reads the same database. It requires no model key or second worker.

## Connect

1. Sign in to your owner account at [EMS](https://portal.welitnexus.com/admin) in the browser you use to authorize integrations.
2. In ChatGPT, connect the private LIT Nexus EMS plugin and enable it for your dot if offered. In Claude, add a custom connector with the server URL above and choose automatic client registration. Use OAuth without manually entering a client ID or secret. Do not paste an EMS password into either assistant.
3. On the EMS page, check the named assistant and signed-in owner. If prompted to verify, open the sign-in link in a new tab, finish sign-in and return to choose Continue. Confirm the password only on portal.welitnexus.com. Cancel any request you did not start. If the prompt expired, restart the connection from the assistant.
4. Try “Give me the EMS daily brief with the time of the report” and compare with the portal. Confirm access on each assistant separately before setting up recurring work. Background access depends on the host product.
5. Open [AI connections](https://portal.welitnexus.com/mcp/connections) to review recent activity or disconnect an individual grant. Signing out of the web portal does not disconnect assistants. Disconnecting cannot remove answers already returned to a provider.

## Data and limits

All report tools require owner-approved `ems.read`. It includes payroll and client billing. Existing grants remain read-only. When `EMS_MCP_APPROVALS_ENABLED=1` is configured, owners may separately consent to `ems.leave.approve` in their assistant's OAuth connection. This adds only approval of existing pending leave and short-day requests, not rejection, new leave, attendance changes, direct salary adjustments, settings, payroll execution, or payments. Refreshing an old read-only grant cannot elevate its scope. The owner must explicitly direct each approval, and the host should ask for confirmation before invoking write tools.

The leave calendar supplies the employee ID and distinct request ID, exact dates, leave kind, and short-day duration, time zone and start time. Match those details before invoking an approval. Normal EMS validation applies: an expired short day cannot be approved, and changed, absent or previously decided requests cannot be approved again. The service records the owner, provider, request and employee IDs, tool, IP and time in the audit log and uses the same employee notification and balance updates as the admin console. No tokens, reasons or salaries are logged.

| Tool | Contents |
| --- | --- |
| ems_daily_brief | Current shifts, approved leave today and counts of pending items and overdue EMS tasks |
| ems_attendance | Current shifts with open and review flags in the employee's time zone |
| ems_punch_requests | Oldest 100 pending corrections without reasons |
| ems_leave_calendar | Up to 200 leave and 200 short-day requests overlapping the month |
| ems_approve_leave | Approve one exact existing pending leave request (separate write consent required) |
| ems_approve_short_day | Approve one exact existing pending, unexpired short day (separate write consent required) |
| ems_leave_balances | Current annual balances and monthly regular leave |
| ems_payroll | EMS salary worksheet, unresolved cases, latest recorded payment per employee and differences |
| ems_tasks | Up to 100 open EMS tasks, sorted by due date |
| ems_client_activity | Up to 200 tracked time groups and 200 invoiced client and currency groups |

For monthly reports use `month` in YYYY-MM format, 2000–2099. The default is the current office month. For individual salary detail supply the numeric `employee_id`. Divide paise by 100 to display rupees. Check the period state and review count before quoting totals. Unresolved amounts are excluded. A missing payment entry does not prove nonpayment. Invoice subtotals exclude drafts, void invoices and taxes. Compare like currencies only. Closed timers are clipped to the office month. Cost allocation and profitability are outside this report.

## Operations

- The service uses the canonical HTTPS origin above, behind the portal's trusted proxy. It supports the ChatGPT stable callback and the Claude web callback only. To onboard another platform, review and allow its exact callback, extend the consent CSP, and add integration tests. Never use a wildcard redirect.
- Owner permission and account session version are checked at issuance, refresh and use. Consent prompts expire after five minutes or a process restart. One-time authorization codes last two minutes. Bearer tokens last up to one hour. Rotating refresh tokens expire with the grant after 30 days. Reconnect for another term.
- The three additive SQLite tables store public client registrations, grants and spent refresh token digests. Credentials are stored as one-way digests. After restoring an old backup, invalidate restored grants before enabling connections. Set `EMS_MCP_DISABLED=1` to suspend all connector routes. Keep the existing HTTPS and trusted proxy configuration.
- To disable approval tools without disrupting reporting, set `EMS_MCP_APPROVALS_ENABLED=0`. To enable, configure the assistant OAuth client to request `ems.read ems.leave.approve` and require the owner to approve the consent screen; verify a former read-only grant is denied when calling an approval. Never test on a real employee request without the owner's instruction.
- Run `node --test test/mcp.test.js` for the isolated two-owner test and `npm test` for the full suite. Production discovery should return JSON at `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`. An unauthenticated GET to `/mcp` returns 401. Hosts may discover static report schemas before consent. An unauthenticated `tools/call` returns only an OAuth linking challenge. No report runs until the server validates the owner grant.

