# Search as a virtual terminal

Agentic search usually gives the model structured tool calls: one to search,
one to fetch a page, and each answer lands whole in its context. Here search
is a command instead. The agent has one bash tool over a Mirage workspace,
where `tvly search` and `tvly extract` sit next to `grep`, `sed`, `head`,
`jq` and an in-memory filesystem. It saves pages to files, reads only the
lines it needs, pipes results through filters and keeps notes in `/work` for
the whole task. No machine or container runs behind the shell.

## MCP vs CLI on BrowseComp

`browsecomp.py` runs [BrowseComp](https://openai.com/index/browsecomp/),
OpenAI's 1,266 multi-hop questions whose answers are short and easy to check
but hard to find, through two arms with the same model, prompt, judge, turn
budget and Tavily key:

| Arm | What the model gets |
| --- | --- |
| `mcp` | Tavily's hosted MCP server and its `tavily_search` and `tavily_extract` tools. Each result lands whole in the context. |
| `cli` | One bash tool over a Mirage workspace with `tvly search` and `tvly extract`. A policy refuses `tvly`'s other verbs, the workspace's `network` lets only `api.tavily.com` through, and each output is cut at 8,000 characters. |

Each question gets a fresh MCP session or workspace. Claude Opus 5.5 (effort
`high`, at most 40 requests a question, no fallback to another model)
answers in BrowseComp's format, and Claude Sonnet 5.5 grades the answer with
BrowseComp's grader prompt (OpenAI's own runs grade with an OpenAI model). The script downloads the encrypted test
set and decrypts each question in memory; BrowseComp asks that its questions
never appear in training data, so keep the output out of anything public.

Set `ANTHROPIC_API_KEY` and `TAVILY_API_KEY` in `.env.development` at the
repo root, then from the repo root:

```bash
./python/.venv/bin/python examples/python/search/browsecomp.py --limit 10 --out runs.jsonl
```

`--offset` and `--limit` pick rows in file order, `--arms` runs one arm
(`cli` or `mcp`), `--max-turns` caps the requests per question,
`--concurrency` sets how many run at once (default 4), `--model` swaps the
agent's model and `--out` writes one JSON line per question and arm.

In the summary, `credits` counts the Tavily credits spent (a search query
costs 1, every 5 extracted URLs cost 1, advanced depth doubles either; a URL
that fails costs nothing, so extracts count as an upper bound), `tool chars`
the characters of tool output sent to the model, `peak ctx` the input
tokens of the largest single request, and `cost $` the agent's tokens at
Claude Opus 5.5's prices plus the credits at Tavily's pay-as-you-go
$0.008, the judge left out. Each JSON line also keeps every request's
context size and every tool call's input and output size.

## Results

BrowseComp rows 0 to 19, Claude Opus 5.5, one run per arm (2026-12-06; this
run still let a refused request fall back to another model, and did not
record whether one did):

```
arm    correct  turns  calls  credits  tool chars   input tok      cached   output  peak ctx  time s   cost $
cli      15/20    252    232      447   1,047,939   9,614,450   8,932,938  202,069   189,971    2783    12.81
mcp      15/20    215    207      222   2,495,124  15,614,682  14,281,399  182,917   271,078    2497    14.96
both: 14, cli only: 1, mcp only: 1, neither: 4
```

Both arms answer 15 of 20 and miss the same four, plus one each. Twenty
questions run once are too few to separate them on accuracy.

### Cost

This run predates the split between cache writes and plain input, so every
input token not read from the cache is priced as a cache write ($5 per
million rather than $4), which is what automatic caching does with it.

| | cli | mcp |
| --- | ---: | ---: |
| Cache writes | $3.41 | $6.67 |
| Cache reads | $1.79 | $2.86 |
| Output | $4.04 | $3.66 |
| Tavily credits | $3.58 (447) | $1.78 (222) |
| Total | $12.81 | $14.96 |
| Per correct answer | $0.85 | $1.00 |
| Median question | $0.20 | $0.45 |

The terminal costs less on 16 of the 20 questions, and its model bill is
30% lower, but it spends twice the Tavily credits. The totals rest on a few
long questions: leave out rows 3 and 7, which both arms miss and where the
MCP arm runs 40 turns, and MCP costs less ($8.19 against $9.14).

### Where the tokens go

Every tool result stays in the context for each later request, so what a
result costs grows with its size and the turns left after it.

- Results are smaller: 4,517 characters a call against 12,054. The terminal
  agent sent every page it extracted to a file or through a pipe and read
  back grep matches or the first few thousand characters; `tavily_extract`
  returns the whole page, and one Wikipedia article can run 65,846
  characters. `tvly search` prints 600 characters of each result, while
  one `tavily_search` call returned 11,000 to 18,000 characters on the
  questions where the MCP agent only searched.
- The difference compounds with turns. Row 7 ran 40 turns in both arms:
  128,000 characters of tool output became 1.8 million input tokens in the
  terminal, 539,000 became 6.0 million through MCP.
- The fixed part is smaller: Tavily's two tool schemas take 2,617 tokens of
  every request, the terminal's prompt and bash tool 827. That accounts for
  about 0.35 million of the 6.0 million token gap.

The terminal pays in turns and in Tavily requests. Reading in small pieces
takes more round trips on some questions (row 10: 40 turns against 11,
$3.87 against $1.12), its agent writes 10% more output tokens, and since a
page costs it little context it extracts more of them: 180 extracts against
54, often several to a command or in a loop.

The terminal's prompt names the two commands and three flags and suggests
saving a page and grepping it; the MCP prompt gives no such advice. The
terminal agent never ran `tvly --help` and, but for one `--topic`, used
only the flags the prompt shows.
