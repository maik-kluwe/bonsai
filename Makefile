.PHONY: test test-file coverage mutate build screenshots recordings

# Compile and run all tests (2 to 3 minutes on Windows)
test:
	npm test

# Compile and run one test file: make test-file FILE=pull  (runs out/test/pull.test.js)
test-file:
	@test -n "$(FILE)" || { echo "usage: make test-file FILE=<name>  (src/test/<name>.test.ts)"; exit 2; }
	npx tsc -p .
	node --test out/test/$(FILE).test.js

# Line coverage per file for src/ and media/ (the web page scripts, measured inside jsdom); runs all tests, or some: make coverage TESTS="out/test/pull.test.js"
coverage:
	node scripts/coverage.mjs $(TESTS)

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

# Record the demo GIFs images/demo-*.gif: make recordings, or only some: make recordings ONLY=pull,rebase
# (needs build/ and ffmpeg, takes over mouse, keyboard and the primary screen for about 10 minutes)
recordings:
	powershell -ExecutionPolicy Bypass -File scripts/recordings/record.ps1 $(if $(ONLY),-Only $(ONLY))
