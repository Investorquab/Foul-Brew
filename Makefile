GNO ?= gno
# Everything that must pass before a commit.
check: gno-test circuits-test relayer-test

gno-test:
	cd gno && $(GNO) test ./... 

circuits-test:
	cd circuits && npm test

relayer-test:
	cd apps/relayer && npm test

.PHONY: check gno-test circuits-test relayer-test
