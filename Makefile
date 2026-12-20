.PHONY: check verify
check:
	node --test tests/native/*.test.mjs
	python3 -B -m unittest discover -s kits/orca-server -p 'test_*.py'
	sh -n kits/orca-server/orca-server-start

verify: check
	orca plugin validate .
	@set -eu; home=$$(mktemp -d); trap 'rm -rf "$$home"' EXIT; \
	  HOME="$$home" orca plugin check . && HOME="$$home" orca plugin test .
	shellcheck kits/orca-server/orca-server-start
