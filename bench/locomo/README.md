# LoCoMo, run against this library

[LoCoMo](https://github.com/snap-research/locomo) (Maharana et al. 2024, arXiv 2402.17753) is the
board every memory vendor quotes: ten long conversations between two people, each 19 to 32
sessions over several months (5,882 turns in all), and 1,986 questions about them. The 1,540 in
categories 1 to 4 are the ones published tables score. The 446 in category 5 are adversarial: they
ask about something the conversation never says, and the right answer is that it was not
mentioned. No published result scores them; this harness reports them **beside** the 1,540, never
inside them.

An independent audit ([`dial481/locomo-audit`](https://github.com/dial481/locomo-audit) at
`9493fb4`) found that 99 of the 1,540 answers in the key are wrong, so the honest ceiling on the
published key is 93.57%. This harness scores every answer twice: against the **published** key, and
against the **corrected** key, which takes the audit's `correct_answer` for those 99 questions
(every audit entry whose `error_type` is not `WRONG_CITATION`; the 57 citation-only entries change
the evidence, not the answer). A question the audit leaves alone keeps its first verdict; one it
corrects is judged again against the corrected answer.

Vendors label the categories differently (the same 282 questions are "multi-hop" in one table and
"single-hop" in another), so results here give each category's **number and size** (4: 841,
1: 282, 2: 321, 3: 96, 5: 446) and no name. Compare by size.

## Run it

```sh
npm ci && npm run build               # the benchmark measures the built package
node bench/locomo/download.mjs        # once: the data and the audit key, each checked by SHA-256
node bench/locomo/run.mjs --expand --conversations 1 --answerer none   # smoke: retrieval only, no model
node bench/locomo/run.mjs --expand --strip-speakers --content-words --neighbours 34 --support-check --wait-on-limit 60 --resume   # full run: 1,986 questions, about 4,070 model calls
node bench/locomo/run.mjs --arm full-context --wait-on-limit 60 --resume   # the ceiling: the whole conversation, about 4,070 calls at ~5x the reader tokens
node bench/locomo/run.mjs --arm no-memory --wait-on-limit 60 --resume      # the negative control: no memory, about 4,070 calls
node bench/locomo/rescore.mjs <a result file>                              # category 5 re-scored, categories 1-4 recounted; no model call
```

Both files go to `bench/locomo/data/`, which git and the npm package leave out (the data is
CC BY-NC 4.0). [`dataset.json`](dataset.json) pins each to a commit and a SHA-256:
`snap-research/locomo` `data/locomo10.json` at `3eb6f2c`
(SHA-256 `79fa87e9…ea698ff4`, the same file the audit verified), and the audit's `errors.json` at
`9493fb4` (SHA-256 `f298ef46…5b5fe55e`). `download.mjs` fetches from those commits only (GitHub's
contents API, then raw.githubusercontent.com) and keeps a file only if its SHA-256 matches;
`run.mjs` checks both again before every run and refuses either if it does not match
(`--allow-unpinned` runs anyway, and the result says so). `run.mjs` also checks every audit entry
against the data (same question, same golden answer, same category) before using it.

### What it costs

The same reader and judge conventions as [`bench/longmemeval`](../longmemeval/README.md#what-it-costs):
the Claude Code CLI in print mode on the subscription it is logged in with, `sonnet` for both by
default, with the API-key and cloud-provider variables removed from its environment by name, no
tools, no saved session, `--safe-mode` and `--strict-mcp-config`. No chat channel's variables reach
it: `TELEGRAM_STATE_DIR` and every other `TELEGRAM_*` name are removed from its environment. No
metered API spend.

A full run is about 4,070 calls: an answer and a verdict for each of the 1,986 questions, and a
second verdict for each of the 99 the audit corrects. A usage limit stops the run once the
questions in flight finish; the same command with `--resume` carries on. With `--wait-on-limit N`
the run instead waits N minutes and carries on by itself from its progress file, up to 12 times
(for a run nobody is watching); `--resume` on a run with no progress yet simply starts it. A question that fails is
recorded with its error, left out of every number and counted in the summary; three failures in a
row stop the run. The last line printed is always `RESULT: …`.

### Flags

| Flag | Default | |
|---|---|---|
| `--conversations N` | all 10 | The first N conversations, in file order. |
| `--arm recall\|full-context\|no-memory` | `recall` | What the reader is shown: what recall returns, the whole conversation, or nothing ([below](#the-full-context-and-no-memory-arms)). The other two refuse the recall options. |
| `--categories a,b` | all five | Only these category numbers, e.g. `5` for the adversarial ones. |
| `--retrieval hybrid\|keyword` | `hybrid` | `hybrid` is the library's recall: keywords and on-device vectors, fused. `keyword` needs no model. |
| `--expand` | off | Recall reads the question's time and counting cues. LoCoMo's questions carry no date, so "now" is the date of the conversation's last session. |
| `--top-k N` | `40` | How many recalled turns the reader sees (about what 20 LongMemEval rounds of two turns are). Not tuned. |
| `--strip-speakers` | off | Recall is asked the question without the two speakers' names ([below](#multi-hop-and-adversarial-options)). |
| `--content-words` | off | The library's `RecallOptions.contentWords`: the keyword list searches the question's content words. |
| `--neighbours N` | `0` (off) | Show the first N recalled turns, then the turn after and before each in its session, then the rest of recall, up to `--top-k`. |
| `--support-check` | off | Before the reader answers, check the shown turns say the thing of the person asked about; when they don't, the context ends with a note ([below](#multi-hop-and-adversarial-options)). No model call. |
| `--baseline file.summary.json` | | Print this run beside an earlier one, category by category, with recall p50, in the last lines and the `RESULT:` line; a fall of more than 1 point is called a regression. Category 5 is compared by the abstention judge, and by the no-model scorer when both runs have it. |
| `--recall-pool N` | `100` | How many memories one recall returns, half from each list. |
| `--reading c25\|memos` | `c25` | The answer prompt (below). |
| `--answerer claude\|command:<cmd>\|none` | `claude` | `none` runs retrieval only. |
| `--answer-model`, `--judge-model` | `sonnet` | Passed to the CLI, always with `--effort high`, as in `bench/longmemeval`. |
| `--judge claude\|command:<cmd>\|none` | `claude` | |
| `--concurrency N` | `4` | Answers and verdicts in flight. Memory building and recall go one at a time. |
| `--wait-on-limit N` | `0` (stop) | At a usage limit, wait N minutes and carry on, at most 12 times. |
| `--out file.json`, `--resume`, `--fresh`, `--allow-unpinned` | | As in `bench/longmemeval`. |

## What it does

Each conversation goes into a fresh `SqliteMemoryStore(':memory:')` through the public API, one
memory per turn: `"<speaker>: <text>"`, plus `" [shares <caption>]"` when the turn shared a photo
(LoCoMo's own caption; the photos are not used). Both speakers are `UserInput`; each memory is a
`Conversation` valid from its session's date. Nothing is extracted, summarised or rewritten. Every
question of that conversation is then recalled against the same store, one at a time and timed,
and the reader is shown the top `--top-k` turns.

**The reader's prompt** is copied verbatim from the evaluation pipeline the audit pins
(`evaluation/config/prompts.yaml`, SHA-256 `ba4f668e…ba498ee9`, byte-identical to the one the
leaders' tables come from): `c25` is the first `online_api.default` answer prompt (the one [C25],
Chhikara et al. 2025, arXiv 2504.19413, ships), `memos` is `answer_prompt_memos`. Its `{context}` is
**ours**, as every system in that file has its own: a heading naming the two speakers, then one
line per shown turn in conversation order, `[<session date>] <speaker>: <text>`. Neither prompt
tells the reader it may say a thing was not mentioned; the adversarial score is what the reader
does without being told.

**The judge** for categories 1 to 4 is that file's `llm_judge` system and user prompt, verbatim: a
lenient judge ("as long as it touches on the same topic as the gold answer, it should be counted as
CORRECT"), which the audit found accepts 62.81% of deliberately vague wrong answers. Its verdict is
the last `{"label": …}` object it writes; with none, the one of CORRECT and WRONG it holds; a
response with neither or both is an error for that question, never a wrong answer.

**The adversarial questions** have no working official grader. LoCoMo ships two, and neither works
(the audit's "Category 5 evaluation gap"). Its multiple-choice formatter reads an `answer` field
that 444 of the 446 questions do not have. Its keyword rule credits only the literal phrases "not
mentioned" and "no information available", so "The memories don't say" is scored wrong. The
dataset gives each question a trap (`adversarial_answer`, the plausible wrong answer) and no right
answer, because the right answer is always the same: the conversation does not say this of the
person asked about. Each answer is graded three ways:

- **The no-model scorer** ([`adversarial.mjs`](adversarial.mjs)), the one to read. An answer is
  right when its first sentence abstains ("Not stated in the memories.", "No kitten is
  mentioned.") or rejects the premise. Rejecting the premise means negating the person the
  question names ("Audrey, not Andrew, saw the flyer.", "Tim never signed with a team."),
  negating a word of the question ("…painting, not writing."), or saying the names are mixed up.
  A sentence that negates something the person did counts only when what follows is short or about
  the question: "Ana never stopped painting", asked what Ana wrote, is an answer, not a rejection.
  It is wrong when it leads with an answer, however vague, whatever follows ("Luna. That was John's
  cousin's dog, though."). It is also wrong when it gives the trap before taking it back ("40
  points (it was John, not Tim)"), hedges an answer ("Peaceful, though not explicitly stated"), or
  abstains and then guesses ("…but probably X") in that sentence or the next. A final answer the
  reader writes ("Answer: …", or a bold last line) has to abstain or reject too. The reader prompt
  asks for five or six words, so the lead is the answer. No model is called, so the verdict is the
  same on every run. Its unit tests ([`adversarial.test.ts`](adversarial.test.ts)) include a known
  unanswerable item that scores right and a vague wrong answer that fails. Over the 446 real
  questions, every trap given as the answer is scored wrong. The exceptions are the two questions
  whose trap is itself "Not mentioned". Six plain ways of saying "not mentioned" are scored right
  on all 446.
- **The abstention judge**: LongMemEval's official abstention judge prompt, verbatim, with an
  explanation naming the trap answer (`adversarialExplanation` in [`prompts.mjs`](prompts.mjs))
  and LongMemEval's yes/no rule. It is kept beside the scorer because wording rules miss phrasings
  they do not list. Where the two disagree, read the answers: `rescore.mjs` lists them. The judge
  is not consistent about an answer that leads with the right person ("Melanie, not Caroline, ran
  the charity race.").
- **LoCoMo's own keyword rule**, from `task_eval/evaluation.py`, for comparison with the original
  code.

The tests in [`locomo.test.ts`](locomo.test.ts) pin each copied prompt by SHA-256.

## The full-context and no-memory arms

`--arm` sets what the reader is shown, with the same prompt, judge and key:

- `recall` (the default) is the benchmark: what this library's recall returns.
- `full-context` builds no memory and shows the reader every turn of the conversation. This is
  the ceiling, so a recall result can be read as what recall keeps of it. A conversation runs to
  369 to 689 turns, so each answer reads about five times what a recall answer reads
  (roughly 20,000 input tokens, against about 4,000).
- `no-memory` is the negative control. It shows the reader no turn at all, only the heading, so
  it answers from the question alone. On categories 1 to 4 it measures what guessing and a lenient
  judge score with no memory. On category 5 every right answer is then an abstention, so it also
  checks the scorer: a scorer that marks many of those wrong is missing a way of saying "not
  mentioned".

Both arms refuse the recall options (`--expand`, `--strip-speakers`, `--content-words`,
`--neighbours`, `--support-check`, and `--retrieval`, `--top-k` or `--recall-pool` set to
anything but the default) and `--answerer none`. `--baseline` refuses a run of another arm (a
run from before the arms is a recall run). Their rows carry `arm` and
`retrieval: { skipped: "<arm>" }`, and no recall time; the retrieval summary counts them under
`skippedBy`. A full-context row gives
`shownTurnCount` instead of the list of every turn's id. Results are named
`<date>-locomo-full-context[-full].json` and `<date>-locomo-no-memory[-full].json`. Each arm costs
the same number of model calls as a recall run.

## Re-scoring a result that is already written

```sh
node bench/locomo/rescore.mjs <results folder>/2026-11-18-locomo.json
```

[`rescore.mjs`](rescore.mjs) calls no model. It scores every adversarial answer in a per-question
result file with the no-model scorer. That includes files written before the scorer existed. It
also recounts categories 1 to 4 from the rows' own verdicts and checks the counts against the
file's summary, so a published number is confirmed from its rows. It reads the pinned dataset for
each question's text, trap and speakers, and refuses a dataset whose SHA-256 is not the one the
run used (a file that does not record one gets a warning). A row whose question or trap differs
from the dataset's is an error, not a verdict. It writes `<name>.rescore.json` beside the file (or
`--out`) and never overwrites one, even one written while it ran. That file holds each answer's
verdict and reason, and every question where the scorer and the run's abstention judge disagree,
with the sentence the scorer read. A row the run failed or never answered is listed as skipped,
with why. An answer that cannot be scored is listed with why, and three in a row stop it; the rows
it then never reached are counted (`notReached`). It prints attempted against scored, and its
last line is `RESULT: …`. It exits 2 when it stopped early, 3 when the recount differs from the
file's summary, and 1 when it could not run or scored nothing.

## What a result reports

A run writes `<date>-locomo-full.json` (every question of the ten conversations, answered and
judged; anything less is `<date>-locomo.json`) to the results folder
([where results go](../README.md#where-results-go)). It holds the commit, every setting, the reader and
judge as the CLI names them, and for every question its recall, the turns shown, the answer, both
verdicts and the tokens. Beside it, the same name with `.summary.json` holds the same header and
summary without the per-question rows, plus `table`: one row per category (4, 1, 2, 3, then the
four together) with its size, how many were judged, and accuracy against the published key and the
corrected one side by side; and category 5 on its own row, `inOverall: false`, by the no-model
scorer (`soundScorer`), the abstention judge and the keyword rule. Its `summary`:

- `scored`: accuracy on categories 1 to 4 against the published key and the corrected one, overall
  and per category with its size; `keyChanged` counts the verdicts the corrected key flipped, each
  way.
- `adversarial`: category 5, not in `scored`. `soundScorer` is the no-model scorer's accuracy, the
  count of answers per reason (`abstained`, `premise-rejected`, `answered`, `guessed`), and how
  often it agrees with the abstention judge (`withJudge`). Beside it are the abstention judge and
  the keyword rule. Each adversarial row carries `adversarialCorrect` and `adversarialReason`. An
  empty answer is that question's error, not a wrong answer.
- `retrieval`, no model involved: whether the turns the dataset cites as evidence are in the top k
  recall returned (`any@k`, `all@k` for k = 5, 10, 20, 50) and in what the reader was shown
  (`shownAllEvidence`), per category. The dataset's evidence has typos (`D30:05`, `D:11:26`,
  `D8:6; D9:17`); every `D<session>:<turn>` in a string is read, and what names no turn is kept on
  the row as `evidenceUnresolved`. Four questions cite no turn at all and are skipped here.
- `reader.inputTokensPerQuestion`: the input tokens the CLI reports for each answer (including its
  short system prompt), mean, p50 and p95. Published systems quote from about 700 to 36,000.
- `recall`: how long the recall call alone took.

## Multi-hop and adversarial options

Four options, all off by default:

**`--strip-speakers`.** Every stored turn begins with its speaker's name, so a name in the question
matches half the conversation, and the short turns that are little more than that name ("Caroline:
Cool! What did it look like?") come first. The name says whose memory to search (as "I" does in a
LongMemEval question), not what to search for, so recall is asked the question without both
speakers' names. The turns are stored and shown as they are; only the text recall is asked
changes, and each row records it as `recallQuery`.

**`--content-words`.** The keyword list searches the question's content words, not "what", "did".

**`--neighbours N`.** The reader still sees `--top-k` turns: the first N recalled, then the turn
after and before each of them in its session, then the rest of recall. A LoCoMo answer is often the
reply to the turn that matches the question.

**`--support-check`.** Many adversarial questions take a thing one speaker said and ask it of the
other. When the question names one speaker and the shown turn that best matches its words is the
other speaker's own, and nothing said by or to the named one matches as well, the context ends with
a note saying so and asking the reader to answer that it is not mentioned if nothing shown says it
of the named one. The memories are shown word for word either way, and no model is called. Details
and the rule: [`support.mjs`](support.mjs).

The README's LoCoMo score uses all four:

```sh
node bench/locomo/run.mjs --expand --strip-speakers --content-words --neighbours 34 --support-check --wait-on-limit 60 --resume
```

## What it does not show

- How this library compares under another reader: published LoCoMo numbers mostly use gpt-4o-mini
  or gpt-4.1-mini, with a gpt-4o-mini judge, and this harness uses Claude for both. The audit's
  point stands: gpt-4.1-mini reading the whole conversation scores 92.62% with no memory system, so
  a LoCoMo number above about 92 is measuring the prompt and the judge.
- Category 3 (96 questions) needs a gap of about 15 points to tell two systems apart (the audit's
  Wilson intervals).
