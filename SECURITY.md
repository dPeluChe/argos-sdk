# Security

## Reporting a vulnerability

Do not open a public issue. Report it in private from this repository's
[Security tab](https://github.com/dPeluChe/argos-sdk/security/advisories/new),
which only the maintainers can read.

Say which version of `@argos/browser` it affects, how to reproduce it and what
it lets somebody do. Leave out real keys, DSNs and personal data.

## Supported versions

Fixes go out in a new version. Only the latest release gets them: a published
tarball is never replaced, since lockfiles pin its checksum.

## What is not a vulnerability

The public key in a DSN is meant to be in the browser: it can only send events
to its project. A project's allowed origins limit who may use it.
