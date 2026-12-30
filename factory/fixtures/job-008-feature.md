/factory Improve token-efficient routing based on the job 007 benchmark.

Fix only these issues:

1. Make classification understand negated scope phrases such as:
   - "do not change auth"
   - "without changing billing"
   - "no database changes"
   - "do not touch permissions"
   These words must not raise risk merely because they appear in an explicit exclusion.

2. When a valid human --risk override lowers a false-positive classification, recompute the reviewer set from the overridden risk instead of retaining reviewers selected by the original false HIGH classification.

3. LOW-risk non-security UI/copy jobs should normally use:
   Spec → Build → Code review → Approver/human gate
   and should not launch Security, UI or UX reviewers unless the actual diff raises risk or makes those reviewers relevant.

4. Resolve the documentation inconsistency about whether the approver agent is part of LOW-risk routing. Keep one authoritative rule and test it.

5. Add regression tests using the exact job-007 style request:
   "Change one dashboard sentence without changing auth, billing, permissions, API, database or security-sensitive code."
   It must classify LOW and must not select the security reviewer.

Keep this factory-only.
Do not change Suppoty product behavior.
Do not push.
Stop at waiting for you.
