# The Subject Export Contract: `GET /api/subject-export`

*What a module answers when a person asks "send me everything you hold about
me" (GDPR Art. 15 and 20), and how the operator collects it from a whole stack.
What each package holds is in [`PII-MAP.md`](./PII-MAP.md); the Platform
Services answer on `GET /api/export`, described there.*

An answer to such a question is wrong in two ways nobody would notice: something
is missing, or somebody else is in it. Everything below exists to make both
visible.

## Who may ask

The operator, with `STACK_OPERATOR_TOKEN`, and nobody else. `PEER_CALLERS` lists
that caller with the scope `export`, which opens these two routes and nothing
more; `deploy/provision.mjs` writes it into every module. Without it the routes
answer `401` to everybody — the standalone default. A module that may read
summaries or hand over records gets no person's data here, nor does one shared
`PEER_TOKEN`, nor a signed-in person whatever their level: a session is for
working with records one by one, and this answer holds them all.

## The question

```
GET /api/subject-export?subject=ada@example.com&also=<value>&party=<id>
GET /api/subject-export/file?…the same…&file=<id from the answer>
```

| Parameter | |
| --- | --- |
| `subject` | once: the e-mail address or sign-in name |
| `also` | up to 20: another address, an IBAN, a name |
| `party` | up to 50: ids of the PS-11 party |

`422` for a question it cannot read, `404` for a file that is not in this
person's answer. Nothing is written but the note that it was asked: a row in
`change_log`, where the module keeps one, and `subject.exported` on PS-07. Both
name the caller; whom it was about stands there as an HMAC, so that the trail
does not become one more place that holds the address.

## Who is certain, and who is not

| Found by | Is it them? |
| --- | --- |
| e-mail address or sign-in name in a column for one, whatever its case | yes |
| PS-11 party id | yes |
| IBAN with valid check digits | yes |
| a row that hangs on such a row (the invoice of that customer) | yes |
| the name | **perhaps** — two people share one |
| address, IBAN or name inside a longer text | the row is about something else and says something about them |

What is certain is in the answer. What is not is in `check_by_hand`, by table,
field and record id: **where** to look, never what stands there.

## The answer

```ts
{
  module: string; subject: string; exported_at: string;
  holds: string;            // what this module holds about people, in a sentence — what an empty answer means
  sections: {
    heading: string; table: string;
    basis: 'about them' | 'done by them';
    rows: Record<string, unknown>[];     // readable field names: "Requester email", "Total (cents)"
  }[];
  files: { id; heading; name; bytes; sha256 }[];   // content: /api/subject-export/file
  check_by_hand: { heading; table; field?; records: string[]; why: string }[];
  left_out: { what: string; why: string }[];
}
```

- **Files** are listed with their SHA-256 and fetched one by one: ten years of
  receipts do not fit into one JSON document.
- **Done by them** — a member of staff who approved, entered or cancelled
  something. The act is theirs, the record is somebody else's: only what was
  done and when, not to whom.
- **Other people** in a row of theirs read `(another person)` (Art. 15(4)): who
  approved it, whom a report was shared with. How many, `left_out` says.
- **Free text** they are certain to be in goes out as written and is listed to be
  read first. Text never meant for them — MOD-12's internal notes, with their
  files — is only listed.
- **Keys** — password hashes, session ids, tokens — stay out, with that reason.

## What a module carries

| File | Kind | What |
| --- | --- | --- |
| `server/subject-export.ts` | copy-in | the routes, who is recognised how, the search, the answer |
| `server/subject-rows.ts` | the module's own | one rule per table: about whom, which columns, which not and why |
| `test/subject-export.test.ts` | copy-in | holds the rules to the database |
| `subjectApp` in `test/fixture.ts` | the module's own | how that suite builds the app |

**A new column needs a decision.** The suite reads the schema and fails for a
column that is neither shown nor left out with a reason, for a column that looks
personal in a table said to hold nobody, for a table without a rule, and for one
that points at a person's row without following it. Then it puts one person into
every table that can hold one, beside another person and a colleague, and checks
that all of it comes out and nothing of the others.

## Collecting it from a stack

```sh
node deploy/export-subject.mjs --manifest ./customers/xy/manifest.json \
  --subject ada@example.com --also DE89370400440532013000 --also "Ada Example" \
  --out ./ada
```

It asks the services first and the modules after, with the party ids and the
names PS-11 and PS-01 know this person by. `./ada` gets `report.json` and the
files, each checked against its hash, readable by the caller alone; the folder has
to be new, so that two people never share one. A stack on release images runs the
same command from its setup image (the stack's own README has it).

- Whoever could not be asked is in `gaps`, `complete` is `false` and the exit code
  is 1. A module that is down, was provisioned before it knew this contract, or
  answers something else is never an empty source.
- `records_to_check_by_hand` counts what a human still has to look at. The tool
  does not decide it, and does not call the report incomplete for it.

## Out of scope

- **Backups.** They hold the same data until they expire.
- **What was sent to others** — the AI vendor, the bank, the mail provider — is
  theirs to answer for.
- **A letter to the person.** The report is what the letter is made from.
