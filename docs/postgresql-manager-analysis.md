# Manager analysis on PostgreSQL

When PostgreSQL is selected, analysis captures one immutable reporting collection from one authoritative database snapshot. Sales and historical sales receive that collection's directory explicitly. The request checks the logical reporting version before and after extraction; a changed generation or source revision returns a conflict instead of publishing mixed data. No process environment variable is changed and no legacy SQLite runtime is initialized by this path.

The disposable collection retains the existing report algorithms, monthly-import precedence, full-month historical coverage, warehouse scope, returns and unknown amounts. It is a rebuildable cache, never an authoritative fallback. Team and partner metadata use explicit PostgreSQL statements through the application gateway. Selected JSON fields preserve the application JSON contract, and the existing privacy filters and extraction limits still apply.

Run `node tools/test-manager-ai-analysis-projection.mjs` for explicit-directory and logical-version behavior. The existing analysis-data and historical-sales suites cover source precedence, scope, missing values and privacy with synthetic SQLite data. These tests do not establish a live PostgreSQL migration or application deployment qualification.
