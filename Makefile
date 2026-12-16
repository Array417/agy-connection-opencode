METRICS_FILE ?= $(or $(XDG_STATE_HOME),$(HOME)/.local/state)/opencode-antigravity-acp/metrics.jsonl
export METRICS_FILE

.PHONY: help build test unit fake roadmap replay record prompt bench health metrics baseline check live bench-live

help:
	@echo 'make baseline   Read passive metrics and run the local benchmark'
	@echo 'make metrics    Report passive data (override METRICS_FILE=/path/to/metrics.jsonl)'
	@echo 'make health     Check agy, login, models and ACP without a model prompt'
	@echo 'make check      Build, test, benchmark, simulate OpenCode prompts and check diff'
	@echo 'make test       Unit, fake ACP, roadmap and replay tests'
	@echo 'Individual:     build unit fake roadmap replay prompt bench'
	@echo 'make record     Regenerate the synthetic text fixture'
	@echo 'Uses quota:     live (full suite), bench-live (live benchmark)'

build:
	npm run build

test health replay record: build
	npm run $@

unit fake roadmap: build
	node test/$@.mjs

prompt: build
	npm run test:prompt

bench: build
	npm run benchmark

metrics: build
	@if [ ! -e "$$METRICS_FILE" ] || [ ! -s "$$METRICS_FILE" ]; then \
		echo "No passive samples: $$METRICS_FILE. Check metricsFile in README.md or set METRICS_FILE."; \
	else \
		npm run metrics -- "$$METRICS_FILE"; \
	fi

baseline: metrics bench

check: test bench prompt
	git diff --check

live: build
	npm run test:live

bench-live: build
	npm run benchmark -- --live
