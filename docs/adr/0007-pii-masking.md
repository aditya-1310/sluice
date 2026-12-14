# ADR 0007: masking personal data

Date: 2026-12-15. Status: accepted.

Some operators must not send customers' personal data to a third-party model. M5 replaces it with placeholders
before the request leaves the gateway and puts the real values back into the reply, so the client sees a normal
answer and the provider never sees the data.

## Decisions

1. **Rule-based detectors, chosen in the config.** `pii.mask` lists the kinds to mask: `email`, `phone`, `card`
   (13 to 19 digits that pass the Luhn check), `ssn` (US, `123-45-6789`, with the impossible ranges excluded) and `ip`
   (IPv4). Rules are predictable, fast and explainable. They miss things a trained model would find (names,
   addresses); their precision and recall are measured on a labelled set, not assumed.

2. **Every string in the request is masked, except structural fields.** That covers message text, system prompts,
   names, embeddings input, earlier tool-call arguments and tool results. Left alone: identifiers, roles, model
   names, types, and binary payloads (base64 data, URLs), which masking would corrupt.

3. **Placeholders are deterministic within a request:** `<EMAIL_1>`, `<PHONE_2>`, numbered in order of first
   appearance, the same value always getting the same placeholder. The same request therefore masks to the same
   bytes every time, which keeps provider-side prompt caching working. Numbers already present in the original text
   (someone writing `<EMAIL_1>` themselves) are skipped, so the gateway never "unmasks" text the user wrote.

4. **A request with nothing to mask is forwarded byte for byte, exactly as before.** "Nothing" is checked twice:
   in the parsed request and in the raw bytes, because a duplicate key can hide a second copy of a field that the
   parser drops. A body that is not a JSON object cannot be checked, so with masking on it is refused with a 400. Only a request that actually
   contained personal data is rewritten (parsed, masked, serialised again). This is the one deliberate exception to
   byte-exact forwarding (ADR 0003), and it applies only when there is something to protect.

5. **Replies are unmasked before the client sees them.**
   - A whole reply is read in full, placeholders are replaced with the original values (escaped for JSON), and it is
     sent with its new length.
   - A stream is rewritten event by event. A placeholder can be split across two events (`<EMA` then `IL_1>`), so
     text that might be the start of a placeholder is held back until the next event shows whether it is one, and
     whatever is held at the end of the stream is sent before the final event. Only the text inside the content
     fields is touched; the rest of each event is passed on.
   - A reply that contains no placeholders reaches the client unchanged in content.

6. **Masked requests skip the cache.** A stored reply contains placeholders that only mean something with the
   mapping of the request that produced it. Rather than store mappings next to replies, requests that were masked
   neither read nor fill the cache.

7. **The mapping lives only in the memory of the request.** It is never logged, stored or sent anywhere.

## Measured in M5

- `src/bin/pii-eval.ts`: precision and recall per kind on a labelled set (`bench/data/pii-samples.jsonl`, small and
  hand-written; a larger public set should replace it for published numbers).
- `bench/micro/pii.ts`: time to mask a request and to unmask a reply, per kilobyte.

## Not in M5

- Names, addresses and other free-form personal data (needs a trained model).
- Masking inside tool calls and tool results.
- Unmasking text the model *derived* from a placeholder (for example if it rewrites `<EMAIL_1>` as `EMAIL_1`).

## Changes after review

- **No input may make detection slow.** Every pattern is length-bounded or anchored; the email pattern only starts
  where an address can start. Before this, 100 KB of a single letter took about 8 seconds and blocked the gateway.
- **Detection runs on a normalised copy of the text** of the same length: non-breaking spaces, full-width digits and
  zero-width characters no longer hide data. Values are taken from the original text.
- **Phone numbers next to each other** (separated only by spaces) are found one by one. Pieces found by splitting must
  look like phone numbers on their own, so a card number is not cut into phones.
- IP addresses at the end of a sentence, phone extensions, 19-digit cards and SSNs written with spaces are found.
- **Streams:** tool-call arguments are unmasked too (JSON-escaped), an unterminated last event is still unmasked, text
  held back at the end of a choice goes into its finishing event so the order is kept, and any extra event carries
  the same envelope (id, model, ...) as the real ones.
- **Whole replies:** JSON replies are parsed and every string unmasked, which also covers escaped placeholders such as
  `\u003cEMAIL_1\u003e`; other replies are unmasked as plain text, without JSON escaping.
- Placeholders the user wrote anywhere in the request are reserved.
- Rewriting a masked request re-serialises its JSON, so numbers beyond 2^53 lose precision. Accepted.
