# Token-Saving Code Navigation with Graphify

Before running broad `grep`, `find`, or reading full source files in this repository:
1. Check `graphify-out/GRAPH_REPORT.md` for module hubs and architecture.
2. Use terse CLI lookups against `graphify-out/graph.json` (`--budget 2000`):
   - `graphify outline <file>` — list symbols and line numbers in a file before reading.
   - `graphify def <symbol>` — jump directly to the exact `file:line`.
   - `graphify callers <symbol>` / `graphify callees <symbol>` — trace call sites without scanning the repo.
   - `graphify explain "<node>"` — inspect 1-hop dependencies of a component/service.
   - `graphify query "<question>" --budget 1500` — BFS graph search with strict token cap.
3. Never read `graphify-out/graph.json` or `graphify-out/graph.html` directly into context.
4. Keep `graphify-out/` updated after major refactors with `graphify update . --force`.
