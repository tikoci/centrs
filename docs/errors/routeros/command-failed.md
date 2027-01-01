# `routeros/command-failed`

A generic RouterOS command failure. RouterOS reports these as a `failure: <msg>`
string; the inner message is preserved in `context.failure` and the original
string in `context.detail`.

## Typical RouterOS strings

- `failure: <msg>` (for example, `failure: already have such entry`)
- `<msg> (<command>; line N)`: a script stopped at that command (for example,
  `boom (:error; line 1)`, or `Cannot open import file, file does not exist
  (:import; line 1)`)
- `Script Error: <msg>`: a line of an `/import` file failed. With `verbose=yes`
  there is no location, and the `#line N` echo above it shows which line it was.
  Over `mac-telnet`, `Script Error: 5` is a file that ended in `:return 5`
- Any other text, when `execute` finds that the script stopped before its end
  (for example, `cannot make shallow copy`). A script that ran `/quit` ends with
  `interrupted`

## Fix

Inspect the RouterOS failure message, then adjust the path, attributes, or
request shape accordingly.

If a script stopped partway, the statements before the failing one have already
run. Check their effect before you run the script again.

In `api /execute`, a script that catches an error and prints it
last (`:onerror e in={…} do={:put $e}`) returns the same text as one that failed,
so it gets this error too. So does an `/import verbose=yes` file that prints
`Script Error:` last. Print something else last to show that it succeeded; in an
imported file, do that on a later line of the file.

`execute` can tell a caught error from a failure, except in a script that runs
stored code (`/import` included) or returns another command's output, such as
`:execute … as-string`. Those can get this error for text they print last, and so
can a script that is sent without the end marker, such as one that ends in a `\`
continuation. The [execute README](../../../commands/execute/README.md) lists the
cases.
