# Headless use on Linux: apply a profile at boot or on plug-in

`ps-access apply` can run without a person: from a udev rule, a systemd service or a login script.
This page covers the permissions it needs, what its exit code means, and example files. The
examples are in [`examples/linux`](../examples/linux) and [`examples/nixos`](../examples/nixos).

> The exit codes are covered by tests that run the CLI against a simulated controller. The rules and
> units pass `udevadm verify` and `systemd-analyze verify`, and the NixOS module builds. None of it
> has been run with a physical controller on Linux yet.

## Access without root

HID devices belong to root by default. Copy
[`70-ps-access.rules`](../examples/linux/70-ps-access.rules) to `/etc/udev/rules.d/`, then:

```bash
sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=hidraw
```

The rule gives access to whoever is logged in at the machine (`uaccess`). A service that runs as a
separate, non-root user has no seat, so it needs `GROUP="...", MODE="0660"` in the rule instead. A
service that runs as root needs no rule.

## Exit codes

`ps-access apply <file | share code | url | preset id> <1..3>` never prompts.

| exit code | meaning |
|---|---|
| `0` | The profile was written. With `--dry-run`: the change was printed and nothing was written. |
| `1` | It failed. One line on stderr starts with `error: `. |

Every failure is exit code 1 today. To tell them apart, check the condition directly rather than
matching the message, which may change:

| situation | stderr today | how to check for it |
|---|---|---|
| No controller connected | `error: No Access Controller connected ...` | `ps-access list --json` prints `[]` (and exits 0) |
| No permission | `error: cannot open device with path /dev/hidrawN` | `test -r /dev/hidrawN && test -w /dev/hidrawN` |
| Several controllers, none chosen | `error: Multiple controllers connected ...` | pass `--device <serial or /dev/hidrawN>`, or `--all` |
| Backup could not be saved | `error: EACCES: ... captures/` | see [Backups](#backups) |
| Bad arguments, unreadable profile | `error: usage: ...`, `error: ENOENT: ...` | |
| `node-hid` missing or not loadable | `error: controller access needs node-hid ...`, `error: node-hid couldn't load ...` | `ps-access list` also exits 1 |

Three things that exit code 0 does not tell you:

- **Whether the controller kept the profile.** `apply` reads the slot back and prints what changed,
  but does not fail if it isn't what was sent. Compare afterwards: `ps-access diff 1 profile.json`
  prints `(no change)` when they match. `diff` exits 0 either way, so test its output:

  ```bash
  ps-access apply profile.json 1 && ps-access diff 1 profile.json | grep -qF '(no change)'
  ```

  `diff` compares the name, the buttons and the ports, not the stick tuning.
- **Whether the command exists.** A misspelled command prints the help and exits 0.
- **With `--all`, which controllers were done.** It stops at the first failure with exit code 1;
  controllers before that one have been written.

## Backups

Every write first saves all 3 profiles to `captures/`, next to `cli.mjs`. If that fails, nothing is
written and the exit code is 1. So the user that runs `apply` must be able to write there. For a
global install owned by root, that means running the service as root, as the example does. For an
install on a read-only file system, link `captures` to a writable directory when packaging
([`package.nix`](../examples/nixos/package.nix) does this).
[#10](https://github.com/johnhenry/ps-access/issues/10) is about making the location configurable.

There is no clean-up: one file is added per write. The example service compares first and skips the
write when the slot already holds the profile, which also avoids rewriting the controller on every
plug-in.

## Apply when the controller is plugged in

1. Save the profile as `/etc/ps-access/profile.json`: export it from the web Library, or run
   `ps-access export 1 profile.json`.
2. Copy [`ps-access-apply@.service`](../examples/linux/ps-access-apply@.service) to
   `/etc/systemd/system/` and set the paths and the slot at the top of `[Service]`.
3. Copy [`71-ps-access-apply.rules`](../examples/linux/71-ps-access-apply.rules) to
   `/etc/udev/rules.d/`.
4. `sudo systemctl daemon-reload && sudo udevadm control --reload-rules`, then replug the controller.

`systemctl status 'ps-access-apply@*'` and `journalctl -u 'ps-access-apply@*'` show the result. The
unit fails if `apply` fails or if the slot does not match afterwards, and is skipped if it already
matched.

Anyone who can edit the profile file decides what the controller's buttons do, so keep it writable
by root only.

The profile channel only exists over USB, and the rules only match USB, so nothing happens when the
controller connects over Bluetooth. A PlayStation 5 overwrites the profiles with its own; the next
plug-in to this machine applies yours again.

## NixOS

[`examples/nixos/ps-access.nix`](../examples/nixos/ps-access.nix) is a small module that does all of
the above, and [`package.nix`](../examples/nixos/package.nix) builds the CLI from a checkout:

```nix
{ pkgs, ... }:
let src = /path/to/ps-access; in {
  imports = [ "${src}/examples/nixos/ps-access.nix" ];
  services.ps-access = {
    enable = true;
    package = pkgs.callPackage "${src}/examples/nixos/package.nix" { };
    profile = ./my-profile.json;
    slot = 1;
  };
}
```

With this package the backups go to `/var/lib/ps-access`, which only root can write to. Reading
commands work for the logged-in user, but writes from the command line need `sudo`.
