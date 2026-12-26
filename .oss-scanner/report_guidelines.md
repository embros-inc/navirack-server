# How we would like reports written

In plain English, one root cause per report, one page at most.

1. **Title**: the component, then the effect ("agent/importer: a crafted archive writes outside the site's volume").
2. **Who can do it**: the least privileged role that works (nobody, customer owner, collaborator, technician, site
   container, token, AI access) and any setting it needs.
3. **What they get**: the boundary crossed, in the words of `threat_model.md`, and the data or rights reached.
4. **Where**: file and function, with every other route or agent method that reaches the same flaw.
5. **Proof**: a failing test for `apps/api` (vitest) or `agent` (go test), with the command that runs it. If only the
   command or query that would be run can be shown, say so.
6. **Fix**: the smallest correct change, and what it could break.

Say what was run and what was only read in the code. No general advice, no scores without the reasoning.
