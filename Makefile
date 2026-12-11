GNO ?= gno
# Everything that must pass before a commit.
check: gno-test circuits-test relayer-test web-test web-build

gno-test:
	cd gno && $(GNO) test ./... 

circuits-test:
	cd circuits && npm test

relayer-test:
	cd apps/relayer && npm test

web-test:
	cd apps/web && node --test test/*.test.mjs

web-build:
	cd apps/web && npm run build

.PHONY: check gno-test circuits-test relayer-test web-test web-build
