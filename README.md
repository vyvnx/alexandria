alexandria
==========

aggregate all your knowledge and find relations to it.

ingest urls, notes and feeds. an llm pulls out the entities, they get
embedded and stored in a graph, and you explore the whole thing as a map.

```
  url · note · rss ─▶ dedup ─▶ trafilatura ─▶ llm: summarize · extract · relate
                                                        │
                                       qwen3 embeddings ┘
                                                │
                               sqlite + sqlite-vec graph
                                    │            │
                     pagerank · louvain      graphrag /ask
                     betweenness · links     (cited answers)
                                    │            │
                                    ▼            ▼
                               sigma.js map in the browser
```

inspired by [karpathy's gist](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f).


what it does
------------

- **reads for you**: polls rss feeds, keeps only what's relevant to your topics
- **thinks**: pagerank ranks your strongest interests, louvain finds topic
  communities, betweenness surfaces the bridges between them, and link
  prediction suggests connections you haven't made
- **answers**: graphrag over a connected subgraph, every claim cited `[n]`
- **watches cost**: per-task llm routing (send easy jobs to a small local
  model), daily/monthly budgets, a ledger of every call

the graph algorithms are written from the papers, not imported.


stack
-----

```
packages/core   python   pydantic, sqlite + sqlite-vec, trafilatura, rapidfuzz
apps/http       python   fastapi, uvicorn                         :8000
apps/engine     python   qwen3 embeddings, any openai-compatible llm  :8100
apps/web        ts       vite, react, sigma.js, graphology, tailwind
```

monorepo: turborepo, uv workspace, pnpm workspaces. works fully local with
llama.cpp, vllm or lm studio.


run
---

needs `uv`, `node` and `pnpm`.

```sh
uv sync
pnpm install
cp .env.example .env     # set ALEX_OPENAI_API_KEY or ALEX_OPENAI_BASE_URL
pnpm dev                 # everything at once
```

one at a time:

```sh
cd apps/http && uv run python -m api
cd apps/web && pnpm dev
```

docker:

```sh
docker compose up --build
```

the api embeds the engine in-process, so it runs standalone. the engine
service is the seam for moving ml/gpu work onto its own box later.


visual enrichment (optional)
----------------------------

screenshot a page and let a vlm read the tables and charts that text
extraction drops. opt in per source with `visual=true`.

```sh
uv sync --extra visual
playwright install chromium
```


test
----

```sh
pnpm test        # or: uv run pytest
```
