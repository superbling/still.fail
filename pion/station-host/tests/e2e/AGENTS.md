# Station host end-to-end tests

## rows_parity

`rows-parity.test.ts` and `rows-parity-handover.test.ts` give the last release on Node and this host the same events and
compare what each did (`rows-parity-compare.ts`), held to `rows-parity-baseline.json`.

- A red rows_parity belongs to the pull request that turned it red: this host changed what it does. The judge
  is a release and never changes: this host follows it, or the pull request carries a commit that shortens the baseline.
- For existing events/scenarios the baseline only shrinks: never add an entry to turn a test green. The one exception is
  a pull request that adds new events/scenarios to rows_parity itself, which may add entries strictly for those new
  scenarios (each with its reason and tier, reviewed by the cutover owners). A table or column only this host has is no
  difference, nor is a note on how agents work written since the judge, which is held to its exact words and to being told once.
- `member-route-matrix-parity.test.ts` asks the Pion station what the Node station's member door was asked, and
  `member-routes-by-node.json` holds that station's answers. Never edit an answer to turn a test green. PRs that edit the
  member gates select `station-host-token`, which asks it, directly. Pushes still follow the workflow's narrower path filter (#10484).
- A new member route goes into `member-routes-pion-only.json` in its own pull request, with what a read-only member and
  a member are answered (`member_routes_check.py` refuses one no list has). It goes under `not_asked` only where the
  test cannot ask it, and a write a read-only member is let through says why under `viewer_may`.
- Who holds the other engine's old behavior to be the bug takes it to the Pion station's cutover owners, and the pull
  request does not merge until they rule.
- The cutover owners keep the baseline and the comparer, and say when the `station-host-rows-parity` CI job goes. It does
  not go with the Node station's sources: its judge is fetched whole (`scripts/last-node-release.sh`).
