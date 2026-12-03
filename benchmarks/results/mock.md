# Failure-injection benchmark (mock Exa API, 400 ms per search)

8 searches, one at a time. Generated 2026-12-03T19:01:01.071Z by `npm run bench`.

- **A**: worker/process SIGKILLed while search 5 is in flight (4 answered).
- **B**: SIGKILLed right after search 4 was answered, before anything recorded it.

"Answered twice" = searches Exa answered (and billed) more than once. "Unknown cost" = requests sent and never answered.
Recovery = from the kill to the finished result, including starting a new worker process.

| Scenario | Runner | Requests sent | Answered twice | Billed (reported) | Unknown cost | Finished | Recovery | Total |
|---|---|---|---|---|---|---|---|---|
| A | baseline | 13 | 4 | $0.0600 | 1 | yes | 3.4 s | 5.3 s |
| A | temporal | 9 | 0 | $0.0400 | 1 | yes | 10.4 s | 14.2 s |
| A | temporal+ledger | 9 | 0 | $0.0400 | 1 | yes | 10.2 s | 13.8 s |
| B | baseline | 12 | 4 | $0.0600 | 0 | yes | 3.4 s | 5.3 s |
| B | temporal | 9 | 1 | $0.0450 | 0 | yes | 10.0 s | 13.7 s |
| B | temporal+ledger | 8 | 0 | $0.0400 | 0 | yes | 10.0 s | 13.7 s |
