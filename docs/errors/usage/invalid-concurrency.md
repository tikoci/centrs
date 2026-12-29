# `usage/invalid-concurrency`

`--concurrency` is not a whole number of at least 1. Nothing was sent.

## Emitted by

Fan-out commands (`retrieve`, `execute`, `api`, `transfer`) and library
callers that pass `concurrency` *(code)*.

## Context

- `concurrency`: the rejected value.

## Fix

Pass a positive integer, for example `--concurrency 4`, or leave it out. The
default is 8 for `transfer`, for a pinned `--via` or `CENTRS_VIA` other than
native-api (`api` and `api-ssl` are native-api too), and when every target starts
on REST. Otherwise it is 4.
