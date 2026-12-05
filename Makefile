SHELL := /bin/bash
.DEFAULT_GOAL := build

export DENOISE := 1

ROOT := $(shell git rev-parse --show-toplevel)

define run_command
	@cd "$(ROOT)" && "$(ROOT)/ci3/color_prefix" $(1) "$(2)"
endef

define build
	$(call run_command,$(1),./ci3/denoise './bootstrap.sh $(2)')
endef

define test
	$(call run_command,$(1),set -o pipefail && export MAKEFILE_TARGET=build && ./bootstrap.sh test_cmds --kind $(2) | \
	  '$(ROOT)/ci3/filter_test_cmds' | '$(ROOT)/ci3/atomic_append' '$(test_cmds_file)')
endef

ci: checks-tests unit-tests e2e-tests

build:
	$(call build,$@,ci-build)

checks-tests: build
	$(call test,$@,checks)

unit-tests: build
	$(call test,$@,unit)

e2e-tests: build
	$(call test,$@,e2e)

.PHONY: ci build checks-tests unit-tests e2e-tests
