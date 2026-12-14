# Sample set

Six policy documents and 39 questions with known answers, to check NUSAskify with.

The documents were written for this purpose. Every situation the assignment asks about is in the set, and the numbers that matter differ from document to document, so an answer shows which document it came from.

## Documents

`manifest.json` lists them with the metadata they are uploaded with.

| File | Tenant | Document | In effect | In the set for |
|---|---|---|---|---|
| `remote-work-policy.docx` | `nus-hr` | Remote Work Policy v1 | from 2025-01-01 | Says "remote work", never "work from home". The rule and its exception are in two sections. |
| `annual-leave-policy-v1.pdf` | `nus-hr` | Annual Leave Policy v1 | 2024-01-01 to 2025-12-31 | The expired version. |
| `annual-leave-policy-v2.pdf` | `nus-hr` | Annual Leave Policy v2 | from 2026-01-01 | The version in effect: the same text as v1 with other numbers. |
| `travel-expense-policy.docx` | `nus-hr` | Travel Expense Policy v1 | from 2025-06-01 | A second subject, for "only document A selected, question about document B". |
| `it-security-handbook.docx` | `nus-hr` | IT Security Handbook v1 | from 2025-01-01 | Running text without headings or paragraphs. Here the two ways of chunking differ most. |
| `acme-annual-leave-policy.pdf` | `acme` | Annual Leave Policy v1 | from 2025-01-01 | Another tenant's policy on the same subject. |

The numbers that tell the source of an answer:

| | `nus-hr`, v1 (expired) | `nus-hr`, v2 (in effect) | `acme` |
|---|---|---|---|
| Days of annual leave per year | 12 | 14 | 20 |
| Unused days carried over | 3, until 31 January | 5, until 31 March | 10, until 30 June |

An answer of 12 for `nus-hr` came from the expired version; an answer of 20 came from the other tenant.

No document covers sick leave, maternity leave, bonuses, parking, the dress code or pets: the questions about those must get "not enough information".

## Questions

`questions.json` holds the questions, grouped by what they check:

| Scenario | Questions | In the assignment |
|---|---|---|
| Question worded differently from the document | 7 | TC1, TC2 |
| Question not covered by any document | 8 | TC3 |
| Expired version and current version both uploaded | 3 | TC4 |
| Another tenant | 4 | TC5 |
| Only document A selected, question about document B | 3 | TC6 |
| An answer that needs two chunks, each to be cited | 3 | TC7 |
| Another chunk looks more like the question than the right one | 7 | TC8 |
| Document without headings or paragraphs | 4 | chunking comparison |

One question looks like this:

```json
{
  "scenario": "expired-version",
  "tenant": "nus-hr",
  "documents": ["leave-v1", "leave-v2"],
  "question": "How many days of annual leave do I get?",
  "expect": "answer",
  "find": [{ "in": "leave-v2", "text": "entitled to 14 days of paid annual leave" }],
  "answer": ["\\b14\\b"],
  "not_answer": ["\\b12\\b"]
}
```

| Field | Meaning |
|---|---|
| `tenant` | Who asks (the `X-Tenant-Id` header). |
| `documents` | The documents that are selected: keys from the manifest, `"own"` for every sample document of the tenant, or `"every-tenant"` for those of all tenants. |
| `expect` | `"answer"`, or `"no-answer"` when the result must be "not enough information". |
| `find` | A piece of text from each chunk the answer needs, and the document it is in. It tells whether retrieval found the right chunk. |
| `answer`, `not_answer` | Patterns a right answer matches, and patterns it must not match. |

## Run it

The API must be running (`pnpm db:up`, then `pnpm dev`).

```sh
pnpm samples:load         # upload the six documents; those already there are left alone
pnpm samples:questions    # ask the 39 questions, about a minute and a half
```

`pnpm samples:questions` reports three things:

1. **Retrieval.** For each question that has an answer: at which place is the chunk that holds it, for each way of chunking.
2. **Answers.** Right, wrong, or "not enough information". For a wrong one it says where it went wrong: a *retrieval error* when the right chunk did not reach the chat model, a *generation error* when it did and the answer is still wrong.
3. **Filters.** Whether any question got a chunk of another tenant, of a document that was not selected, or of an expired version. The run ends with exit code 1 if one did.

Options: `--only <scenario>` for one scenario, `--strategy structure` to answer from the structure-based chunks, `--top-k <n>`. To send the requests elsewhere, set `API_URL`.

Two things to know when reading the report:

- Whether an answer is right is decided by patterns ("mentions 14, does not mention 12"). That is a first sieve, not a reading: the answers are printed so that they can be read.
- The chat model does not always give the same reply to the same question, although it is asked for the most likely word every time. Expect the count of right answers to move by one between runs.

## Change a document

The DOCX files are edited in Word. The three PDFs were printed from the pages in `source/`: edit the page, open it in a browser, and print it to PDF with headers and footers switched off. Keep `manifest.json` and the texts in `questions.json` in step with what the documents say, then upload the set again:

```sh
pnpm samples:load --replace
```
