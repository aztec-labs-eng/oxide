SHELL := /bin/bash
.DEFAULT_GOAL := build

export DENOISE := 1

ROOT := $(shell git rev-parse --show-toplevel)

define run_command
	@cd "$(ROOT)" && "$(ROOT)/ci3/color_prefix" $(1) "$(2)"
endef

define build
	$(call run_command,$(1),./ci3/denoise '$(2)')
endef

define test
	$(call run_command,$(1),set -o pipefail && export MAKEFILE_TARGET=$< && ./bootstrap.sh test_cmds --kind $(2) | \
	  '$(ROOT)/ci3/filter_test_cmds' | '$(ROOT)/ci3/atomic_append' '$(test_cmds_file)')
endef

ci: ci-full

ci-fast ci-full: noir-tests forge-tests checks-tests unit-tests
ci-fast: e2e-fast-tests
ci-full: e2e-tests

deps:
	$(call build,$@,./bootstrap.sh deps)

noir: deps
	$(call build,$@,bash scripts/ci3-build.sh)

l1-build: noir
	$(call build,$@,NOIR_BUILD_CACHE_HIT=true ./l1-contracts/bootstrap.sh generate && \
          bash scripts/ci3-build-cache.sh l1)

build: l1-build
	$(call build,$@,bash scripts/ci3-build-cache.sh typescript && \
          git diff --exit-code --stat -- l1-contracts/src/generated/ \
          yarn-project/oxide-lib-tee/src/oxide_constants.gen.ts)

noir-tests: noir
	$(call test,$@,noir)

forge-tests: l1-build
	$(call test,$@,forge)

checks-tests: build
	$(call test,$@,checks)

unit-tests: build
	$(call test,$@,unit)

e2e-tests: build
	$(call test,$@,e2e)

e2e-fast-tests: build
	$(call test,$@,e2e-fast)

.PHONY: ci ci-fast ci-full deps noir l1-build build noir-tests forge-tests checks-tests unit-tests e2e-tests e2e-fast-tests
