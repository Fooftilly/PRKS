# Identifiers of people and files

`backend/domain/identifiers/schemes.json` lists the outside services that give a
number or an address to a person or a file, such as ORCID, Wikidata and DOI.
Use this list for each field, table and import that stores such a number. Do
not write a second rule.

| Part | Place |
|---|---|
| The rules, with a link to the source of each | `backend/domain/identifiers/schemes.json` |
| Python | `backend/domain/identifiers/schemes.py` |
| TypeScript | `frontend-app/src/domain/identifier-schemes.ts` |
| The rules in the browser | `frontend-app/src/domain/generated/identifier-schemes.ts`, written by `scripts/write_sources.py` |
| Cases that both sides must read alike | `tests/fixtures/identifiers.json` |

## Functions

Both languages have the same three functions. They make no request and store
nothing.

- `recognize(text)` gives the service and the number of an address, of a number
  with a label (`doi:`, `ISBN`), or of a number alone. It gives nothing when the
  text does not name one service. A number alone can be of more than one service:
  digits only are not a VIAF number without an address or a label.
- `normalize(service, number)` gives the one spelling of a number, or nothing.
- `address(service, number)` gives the page of the number.

Store the result of `normalize`. Make each link with `address`, never from the
text of the user.

`web` is each other `http` or `https` address. `recognize` never gives `web`.
The caller decides if such an address is allowed.

## Rules

- The full host MUST fit. `orcid.org.example.com` and `reader@orcid.org` name no
  service.
- Text with a control character, an invisible sign, or a sign that turns the
  direction of text is refused. Text of more than 2048 characters is refused.
- An ORCID and an ISNI have the same check digit (ISO 7064 MOD 11-2). ORCID has
  its own blocks of the ISNI numbers. A number alone in these blocks is an ORCID.
- An arXiv number has no version. A Wikipedia number is the language and the
  title, `en:Hannah_Arendt`.
- An address with a part `.` or `..` in its path names no service: a browser
  opens another path.
- A Wikipedia title with a part `.` or `..` is refused: Wikipedia has no such
  page. A DOI can have such a part. `address` writes the slash before it as
  `%2F`, because a browser changes the path of a link that has such a part.
- A well-formed number is not proof that the page exists.

## Add a service

1. Add an entry to `schemes.json`. `schemes.py` describes each field. A pattern
   uses only what Python and JavaScript read alike.
2. Run `python scripts/write_sources.py`.
3. Add the name to `SERVICE_NAMES` and to
   `frontend-app/src/i18n/locales/en/identifierServices.json`. Run
   `npm run i18n:types` in `frontend-app/`.
4. If the number has more than one spelling, add the spelling function in both
   languages.
5. Add cases to `tests/fixtures/identifiers.json`.
