.PHONY: test test-file mutate build screenshots

# Compile and run all tests (2 to 3 minutes on Windows)
test:
	npm test

# Compile and run one test file: make test-file FILE=pull  (runs out/test/pull.test.js)
test-file:
	@test -n "$(FILE)" || { echo "usage: make test-file FILE=<name>  (src/test/<name>.test.ts)"; exit 2; }
	npx tsc -p .
	node --test out/test/$(FILE).test.js

# Check that tests notice a bug: make mutate FILE=src/git/diff.ts FROM='old text' TO='new text' TESTS="diff pull"
# Replaces the text, runs the named tests, reports KILLED or SURVIVED and restores the file (it must be clean in Git)
mutate:
	@test -n "$(FILE)" -a -n "$(TESTS)" || { echo "usage: make mutate FILE=<source> FROM='<text>' TO='<text>' TESTS='<name> ...'"; exit 2; }
	node scripts/mutate.mjs "$(FILE)" "$(FROM)" "$(TO)" $(foreach t,$(TESTS),out/test/$(t).test.js)

# Run the tests, then package the extension into build/
build: test
	npm run package

# Retake the README images in images/ (needs build/ and takes over mouse and keyboard for about a minute)
screenshots:
	powershell -ExecutionPolicy Bypass -File scripts/screenshots/take.ps1
