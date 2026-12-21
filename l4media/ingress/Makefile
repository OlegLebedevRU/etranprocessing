CC ?= gcc
CFLAGS ?= -O2 -Wall -Wextra -Werror -pedantic -std=c11 -D_GNU_SOURCE
PYTHON ?= python3

all: contract-check l4media_native.so

l4media_native.so: src/engine.c src/python_module.c src/trace.h
	$(CC) $(CFLAGS) -fPIC -shared -I"$(shell $(PYTHON) -c 'import sysconfig; print(sysconfig.get_path("include"))')" $(filter %.c,$^) -o $@

test_feedback: tests/test_feedback.c src/engine.c src/trace.h
	$(CC) $(CFLAGS) -o $@ $<

hybrid-test test: all test_feedback
	./test_feedback
	$(PYTHON) -m pytest -q tests/hybrid spec/media-v3/test_contract.py

clean:
	rm -f l4media_native.so test_feedback

.PHONY: all clean test hybrid-test contract-check

contract-check:
	@sha256sum -c spec/SHA256SUMS > /dev/null
	@sha256sum -c spec/camera-v1/SHA256SUMS > /dev/null
	@sha256sum -c spec/media-v3/SHA256SUMS > /dev/null
