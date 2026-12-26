# Station 11-Runtime Golden Corpus (G2 Oracle)

100% synthetic, deterministic JSONL golden corpus holding the Pion runtime parsers (`pion/station/packages/parse_*`, `pion/station/packages/sessions_*`), actor steer/unread/chat_post semantics, and `dirsync` invariants to what the Node station they took over from did.

## Sanitization Policy

- **Zero real data**: no real employee emails, real accounts, real session IDs, real workspace IDs, or real tokens.
- Use only synthetic identifiers such as `lin@example.com`, `alex@example.com`, `test-ws-01`, `s-test-01`, `tok_synthetic_01`, and `https://api.example.invalid/v1`.
- `station/test/golden-corpus-gates.test.ts` runs an automated sanitization scanner over itself, every file in `station/test/golden-corpus/`, and `station/side/pion-scale-gate.test.ts` on every test run.

## Normalization Rules

When comparing actual parser/actor output against expected golden events:

1. **Allowed normalizations** (via `normalizeEvents` in `schema.ts`):
   - Adjacent `live` `delta` events for the same `(id, field)` with no `tokens` field may be coalesced into one delta (matching `DELTAS_MS` batching in `sessions_agents`).
   - Ephemeral runtime timestamps (`startedAt`, `ts`, `at`) and synthetic turn/request IDs (`turn`, `requestId`) may be normalized to canonical placeholders when marked volatile.
2. **Strict assertions** (never relaxed):
   - Exact causal ordering of `turnStarted`, `live` step `start`/`end`/`phase`/`plan`, `toolsLost`, `compacted`, `kept`, and `turnEnded`.
   - Exact `TurnOutcome` (`completed` / `aborted` / `failed` + exact `FailureReason`).
   - Exact `steer` -> `unread` -> held `chat_post` -> `unread` cleared -> released `chat_post` sequence.

## Running

The corpus's own rules (sanitization, a case for every runtime, the comparison itself):

```bash
node --test station/test/golden-corpus-gates.test.ts
```

The Pion station's parsers and actors against it, `golden_corpus_parity_test.pion` and `golden_corpus_sanitize_parity_test.pion` in `pion/station-host/host_sessions/src/`:

```bash
pionc test --json pion/station-host
```
