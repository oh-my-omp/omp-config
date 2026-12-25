#!/bin/sh
PATH="${PATH#/sandbox/bin:}"
export PATH
if ! output=$(omp update 2>&1 </dev/null); then
	printf 'omp update failed, omp was not started:\n%s\n' "$output" >&2
	exit 1
fi
exec omp "$@"
