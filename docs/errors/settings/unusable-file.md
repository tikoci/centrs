# `settings/unusable-file`

`centrs.env` is a broken symlink or not a regular file, so `settings set` and
`settings reset` cannot edit it. Nothing was written.

## Typical triggers

- `centrs.env` is a symlink to a file that is not there, such as a dotfiles
  checkout that was moved or a volume that is not mounted *(unit)*.
- `centrs.env` is a symlink that leads back to itself *(unit)*.
- The path, or what the symlink points to, is a directory *(unit)*.

A `centrs.env` that does not exist is not this error: `settings set` creates it.

## Fix

- Check the path in `context.settingsFile`, for example with `ls -l`.
- Mount or restore the file the symlink points to, or correct the link.
- To start over, remove the link. The next `settings set` creates a regular file.

Other commands read a broken `centrs.env` symlink as no settings file.
