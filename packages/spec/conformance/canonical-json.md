# PCC canonical JSON

PCC hashes and signs JSON values in one canonical form, and this page defines it. The vector file beside it, `vectors.jsonl`, is its test data. Every implementation of the form in this repository runs the whole file in its own test suite.

## 1. The bytes

The canonical text of a value is its RFC 8785 serialization (the JSON Canonicalization Scheme), encoded as UTF-8.

## 2. The values PCC admits

- Every number is finite and below 2^53 (9007199254740992) in magnitude. From 2^53 on, doubles skip whole numbers, so a larger number travels as a decimal string.
- No key and no string holds a lone surrogate: a UTF-16 code unit from U+D800 to U+DFFF that isn't half of a valid pair.
- Noncharacters are admitted: U+FDD0 to U+FDEF, and U+xxFFFE and U+xxFFFF on every plane, 66 code points in all. They are written as raw UTF-8, like any other character.
- Anything else is refused with a named rule (section 5), and never written.

## 3. Reading a value from text

Wherever a value arrives as text, it is read in one of two ways before it is canonicalized.

From bytes:
- The bytes are decoded as UTF-8 strictly. A malformed sequence, an overlong form or an encoded surrogate is refused.
- A leading byte-order mark (EF BB BF) is refused.
- The decoded text is then read as below.

From text that a platform has already decoded:
- U+FEFF as the first character is refused.
- The text is one JSON value (RFC 8259), with only JSON whitespace around it.
- A name that appears twice in one object is refused, comparing names after their escapes are read. This check runs before any parser that would keep only one of them.
- A number is judged by the double it parses to, and one outside section 2 is refused. So is a `\u` escape or a raw character that leaves a lone surrogate.
- NaN, Infinity and any other token outside JSON are refused.

U+FEFF inside a string is an ordinary character, and it is admitted.

## 4. Where PCC differs from a stock RFC 8785 library

- A stock library writes 1e30 and every whole number of 2^53 or more. PCC refuses them.
- An I-JSON check (RFC 7493, section 2.1) refuses noncharacters, and PCC admits them. RFC 8785, section 3.1, lists what I-JSON implies for its input: no repeated names, strings expressible as Unicode, and IEEE 754 numbers. Noncharacters aren't on that list. An outside validator that applies I-JSON refuses a record that holds one.
- A parser may skip a leading byte-order mark (RFC 8259, section 8.1). PCC refuses it.

Why the lines fall there:
- A lone surrogate has no UTF-8 form, and implementations differ on it: some refuse it, some replace it and some escape it. Admitting it would give one value more than one text.
- A noncharacter has one UTF-8 form, which every implementation writes the same way, so admitting it can't give one value two texts. Refusing it would make device text that holds one impossible to record.
- Platforms differ on a leading byte-order mark. JavaScript's JSON.parse refuses it, and Python's json.loads refuses it in text but strips it from bytes. Refusing it keeps one text per value.

## 5. The rules a refusal names

| Rule | Section | What it refuses |
|---|---|---|
| number-not-finite | 2 | a number whose double isn't finite, such as 1e400 |
| number-too-large | 2 | a number of 2^53 or more in magnitude, such as 1e30 |
| lone-surrogate | 2 | a lone surrogate in a key or a string, raw or escaped |
| utf8-malformed | 3 | a malformed sequence, an overlong form or an encoded surrogate |
| byte-order-mark | 3 | EF BB BF before the text, or U+FEFF as its first character |
| repeated-name | 3 | a name that appears twice in one object |
| not-json | 3 | anything other than one JSON value with only JSON whitespace around it, NaN and Infinity included |

## 6. The vector file

`vectors.jsonl` holds one vector per line. Each line is a JSON object written in ASCII only: every character outside ASCII is escaped as `\uXXXX`. Its keys, in this order:
- `id`: the group's name and the vector's number in it, from 0001, such as `rfc-number-0007`;
- `group`;
- the input: `text`, the input as JSON text, or `hex`, the input's bytes in lowercase hex (for the malformed UTF-8 and byte-order-mark vectors);
- the result: `canonical`, the expected canonical text, or `refused`, the rule that refuses the input;
- `sha256`, on some vectors: the lowercase hex SHA-256 of the canonical text's UTF-8.

The generator beside the file makes it from a fixed seed. A test regenerates the file and compares the bytes, so the two can't drift. The file holds:
- RFC 8785's number table and its two samples;
- the edges of the admitted range: 2^53-1, 2^53, their negatives, 1e21, 1e-7, -0 and the smallest subnormal;
- a seeded sample of random doubles, measurement-like decimals, safe and unsafe whole numbers, text, and objects with plain keys and with any keys;
- non-finite numbers, lone surrogates (high, low and a reversed pair, in keys and in values, raw and escaped), malformed UTF-8, repeated names (at the top, nested, and spelled two ways), and `__proto__` and `constructor` kept as data;
- noncharacters in keys and in values, raw and escaped, and one key-order vector: in UTF-16 order U+10000 comes before U+FFFF, and in code-point order it comes after;
- byte-order marks before, inside and after a value;
- agent cards that each hold one value the form refuses, and the same card without it.

## 7. Testing an implementation

- Run every vector. Where the file gives `canonical`, the implementation's bytes must equal it. Where it gives `refused`, the implementation must refuse the input. The rule it names isn't compared.
- An implementation that refuses a vector the file admits fails that vector.

## 8. The implementations in this repository

- Each one runs the whole file in its own test suite.
- Where one doesn't meet the form yet, its test holds a list of the vector ids where it departs today. A departure outside the list fails, and so does a listed vector that no longer departs. Another test keeps each list within its first version, so the lists only shrink, until they are empty.
- When an implementation's bytes change, its earlier function is kept, frozen, under a fixed name, and it only checks records. A legacy rule applies only where the record or its store names it. It is chosen before the check, never by a retry.
