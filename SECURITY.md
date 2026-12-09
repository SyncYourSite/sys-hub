# Security policy

SyS Hub drives coding agents on real machines, so security reports are taken seriously, even at this early stage.

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private reporting instead:
**Security → Report a vulnerability** on this repository.

Include what you found, how to reproduce it, and what an attacker could do with it. You will get an answer as soon as
possible. The fix will be credited to you if you wish.

## Scope

The project is under active development and has no stable release yet: reports always apply to the `main` branch.
Of particular interest:

- ways for an agent or a machine to run commands outside the `entry.sh` whitelist;
- ways to read or write the Brains, or another run's files, without going through the hub;
- bypasses of the local API protections (Origin check, token, CSP);
- secrets that end up stored or displayed unmasked.
