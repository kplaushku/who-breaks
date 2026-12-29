# Usage file

One JSON file per consumer, meant to be committed. `recordUsage` writes it for JavaScript. A recorder for another language
can write the same format.

```json
{
  "format": 1,
  "consumer": "website",
  "operations": {
    "POST /events/{eventId}/bookings": {
      "test": "booking gives the code",
      "sends": {
        "body": "booking gives the code",
        "body.email": "booking gives the code",
        "body.payment": "booking gives the code",
        "body.seats": "booking gives the code"
      },
      "values": {
        "body.payment": ["card"]
      },
      "responses": {
        "201": {
          "body.code": "booking gives the code",
          "status": "booking gives the code"
        }
      }
    }
  }
}
```

Operations are named by method and path as in the OpenAPI document. The names of path parameters may differ from the
API's own copy. A fact is a path and the name of one test that saw it. If several did, the first name in code unit order
is kept, so that the file does not depend on the order of the tests. Keys are sorted for the same reason.

## Paths

| Path                                              | Meaning                                                                                           |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `query.page`, `header.x-region`, `cookie.session` | a parameter; header names are in lower case                                                       |
| `body`                                            | the body as a whole                                                                               |
| `body.items[].price`                              | a field in the elements of an array                                                               |
| `body.rates{}`                                    | an entry of an object whose keys are data (`additionalProperties`); the keys are not written down |
| `body["unit price"]`                              | a name with characters other than letters, digits, `_`, `$` and `-`, as a JSON string             |
| `body.customer.*`                                 | all fields of this object, including the question which ones there are                            |
| `body.**`                                         | everything from here on                                                                           |
| `status`                                          | this response was received                                                                        |

## Fields

`sends` lists every input that some call sent, with the objects and arrays around it. Path parameters are left out,
because every call sends them.

`omits` lists inputs that one call sent and another left out. For a field inside an object, only calls that sent the
object count. An input that no call sends needs no entry. A newly required input is checked against this, so a writer
that forgets it hides breaks.

`values` lists, for an input that the document limits to certain values, which of them were sent. If any other value was
sent, the entry is left out, which means that the values are not known. Values never appear in the file otherwise.

`responses` lists, for each status received, `status` and the deepest paths that were read. Reading
`body.customer.name` includes `body.customer`. A field that was looked for and was not there counts as read.

When something cannot be told, write the wider path. `body.**` can cause a false alarm, but not a missed break.

## Merging

Facts are united. An input that is in `sends` on one side only goes to `omits` if the other side sent the object it
belongs to. `values` are united if both sides know them, and dropped otherwise.
