GNO ?= gno
# Everything that must pass before a commit.
check: gno-test circuits-test

gno-test:
	cd gno && $(GNO) test ./... 

circuits-test:
	cd circuits && npm test

.PHONY: check gno-test circuits-test
