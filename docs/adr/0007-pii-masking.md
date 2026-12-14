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

2. **Only the text of the conversation is masked:** message text and the system prompt, for both API styles.
   Model names, tool definitions and every other field are left alone.

3. **Placeholders are deterministic within a request:** `<EMAIL_1>`, `<PHONE_2>`, numbered in order of first
   appearance, the same value always getting the same placeholder. The same request therefore masks to the same
   bytes every time, which keeps provider-side prompt caching working. Numbers already present in the original text
   (someone writing `<EMAIL_1>` themselves) are skipped, so the gateway never "unmasks" text the user wrote.

4. **A request with nothing to mask is forwarded byte for byte, exactly as before.** Only a request that actually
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
