/**
 * UTF-8 140-Byte & XML/XSD Safe Truncation Guard.
 *
 * Guarantees BOTH `charLength <= maxChars` AND `byteLength <= maxBytes`
 * AFTER XML 1.0 entity escaping (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&apos;`),
 * without ever splitting a multi-byte UTF-8 character, a UTF-16 surrogate pair,
 * or an XML entity reference.
 *
 * Designed for ISO 20022 `Max140Text` remittance payloads, ERP-to-OpenAPI bridges,
 * and XML/XSD-constrained enterprise messaging.
 */

const XML_ENTITY_MAP = Object.freeze({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
});

// XML 1.0 forbids C0 control characters except TAB (0x09), LF (0x0A), and CR (0x0D).
const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

/**
 * Compute exact UTF-8 byte length of a JS string.
 * @param {string} text
 * @returns {number}
 */
export function utf8ByteLength(text) {
  if (typeof text !== 'string') {
    throw new TypeError('Expected string input for utf8ByteLength');
  }
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Remove unpaired UTF-16 surrogates so the string always encodes cleanly to valid UTF-8.
 * @param {string} text
 * @returns {string}
 */
export function stripLoneSurrogates(text) {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i += 1;
      }
      // Drop lone high surrogate cleanly.
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop lone low surrogate cleanly.
    } else {
      out += text[i];
    }
  }
  return out;
}

/**
 * Escape a single Unicode code point for XML 1.0 text/attribute contexts.
 * @param {string} char
 * @returns {string}
 */
export function escapeXmlChar(char) {
  return XML_ENTITY_MAP[char] ?? char;
}

/**
 * Escape all 5 XML 1.0 predefined entities across a string.
 * @param {string | null | undefined} input
 * @param {{ stripControlChars?: boolean }} [options]
 * @returns {string}
 */
export function escapeXml(input, options = {}) {
  if (input === null || input === undefined) {
    return '';
  }
  if (typeof input !== 'string') {
    throw new TypeError('Expected string, null, or undefined input for escapeXml');
  }
  const stripControlChars = options.stripControlChars ?? true;
  const wellFormed = stripLoneSurrogates(input);
  const cleaned = stripControlChars
    ? wellFormed.replace(INVALID_XML_CONTROL_RE, '')
    : wellFormed;

  let escaped = '';
  for (const ch of cleaned) {
    escaped += escapeXmlChar(ch);
  }
  return escaped;
}

/**
 * Truncate and XML-escape `input` so the resulting XML-safe string strictly satisfies:
 *   - `value.length <= maxChars` (UTF-16 code units)
 *   - `codePointLength <= maxChars` (Unicode scalar values)
 *   - `Buffer.byteLength(value, 'utf8') <= maxBytes` (UTF-8 bytes)
 * without ever splitting a multi-byte UTF-8 sequence, surrogate pair, or XML entity.
 *
 * @param {string | null | undefined} input
 * @param {{ maxChars?: number, maxBytes?: number, stripControlChars?: boolean }} [options]
 * @returns {{
 *   value: string,
 *   rawKept: string,
 *   charLength: number,
 *   codePointLength: number,
 *   byteLength: number,
 *   truncated: boolean,
 *   droppedCodePoints: number,
 *   originalEscapedByteLength: number
 * }}
 */
export function truncateUtf8XmlSafe(input, options = {}) {
  const maxChars = options.maxChars ?? 140;
  const maxBytes = options.maxBytes ?? 140;
  const stripControlChars = options.stripControlChars ?? true;

  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new RangeError('maxChars must be a positive integer');
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive integer');
  }

  if (input === null || input === undefined || input === '') {
    return {
      value: '',
      rawKept: '',
      charLength: 0,
      codePointLength: 0,
      byteLength: 0,
      truncated: false,
      droppedCodePoints: 0,
      originalEscapedByteLength: 0,
    };
  }

  if (typeof input !== 'string') {
    throw new TypeError('Expected string, null, or undefined input for truncateUtf8XmlSafe');
  }

  const wellFormed = stripLoneSurrogates(input);
  const cleaned = stripControlChars
    ? wellFormed.replace(INVALID_XML_CONTROL_RE, '')
    : wellFormed;

  let value = '';
  let rawKept = '';
  let charLength = 0;
  let codePointLength = 0;
  let byteLength = 0;
  let droppedCodePoints = 0;
  let originalEscapedByteLength = 0;
  let stopped = false;

  for (const ch of cleaned) {
    const escapedToken = escapeXmlChar(ch);
    const tokenBytes = Buffer.byteLength(escapedToken, 'utf8');
    originalEscapedByteLength += tokenBytes;

    if (stopped) {
      droppedCodePoints += 1;
      continue;
    }

    const tokenCharLen = escapedToken.length;
    const tokenCodePoints = escapedToken === ch ? 1 : escapedToken.length;

    if (
      charLength + tokenCharLen > maxChars ||
      codePointLength + tokenCodePoints > maxChars ||
      byteLength + tokenBytes > maxBytes
    ) {
      stopped = true;
      droppedCodePoints += 1;
      continue;
    }

    value += escapedToken;
    rawKept += ch;
    charLength += tokenCharLen;
    codePointLength += tokenCodePoints;
    byteLength += tokenBytes;
  }

  return {
    value,
    rawKept,
    charLength,
    codePointLength,
    byteLength,
    truncated: stopped,
    droppedCodePoints,
    originalEscapedByteLength,
  };
}

/**
 * Convenience wrapper returning only the guaranteed XML-escaped, UTF-8 byte-bounded string.
 * @param {string | null | undefined} input
 * @param {number} [maxChars=140]
 * @param {number} [maxBytes=140]
 * @returns {string}
 */
export function guardXmlText(input, maxChars = 140, maxBytes = 140) {
  return truncateUtf8XmlSafe(input, { maxChars, maxBytes }).value;
}

/**
 * Verify all post-conditions of an XML-escaped UTF-8 bounded string.
 * Useful in contract tests, mutation tests, and mock API server validation.
 *
 * @param {string} escapedText
 * @param {{ maxChars?: number, maxBytes?: number }} [options]
 * @returns {{ ok: boolean, violations: string[], charLength: number, byteLength: number }}
 */
export function verifyXmlUtf8Invariants(escapedText, options = {}) {
  const maxChars = options.maxChars ?? 140;
  const maxBytes = options.maxBytes ?? 140;
  const violations = [];

  if (typeof escapedText !== 'string') {
    return {
      ok: false,
      violations: ['VALUE_NOT_STRING'],
      charLength: 0,
      byteLength: 0,
    };
  }

  const charLength = escapedText.length;
  const codePointLength = Array.from(escapedText).length;
  const byteLength = Buffer.byteLength(escapedText, 'utf8');

  if (charLength > maxChars || codePointLength > maxChars) {
    violations.push(`CHAR_LIMIT_EXCEEDED:${charLength}>${maxChars}`);
  }
  if (byteLength > maxBytes) {
    violations.push(`BYTE_LIMIT_EXCEEDED:${byteLength}>${maxBytes}`);
  }

  // Round-trip check catches broken UTF-8 sequences or lone surrogates.
  const roundTripped = Buffer.from(escapedText, 'utf8').toString('utf8');
  if (roundTripped !== escapedText || escapedText.includes('\uFFFD')) {
    violations.push('INVALID_UTF8_SEQUENCE');
  }

  // Forbidden XML 1.0 C0 control characters.
  if (INVALID_XML_CONTROL_RE.test(escapedText)) {
    violations.push('INVALID_XML_CONTROL_CHAR');
  }

  // Unescaped `<`, `>`, `"`, `'` must never appear.
  if (/[<>"']/.test(escapedText)) {
    violations.push('UNESCAPED_XML_DELIMITER');
  }

  // Every `&` must introduce one of the 5 complete XML entities (catches raw `&` and truncated `&am`).
  const ampRe = /&/g;
  let match;
  while ((match = ampRe.exec(escapedText)) !== null) {
    const slice = escapedText.slice(match.index);
    if (!/^&(amp|lt|gt|quot|apos);/.test(slice)) {
      violations.push(`MALFORMED_OR_UNESCAPED_ENTITY_AT_${match.index}`);
      break;
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    charLength,
    byteLength,
  };
}
