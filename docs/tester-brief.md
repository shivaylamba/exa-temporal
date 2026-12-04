# Tester brief: 20 minutes, one honest report

Send this page with the repository link to 3–5 developers who have not seen the code. A good mix: one who knows Temporal but not Exa, one who knows Exa but not Temporal, one who knows neither. At least one on macOS, and one on Windows (WSL) if you can.

## What to ask them

> I'd like you to try a small open-source project and time it. It takes about 20 minutes and costs about $0.03 of Exa credit (new Exa accounts include free credit).
>
> 1. Note the time, then clone the repository and follow **only the README's Quickstart**. Don't ask me questions along the way; if you get stuck, write down where and what you tried.
> 2. Note the time when the CLI prints the first completed search (`[searching] 1/3 steps`), and when the report appears.
> 3. Optional: run `npm run demo:crash` and see whether it makes sense to you.
> 4. Open an issue with the **Quickstart feedback** form (Issues → New issue). Please don't paste your API key or `.env`.

## What you need before sending it

- The repository is public, or each tester has been added to it.
- The issue form is in `.github/ISSUE_TEMPLATE/quickstart-feedback.yml`, so it appears once the repository is on GitHub.
- Each tester has an Exa API key from https://dashboard.exa.ai/api-keys. Don't share yours.

## Reading the results

The PRD's target is a first completed search within 5 minutes of cloning. For each report, look at:

| Field | What it tells you |
|---|---|
| Minutes to first search | Against the 5-minute target. Expect people without the Temporal CLI to be slower; that install is outside this repo's control, but the README can make it smoother. |
| Did you finish | Anything other than "Yes" is a bug in the README or the code. |
| Where did you stop | The most useful field. Each distinct place is a README fix or a troubleshooting row. |
| Extras tried | Whether the crash demo lands without explanation. |

To list them:

```bash
gh issue list --label quickstart-feedback --state all
```

Record the results in `docs/validation.md` under the clean-room run.
