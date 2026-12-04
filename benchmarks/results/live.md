# Failure-injection benchmark (live Exa API)

6 searches, one at a time. Generated 2026-12-04T13:14:50.211Z by `npm run bench -- --live`.

- **A**: worker/process SIGKILLed while search 4 is in flight (3 answered).
- **B**: SIGKILLed right after search 3 was answered, before anything recorded it.

"Answered twice" = searches Exa answered (and billed) more than once. "Unknown cost" = requests sent and never answered.
Recovery = from the kill to the finished result, including starting a new worker process.

| Scenario | Runner | Requests sent | Answered twice | Billed (reported) | Unknown cost | Finished | Recovery | Total |
|---|---|---|---|---|---|---|---|---|
| A | baseline | 10 | 3 | $0.0630 | 1 | yes | 6.0 s | 10.4 s |
| A | temporal | 7 | 0 | $0.0420 | 1 | yes | 9.8 s | 12.9 s |
| A | temporal+ledger | 7 | 0 | $0.0420 | 1 | yes | 9.6 s | 13.0 s |
| B | baseline | 9 | 3 | $0.0630 | 0 | yes | 1.4 s | 2.3 s |
| B | temporal | 7 | 1 | $0.0490 | 0 | yes | 9.6 s | 13.1 s |
| B | temporal+ledger | 6 | 0 | $0.0420 | 0 | yes | 9.4 s | 12.6 s |
