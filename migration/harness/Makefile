# Aztec multi-rollup-version migration test harness.
# See README.md. All real logic lives in scripts/ (run under bash).

SHELL := /bin/bash
S := scripts

.PHONY: up upgrade down clean reset smoke-v4 smoke-v5 status logs-v4 logs-v5 logs-driver help

help: ## Show this help
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN{FS=":.*?## "}{printf "  \033[36m%-12s\033[0m %s\n",$$1,$$2}'

up: ## Boot anvil, deploy v4 + v5, register v5 (v4 stays canonical), start both sequencers, v4 + v5 smoke
	@bash $(S)/up.sh

upgrade: ## Governance cutover: make v5 canonical (demote v4 -> freezable), re-run v5 smoke test
	@bash $(S)/upgrade.sh

smoke-v4: ## Re-run the v4 smoke test
	@bash $(S)/smoke.sh v4

smoke-v5: ## Re-run the v5 smoke test
	@bash $(S)/smoke.sh v5

status: ## Show containers, driver, and registry canonical rollup
	@docker ps --filter name=node-v4 --filter name=node-v5 --format '  {{.Names}}: {{.Status}} ({{.Ports}})' || true
	@[[ -f state/driver.pid ]] && echo "  driver: pid $$(cat state/driver.pid)" || echo "  driver: not running"
	@[[ -f state/addresses.json ]] && echo "  canonical: $$(cast call $$(jq -r .registry state/addresses.json) 'getCanonicalRollup()(address)' --rpc-url http://localhost:8545 2>/dev/null)" || true

logs-v4: ## Tail node-v4 logs
	@docker logs -f --tail 50 node-v4
logs-v5: ## Tail node-v5 logs
	@docker logs -f --tail 50 node-v5
logs-driver: ## Tail chain-driver logs
	@tail -f state/driver.log

down: ## Stop sequencers, driver, and anvil (keeps state)
	@bash $(S)/down.sh

clean: ## Stop everything and wipe generated state
	@bash $(S)/down.sh --clean

reset: clean up ## Clean then bring up from scratch
