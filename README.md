# who-breaks

[![CI](https://github.com/kplaushku/who-breaks/actions/workflows/ci.yml/badge.svg)](https://github.com/kplaushku/who-breaks/actions/workflows/ci.yml)

Finds the consumers that are affected by a change to an OpenAPI document. The consumers record in their own tests which
inputs they send and which response fields they read, and `who-breaks check` compares two versions of the document
against these recordings.

```console
$ npx who-breaks check --old example/api.yaml --new example/api-next.yaml --usage 'example/usage/*.json'
8 breaking changes: 3 noticed by door-scanner, website

Noticed
  GET /events, response 200
    body[].price changed type from number to string
      website reads it in "listing > shows the price"
  POST /events/{eventId}/bookings
    body.language is new and required
      website leaves it out in "booking gives the code"
  GET /bookings/{code}, response 200
    body.seats[].row can now be null
      door-scanner reads it in "a ticket scanned before is known without a network"

Not noticed by any known consumer
  GET /events
    query.from removed
  GET /events, response 200
    body[].venue.phone removed
  POST /events/{eventId}/bookings
    body.payment no longer accepts "voucher"
  POST /events/{eventId}/bookings, response 201
    body.seats[].row can now be null
  DELETE /bookings/{code}
    operation removed

Added, and will show up in what a consumer reads
  GET /bookings/{code}, response 200
    body.seats[].gate added
      door-scanner reads it in "a ticket scanned before is known without a network"
```

## Quick start

Requires Node 22.18 or later.

```sh
git clone https://github.com/kplaushku/who-breaks
cd who-breaks
npm ci
npm run example
npx who-breaks check --old example/api.yaml --new example/api-next.yaml --usage 'example/usage/*.json'
```

## Usage

### Record a consumer

```sh
npm install --save-dev github:kplaushku/who-breaks
```

Wrap the `fetch` that the tests use, real or mocked:

```ts
import { recordUsage } from 'who-breaks';

const fetch = recordUsage(fakeFetch, { consumer: 'website', spec: 'api.yaml', out: 'usage/website.json' });
```

| Option     | Description                                                                                          |
| ---------- | ---------------------------------------------------------------------------------------------------- |
| `consumer` | Name shown in reports                                                                                |
| `spec`     | OpenAPI document                                                                                     |
| `out`      | Usage file. Delete it before a full test run                                                         |
| `baseUrl`  | Base URL of the API, if `fetch` also calls other services                                            |
| `test`     | Returns the name of the current test. For Vitest and Jest: `() => expect.getState().currentTestName` |

To record code that uses the global `fetch`, assign the wrapped function to `globalThis.fetch`. The usage file contains
paths and test names, is sorted and meant to be committed. The format is documented in
[docs/usage-file.md](docs/usage-file.md).

### Check a change

```yaml
- run: git show origin/main:openapi.yaml > old.yaml
- run: npx who-breaks check --old old.yaml --new openapi.yaml --usage 'consumers/*.json' --public '/v1/**'
```

| Option           | Description                                                             |
| ---------------- | ----------------------------------------------------------------------- |
| `--old`, `--new` | The two versions of the document                                        |
| `--usage`        | Usage files, can be repeated                                            |
| `--public`       | Paths with unknown consumers. Any breaking change there fails the check |
| `--format`       | `text`, `markdown` or `json`                                            |

| Exit code | Meaning                                 |
| --------- | --------------------------------------- |
| 0         | No known consumer is affected           |
| 1         | A consumer or a public path is affected |
| 2         | The check could not be made             |

## How it works

`recordUsage` returns the JSON body behind a `Proxy` that records every path the code accesses, including missing fields.
Code that iterates over an object is recorded as a wildcard.

The comparison checks what one side may send and the other does not expect. It covers operations, parameters, fields,
types, enums, limits, defaults, status codes, headers, media types and security, for OpenAPI 3.0 and 3.1.

The design decisions are in [docs/decisions](docs/decisions).

## Benchmark

`npm run bench` applies 1,018 single changes to an API with 15 operations. After each change three consumers run against
a mock server that implements the changed document.

|                       | behaves differently | behaves the same |
| --------------------- | ------------------: | ---------------: |
| consumer reported     |                 646 |               37 |
| consumer not reported |                   0 |            2,371 |

A comparison without usage files reports 727 breaking changes. 198 of them (27%) affect none of the three consumers, and
`who-breaks` lets 169 of these pass.

## Limitations

- Code that is not covered by a test is not recorded.
- Only `fetch` is supported, including clients based on it (openapi-fetch, ky, ofetch, axios with the fetch adapter).
- Only JSON bodies are analyzed.
- Assertions on a complete response count as reading every field.
- `oneOf`, `anyOf`, `not`, `if` and `discriminator` are compared as a whole.
- Webhooks, callbacks, `$dynamicRef`, OpenAPI 2.0 and 3.2 are not supported.
- New fields are listed but do not fail the check.

## Related projects

- [Pact](https://docs.pact.io) verifies consumer expectations against the real provider.
- [oasdiff](https://github.com/oasdiff/oasdiff) compares OpenAPI documents for any possible consumer.
- [Schemathesis](https://github.com/schemathesis/schemathesis) tests whether an API follows its document.

## License

[MIT](LICENSE)
