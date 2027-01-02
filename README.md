# Shelf Elf

A gloriously tacky personal agent that talks you warmer and colder to a
real book on a real shelf. Built during Fly.io Hack-mas, 26 December 2026
to 1 January 2027, to run on a Fly.io Sprite with a Sprites connector.

The sweater is the interface: a Magic Door that reveals the book's Dewey
call number lit gold, flying books that speed up as you get warmer,
Excalibur in a snowdrift that rises when the book is found, and a
miniature back door for reset. The default voice is the Grumpy Caretaker,
who would like you to stop touching the artifacts.

Audio-first by design: every state change is spoken, warmth is never
colour alone, and a one-tap Sensible Sweater toggle strips the tackiness
to large high-contrast type without changing the guidance.

## How it works

1. Speak or type a title. The agent resolves it to a Dewey call number
   (built-in demo shelf first, then Open Library). If no number is on
   record, it says so and asks for the number from your catalogue — it
   never invents one.
2. Read a nearby spine label aloud or type it. The agent answers with
   warmth (FREEZING / CHILLY / TOASTY / BLAZING / FOUND) and direction
   in shelf order.
3. Hunts, sweater mode and a to-be-read list are remembered on the
   Sprite's disk.

Voice runs through the Deepgram Sprites connector (speech-to-text and
text-to-speech via Fly's gateway, so the API key never enters the
Sprite). The server discovers the connector's gateway URL from the
Sprites gateway list at runtime; off-Sprite, browser speech is the
fallback. Camera scanning reads spine labels with on-phone OCR
(Tesseract, label-band crop, frame voting); only the read text reaches
the Sprite, where it is parsed into Dewey candidates.

## Run it

```sh
npm test
npm start   # http://localhost:8080
```

No dependencies; Node 20 or newer.

## Deploy (Fly.io Sprites)

The demo runs on a Sprite named `shelf-elf`, serving port 8080. The
Sprite's URL routes to the service named `http`, and that service must
be registered with a start command — a service with an endpoint but no
command wakes the machine and serves nothing. From a machine with the
Fly CLI, with the app checked out at `~/shelf-elf` on the Sprite:

```sh
fly sprites services register -s shelf-elf http --port 8080 \
  --cwd /home/sprite/shelf-elf -- node server.js
```

Registration replaces any existing `http` service and keeps the public
URL routed to it. Restart defaults to always, so the elf comes back on
its own after the Sprite suspends and wakes. Verify with
`fly sprites services list -s shelf-elf` (the COMMAND column should
show `node server.js`) and by loading the public URL cold, after the
Sprite has gone idle.

## Honest limits

- Dewey distance is shelf order, not physical distance; warmth words say
  how close in the sequence, not how many steps.
- Many libraries shelve fiction by author surname, not number. The elf
  says so when a title lands in the 800s.
- A built-in demo shelf of real books with real Dewey classes runs the
  full loop anywhere, for judges who are not standing in a library.

## Semantic memory (Pinecone)

Found books are embedded with Pinecone's hosted `multilingual-e5-large` model and stored in the `shelf-elf-hunts` index, reached through the Sprites connector gateway (key never enters the Sprite). The demo shelf seeds the index once. The recall button asks for the closest remembered book by meaning. Without the connector, hunts still record to local Sprite-disk memory.

## Accounts

A name plus a PIN claims a private Pinecone namespace, so each hunter's recall searches only their own memory; guests share the default namespace. Registration issues a one-time recovery code (shown once, stored only as a salted hash) that resets a forgotten PIN and rotates itself. Log out returns the browser to guest memory.

## Hardening

The memory endpoint returns only the asking account's hunts; account records
(PIN and recovery hashes) never leave the Sprite. Voice, recall, resolve, and
account endpoints are rate-limited per IP so a public elf cannot be used to
drain connector quota, and outbound catalogue/gateway calls time out instead
of hanging a hunt.

## Local Shelving Profile (Box)

Libraries customize Dewey: edition and truncation, prefixes as separate
sequences (YA, J, FIC, GN, REF, LP), local modifications, Cutter style,
and which ranges live in which aisle. That customization is one JSON
document a librarian authors in Box (`shelving-profile.json`, example in
`shelving-profile.example.json`); Shelf Elf reads it through the Box
connector gateway — list and download only, token never on the Sprite —
and hunts by that library's rules: sequence first, then numeric order.
Edit the document in Box, tap Reload in the menu, and the elf follows
the new rules. Without Box, standard Dewey rules apply.

## Optional WorkOS sign-in

Name-and-PIN accounts and guest memory work with no configuration. Set
`SHELF_ELF_WORKOS=1`, `WORKOS_CLIENT_ID`, and `WORKOS_AUTHKIT_DOMAIN`
on the Sprite and add the WorkOS connector (name prefix `shelf-elf`)
to offer AuthKit sign-in beside the register. The code exchange runs
through the Sprites connector gateway, so the WorkOS API key never
enters the Sprite; the WorkOS user ID becomes the Pinecone namespace
key. Register the redirect URI
`https://shelf-elf-b6me6.sprites.app/auth/callback` in WorkOS.
