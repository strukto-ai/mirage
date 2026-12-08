# Search as a virtual terminal

Agentic search usually gives the model structured tool calls: one to search,
one to fetch a page, and each answer lands whole in its context. Here search
is a command instead. The agent has one shell tool over a Mirage workspace,
where `tvly search` and `tvly extract` sit next to `grep`, `sed`, `head`,
`jq` and an in-memory filesystem. It saves pages to files, reads only the
lines it needs, pipes results through filters and keeps notes for the whole
task. No machine or container runs behind the shell.

## MCP vs CLI on BrowseComp

This example runs [BrowseComp](https://openai.com/index/browsecomp/),
OpenAI's 1,266 multi-hop questions whose answers are short and easy to check
but hard to find, through two pairs of arms, one pair for Tavily and one
for Jina. Every arm takes its tools from an MCP server, and the two arms of
a pair differ only in what that server offers:

| Arm        | What the model gets                                                                                                                                                                                                                                                                                                                                                      |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mcp`      | Tavily's hosted MCP server and its `tavily_search` and `tavily_extract` tools. Each result lands whole in the context.                                                                                                                                                                                                                                                   |
| `cli`      | Mirage's MCP server over a workspace, and only its `shell` tool. The workspace has RAM at `/workspace` (the working directory and `HOME`) and `/tmp`, the default `/dev`, a profile that allows `tvly search` and `tvly extract` and no other `tvly` verb, and a `network` that lets only `api.tavily.com` through. Each output comes back whole, as an MCP tool's does. |
| `jina-mcp` | Jina's hosted MCP server with only its `search_web` and `read_url` tools.                                                                                                                                                                                                                                                                                                |
| `jina-cli` | The same workspace and `shell` tool, with that same Jina server installed as the `jina` command (`mcp_cli` with `flags`, so each tool argument is a flag and a list repeats it: `--query a --query b`) and a `network` that lets only `mcp.jina.ai` through.                                                                                                             |

A fifth arm, `jina-mcp-one-call`, is a control: `jina-mcp` with OpenAI's
`parallel_tool_calls` off, so each request makes one tool call, and a prompt
that says a call's `query` or `url` can list up to 5. That is the pace the
terminal agent keeps on its own, one command of up to 5 queries a request.

Two more arms test what code adds. `jina-cli-python` is `jina-cli` with
`python3` (Mirage's Monty runtime, so the mounts are in EXEC mode) on the
same files, and one more sentence in its prompt saying so. `jina-code` calls
the same Jina server from code: one `python` tool over a Monty session that
lasts the question, whose async `search_web` and `read_url` send the MCP
calls, with only what the code prints coming back. Its tool description
carries Jina's own tool descriptions and schemas, and its prompt the same
advice as the others.

The two prompts of a pair carry the same advice on how to work (fan
independent queries out together, read several pages at once, pass a
question to get only the passages needed), each in its own syntax, and no
worked example. Beyond that each only describes its interface: the
terminal's names its command, its `--help` and that files last for the
task, while an MCP arm's tools come with their own schemas.

Each question gets a fresh MCP session or workspace. GPT-6 Luna (reasoning
effort `max`, at most 40 requests a question) answers in BrowseComp's format.
The questions are the sample simple-evals draws for `--examples`, and each
answer is graded with BrowseComp's grader prompt and simple-evals' system
message, on GPT-6 Luna (effort `medium`) rather than simple-evals' GPT-4.1.
The script downloads the encrypted test set and decrypts each question in
memory; BrowseComp asks that its questions never appear in training data, so
keep the output out of anything public.

Set `OPENAI_API_KEY`, and `TAVILY_API_KEY` or `JINA_API_KEY` for the arms
you run, in `.env.development` at the repo root, then from the repo root:

```bash
./python/.venv/bin/python -m examples.python.search.main --examples 10 --out runs.jsonl
```

`--examples` sets how many questions to draw (default 10), `--arms` picks
the arms, comma separated (default `cli,mcp`; `jina-cli,jina-mcp` for the
Jina pair), `--max-turns` caps the requests per question,
`--concurrency` sets how many run at once (default 4), `--model` swaps the
agent's model (`cost.py` knows the prices of `gpt-6-luna`, `gpt-6.1-terra`,
`gpt-6.2-sol` and `gpt-6.2-astra`) and `--out` writes one JSON line per
question and arm.

The summary puts the arms side by side: results (correct answers, turns,
tool calls, time), the model's tokens (input split into cache reads, cache
writes and uncached; output with its reasoning; tool output by OpenAI's
count; the largest single request), and cost. The model's cost prices each
request at OpenAI's rates (long-context rates past 272,000 input tokens);
Tavily's counts the credits of each `tvly` command that exits 0 (a search
query costs 1, every 5 extracted URLs cost 1, advanced depth doubles
either; a URL that fails inside an extract costs nothing, so extracts count
as an upper bound) at the pay-as-you-go $0.008. The judge is
left out. Each JSON line also keeps every request's context size and every
tool call's input, token count and error flag.

`main.py` runs the benchmark, `terminal.py` builds the Mirage terminal and
serves its shell over MCP, `tavily_mcp.py` and `jina_mcp.py` connect to
Tavily's and Jina's servers,
`agent.py` is the model loop, `browsecomp.py` the test set and grader, and
`cost.py` counts tokens, credits and dollars.

## Earlier run: Claude Opus 5.5

Before the move to OpenAI, the script ran Claude Opus 5.5 (effort `high`)
with Anthropic's own bash tool over the workspace rather than Mirage's MCP
server, longer terminal instructions, BrowseComp rows 0 to 19 in file order
and a Claude Sonnet 5.5 judge. One run per arm (2026-12-06; it still let a
refused request fall back to another model, and did not record whether one
did), with tool output counted in characters:

```
arm    correct  turns  calls  credits  tool chars   input tok      cached   output  peak ctx  time s   cost $
cli      15/20    252    232      447   1,047,939   9,614,450   8,932,938  202,069   189,971    2783    12.81
mcp      15/20    215    207      222   2,495,124  15,614,682  14,281,399  182,917   271,078    2497    14.96
both: 14, cli only: 1, mcp only: 1, neither: 4
```

Both arms answer 15 of 20 and miss the same four, plus one each. Twenty
questions run once are too few to separate them on accuracy.

### Cost of that run

This run predates the split between cache writes and plain input, so every
input token not read from the cache is priced as a cache write ($5 per
million rather than $4), which is what automatic caching does with it.

|                    |         cli |         mcp |
| ------------------ | ----------: | ----------: |
| Cache writes       |       $3.41 |       $6.67 |
| Cache reads        |       $1.79 |       $2.86 |
| Output             |       $4.04 |       $3.66 |
| Tavily credits     | $3.58 (447) | $1.78 (222) |
| Total              |      $12.81 |      $14.96 |
| Per correct answer |       $0.85 |       $1.00 |
| Median question    |       $0.20 |       $0.45 |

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
