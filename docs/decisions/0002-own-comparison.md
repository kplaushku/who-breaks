# 2. Own comparison instead of oasdiff

## Context

[oasdiff](https://github.com/oasdiff/oasdiff) already compares OpenAPI documents, with 815 checks in v1.46.0. The obvious
design is to run it and join its findings with the usage files.

## Decision

`src/compare.ts` does its own comparison with one rule. A request goes from a consumer that knows the old document to a
server that knows the new one, and a response goes the other way. Whatever the sender may send and the receiver does not
expect is a gap. Requests and responses are the same function with the roles swapped, so a kind of change cannot be
handled in one direction and forgotten in the other.

Reasons to write it:

- The join needs the path of a change as data. In oasdiff's JSON output it is part of a sentence, such as "the request
  property `owner/id` became required".
- Schemas contain themselves. A finished report lists a change to such a schema a limited number of times, but a
  consumer may read it three levels down. This comparison follows the paths that consumers use.
- oasdiff judges the contract, so removing an optional response field is information there. Here it matters if someone
  reads that field.

What cannot be compared field by field is compared as a block: `oneOf`, `anyOf`, `not`, `if`, `discriminator`,
`patternProperties` and similar. If anything in the block changed, everyone who touches that value is named.

## Consequences

- About 750 lines to maintain, reading documents included.
- Fewer kinds of change. Sunset dates, stability levels and vendor extensions are ignored.
- A new variant in a `oneOf` names consumers that would not mind.

As a check on the comparison itself, both tools ran on 3,642 pairs of documents from oasdiff's own tests (commit
`eebaa69`). oasdiff reports an error for 3,120 operations, and this comparison reports a change for 2,844 of them. Of
the other 276, 204 are about sunset dates and stability levels, 19 about webhooks, 5 about a vendor extension, and 6 are
additions here. The last 42 were read one by one. Nothing that an existing consumer sends or receives changes in them:
a path parameter is now marked as required, for example, or a query parameter is no longer nullable.

## Alternatives considered

- Joining on oasdiff's text output, for the reasons above and because every consumer of this package would need its
  binary.
- `@apidevtools/json-schema-ref-parser` for `$ref`. With keywords next to a `$ref`, version 16 lets a `required` there
  replace the one behind the reference. OpenAPI 3.1 means both, and 3.0 means neither.
