# 1. Record usage in consumer tests

## Context

To say who a change breaks, something has to know which fields each consumer reads. Requests are easy to observe. Reads
happen inside the consumer, after the response has arrived.

## Decision

`recordUsage` wraps the `fetch` that a consumer's tests already use and hands out the JSON body behind a `Proxy`. Each
path that is looked at goes into a file that the consumer commits.

This is complete for what the tests run. A consumer computes the same result until it looks at something that changed,
so a change that alters the result is at a place that was looked at. Looking for a field that is not there counts,
because the result depends on that too. So do `in`, `Object.keys` and the length of a list.

## Consequences

- Code that no test runs is invisible. This is the largest limit of the tool.
- Reading everything cannot be told from needing everything. `JSON.stringify`, a spread or a comparison of the whole
  body in an assertion records all of it, and causes false alarms.
- Two globals are replaced in the test process. `structuredClone` refuses proxies, so its replacement accepts these.
  `JSON.parse` is replaced because openapi-fetch, ky, ofetch and axios take the body as text and parse it themselves.
  That is followed only when a package in `node_modules` parses the text at once. In every other case the text counts as
  read completely. A package that parses the text and also keeps it somewhere is not found out.
- `util.inspect` and `console.log` look through a proxy without triggering it. What they print is not recorded.

## Alternatives considered

- Expectations written by each consumer, as in Pact. They can say more, such as which values matter, and Pact checks
  them against the real provider. They are also a second description of the consumer that someone has to keep true.
- Reading the consumers' source code. It covers code without tests, but loses the trail at `any`, at a computed key and
  at every function that takes a whole object, which is where it matters.
- Traffic or access logs. They show the operations and inputs, and nothing about which fields of a response are read.
- Getters instead of a proxy. `structuredClone` would work, but `Object.keys`, `in` and reads of missing fields would go
  unnoticed.
