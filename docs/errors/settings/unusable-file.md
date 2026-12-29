# `settings/unusable-file`

`centrs.env` cannot be read, or is a broken symlink or not a regular file, so it
cannot be edited. Nothing was written.

## Typical triggers

- This user has no permission to read `centrs.env` *(unit)*. Any command that
  takes settings from it stops, rather than run without them.
- `settings set` or `reset`: `centrs.env` is a symlink to a file that is not there, such as a dotfiles
  checkout that was moved or a volume that is not mounted *(unit)*.
- `settings set` or `reset`: it is a symlink that leads back to itself *(unit)*.
- `settings set` or `reset`: the path, or what the symlink points to, is a
  directory *(unit)*.

A `centrs.env` that does not exist is not this error: `settings set` creates it.

## Fix

- Check the path in `context.settingsFile`, for example with `ls -l`.
- Make it readable for this user. Commands other than `settings` can run without
  it: set `CENTRS_SKIP_ENV_FILE=1`. `settings` always reads the file.
- Mount or restore the file the symlink points to, or correct the link.
- To start over, remove the link. The next `settings set` creates a regular file.

Other commands read a broken `centrs.env` symlink as no settings file.
