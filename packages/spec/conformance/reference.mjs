/** Independent oracle for the JSON values carried by the conformance corpus. */
export function reference(value) {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
    case 'boolean':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) {
        throw new TypeError('Number is outside the canonical JSON number policy');
      }
      return JSON.stringify(value);
    case 'object':
      if (Array.isArray(value)) return '[' + value.map(reference).join(',') + ']';
      return '{' + Object.keys(value).sort().map((member) =>
        JSON.stringify(member) + ':' + reference(value[member])).join(',') + '}';
    default:
      throw new TypeError('Value has no JSON form');
  }
}

/**
 * Decode strict UTF-8 and reject repeated object member names before returning
 * a JSON value. The scanner checks the decoded names, so "a" and "\u0061"
 * collide. JSON.parse establishes grammar validity; it is never the serializer.
 */
export function parseInput(base64) {
  const bytes = Buffer.from(base64, 'base64');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const parsed = JSON.parse(text);
  let at = 0;
  const whitespace = () => { while (/[\t\n\r ]/.test(text[at] ?? '') && at < text.length) at++; };
  const string = () => {
    const start = at++;
    while (at < text.length) {
      const character = text[at++];
      if (character === '\\') at++;
      else if (character === '"') return JSON.parse(text.slice(start, at));
    }
    throw new SyntaxError('Unterminated JSON string');
  };
  const visit = () => {
    whitespace();
    if (text[at] === '{') {
      at++;
      whitespace();
      const members = new Set();
      if (text[at] !== '}') {
        for (;;) {
          const member = string();
          if (members.has(member)) throw new SyntaxError('Repeated JSON object member');
          members.add(member);
          whitespace();
          at++; // colon; JSON.parse has validated the grammar
          visit();
          whitespace();
          if (text[at] !== ',') break;
          at++;
          whitespace();
        }
      }
      at++;
    } else if (text[at] === '[') {
      at++;
      whitespace();
      if (text[at] !== ']') {
        for (;;) {
          visit();
          whitespace();
          if (text[at] !== ',') break;
          at++;
        }
      }
      at++;
    } else if (text[at] === '"') {
      string();
    } else {
      while (at < text.length && !/[\t\n\r ,\]}]/.test(text[at])) at++;
    }
  };
  visit();
  return parsed;
}
