# `routeros/mac-telnet-pager`

RouterOS opened the pager while answering a MAC-Telnet command. The reader
quit the pager and waited for the prompt. It discarded the partial response.
The session can accept another command.

## Typical triggers

A `print` produces more rows than fit on the screen, or the console pages
a wide row horizontally.

## Fix

Add `without-paging` to the `print`, for example
`/ip/address/print without-paging`. If a script also changes the device, check
which changes already ran before repeating it.
