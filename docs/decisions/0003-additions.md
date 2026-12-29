# 3. Additions do not fail the check

## Context

A new field in a response counts as compatible by common agreement. It is visible all the same to a consumer that copies
whole objects, and to one that already looks for a field of that name.

## Decision

A new field, a new kind of success, or an input that a consumer already sends without its being documented is listed with
the consumers that will see it. It does not affect the exit code. Additions that no known consumer sees are left out.

## Consequences

A consumer that breaks on an unknown field breaks after a green check. The report names it, but nobody has to read the
report.

## Alternatives considered

- Failing on them. One consumer that writes `{ ...order }` would turn every new field into a red build. It would also
  block a common order of rollout, in which the consumer looks for the field first and the API adds it later.
- Leaving them out. After 9 of the changes in the bench that only add a field, a consumer computes something else.
