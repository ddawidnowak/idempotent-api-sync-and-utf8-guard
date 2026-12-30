import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  escapeXml,
  guardXmlText,
  stripLoneSurrogates,
  truncateUtf8XmlSafe,
  utf8ByteLength,
  verifyXmlUtf8Invariants,
} from '../src/utf8-xml-guard.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..');

describe('UTF-8 140-Byte & XML/XSD Safe Truncation Guard', () => {
  it('escapes all five XML 1.0 predefined entities accurately', () => {
    const raw = `Acme & <Corp> "Quote" 'Apostrophe'`;
    const res = truncateUtf8XmlSafe(raw);
    assert.equal(
      res.value,
      'Acme &amp; &lt;Corp&gt; &quot;Quote&quot; &apos;Apostrophe&apos;',
    );
    assert.equal(res.truncated, false);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('handles null, undefined, and empty strings safely', () => {
    for (const val of [null, undefined, '']) {
      const res = truncateUtf8XmlSafe(val);
      assert.equal(res.value, '');
      assert.equal(res.charLength, 0);
      assert.equal(res.byteLength, 0);
      assert.equal(res.truncated, false);
      assert.equal(escapeXml(val), '');
    }
  });

  it('rejects non-string inputs and invalid bounds with explicit errors', () => {
    assert.throws(() => truncateUtf8XmlSafe(12345), TypeError);
    assert.throws(() => escapeXml({}), TypeError);
    assert.throws(() => utf8ByteLength(42), TypeError);
    assert.throws(() => truncateUtf8XmlSafe('ok', { maxChars: 0 }), RangeError);
    assert.throws(() => truncateUtf8XmlSafe('ok', { maxBytes: -5 }), RangeError);
    assert.throws(() => truncateUtf8XmlSafe('ok', { maxBytes: 12.5 }), RangeError);
  });

  it('truncates pure 2-byte Polish diacritics to exactly 70 chars / 140 UTF-8 bytes', () => {
    const polish = 'ąćęłńóśźżĄ'.repeat(10); // 100 chars, 200 UTF-8 bytes
    const res = truncateUtf8XmlSafe(polish, { maxChars: 140, maxBytes: 140 });
    assert.equal(res.charLength, 70);
    assert.equal(res.byteLength, 140);
    assert.equal(res.truncated, true);
    assert.equal(res.droppedCodePoints, 30);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('never splits a 2-byte Polish character at the 139-byte boundary', () => {
    const input = 'A'.repeat(139) + 'ź' + 'tail';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 139);
    assert.equal(res.charLength, 139);
    assert.equal(res.value, 'A'.repeat(139));
    assert.equal(res.truncated, true);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('fits a 2-byte Polish character cleanly at the 138-byte boundary (140 bytes total)', () => {
    const input = 'A'.repeat(138) + 'ź' + 'X';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 140);
    assert.equal(res.charLength, 139);
    assert.equal(res.value.endsWith('ź'), true);
    assert.equal(res.truncated, true);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('never splits a 3-byte UTF-8 symbol (€) at the 138-byte boundary', () => {
    const input = 'E'.repeat(138) + '€99';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 138);
    assert.equal(res.value, 'E'.repeat(138));
    assert.equal(res.truncated, true);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('never splits a 4-byte astral Unicode character (surrogate pair) at the 137-byte boundary', () => {
    const input = 'S'.repeat(137) + '🚀' + 'end';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 137);
    assert.equal(res.value, 'S'.repeat(137));
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('fits a 4-byte astral Unicode character cleanly at the 136-byte boundary (140 bytes)', () => {
    const input = 'S'.repeat(136) + '🚀' + 'end';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 140);
    assert.equal(res.charLength, 138); // 136 + 2 UTF-16 code units
    assert.equal(res.codePointLength, 137);
    assert.equal(res.value.endsWith('🚀'), true);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('never emits a partial XML entity at 136 bytes + & (&amp; = 5 bytes)', () => {
    const input = 'X'.repeat(136) + '&next';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 136);
    assert.equal(res.value, 'X'.repeat(136));
    assert.equal(res.value.includes('&'), false);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('fits &amp; cleanly at 135 bytes + & (140 bytes exact)', () => {
    const input = 'X'.repeat(135) + '&next';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.byteLength, 140);
    assert.equal(res.charLength, 140);
    assert.equal(res.value.endsWith('&amp;'), true);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('truncates pure ampersands to exactly 28 x &amp; (140 chars / 140 bytes)', () => {
    const input = '&'.repeat(40);
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.value, '&amp;'.repeat(28));
    assert.equal(res.charLength, 140);
    assert.equal(res.byteLength, 140);
    assert.equal(res.droppedCodePoints, 12);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('truncates quotes (&quot; = 6 bytes) to 23 x &quot; (138 bytes exact)', () => {
    const input = '"'.repeat(30);
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.value, '&quot;'.repeat(23));
    assert.equal(res.byteLength, 138);
    assert.equal(res.charLength, 138);
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('strips illegal XML 1.0 C0 control characters while preserving TAB, LF, CR', () => {
    const input = 'Acme\u0000\u0007\u001F\tLine1\r\nLine2\u007F&ok';
    const res = truncateUtf8XmlSafe(input);
    assert.equal(res.value, 'Acme\tLine1\r\nLine2&amp;ok');
    assert.equal(verifyXmlUtf8Invariants(res.value).ok, true);
  });

  it('strips unpaired UTF-16 surrogates so UTF-8 encoding never produces U+FFFD', () => {
    const broken = 'Acme\uD800Corp\uDC00Valid🚀';
    const cleaned = stripLoneSurrogates(broken);
    assert.equal(cleaned, 'AcmeCorpValid🚀');
    const guarded = guardXmlText(broken);
    assert.equal(guarded, 'AcmeCorpValid🚀');
    assert.equal(verifyXmlUtf8Invariants(guarded).ok, true);
  });

  it('respects asymmetric maxChars < maxBytes constraint when configured', () => {
    const res = truncateUtf8XmlSafe('ABCDEFGHIJKLMNOP', { maxChars: 10, maxBytes: 140 });
    assert.equal(res.value, 'ABCDEFGHIJ');
    assert.equal(res.charLength, 10);
    assert.equal(res.byteLength, 10);
    assert.equal(verifyXmlUtf8Invariants(res.value, { maxChars: 10, maxBytes: 140 }).ok, true);
  });

  it('guards realistic synthetic Acme Corp ISO 20022 remittance payload cleanly', () => {
    const remittance =
      'Acme Corp Sp. z o.o. — CNT-2026-001 & załącznik <PILNE> "zażółć gęślą jaźń" ąćęłńóśźżĄĆĘŁŃÓŚŹŻ: rozliczenie usług doradczych Q2/2026 €15000';
    const res = truncateUtf8XmlSafe(remittance, { maxChars: 140, maxBytes: 140 });
    assert.ok(res.charLength <= 140);
    assert.ok(res.byteLength <= 140);
    assert.equal(res.truncated, true);
    assert.equal(verifyXmlUtf8Invariants(res.value, { maxChars: 140, maxBytes: 140 }).ok, true);
  });

  it('satisfies invariants across 150 deterministic pseudo-random mixed payloads (property fuzz)', () => {
    const alphabet = [
      'A', 'z', '0', ' ', '-', '/',
      'ą', 'ć', 'ę', 'ł', 'ń', 'ó', 'ś', 'ź', 'ż', 'Ą', 'Ć', 'Ł', 'Ź',
      '&', '<', '>', '"', "'",
      '€', '—', '™', '🚀',
      '\u0000', '\u0007', '\t',
    ];
    let seed = 0x51a7c3;
    const nextInt = (max) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    for (let i = 0; i < 150; i += 1) {
      const len = 60 + nextInt(180);
      let raw = '';
      for (let j = 0; j < len; j += 1) {
        raw += alphabet[nextInt(alphabet.length)];
      }
      const res = truncateUtf8XmlSafe(raw, { maxChars: 140, maxBytes: 140 });
      const check = verifyXmlUtf8Invariants(res.value, { maxChars: 140, maxBytes: 140 });
      assert.equal(
        check.ok,
        true,
        `Fuzz iteration ${i} violated invariants: ${check.violations.join(', ')}`,
      );
      assert.equal(res.byteLength, utf8ByteLength(res.value));
      assert.equal(res.charLength, res.value.length);
    }
  });

  it('mutation check: verifyXmlUtf8Invariants catches naive UTF-8 byte slicing and split XML entities', () => {
    // Mutant 1: naive Buffer.subarray(0, 140) splitting a 2-byte Polish character
    const polishSample = 'A'.repeat(139) + 'ź';
    const naiveByteCut = Buffer.from(polishSample, 'utf8').subarray(0, 140).toString('utf8');
    const mutant1Check = verifyXmlUtf8Invariants(naiveByteCut);
    assert.equal(mutant1Check.ok, false);
    assert.ok(mutant1Check.violations.includes('INVALID_UTF8_SEQUENCE'));

    // Mutant 2: naive .slice(0, 140) after XML escaping cuts inside "&amp;"
    const entitySample = escapeXml('A'.repeat(136) + '&next');
    const naiveEntityCut = entitySample.slice(0, 140); // ends in "&amp" without ";"
    const mutant2Check = verifyXmlUtf8Invariants(naiveEntityCut);
    assert.equal(mutant2Check.ok, false);
    assert.ok(
      mutant2Check.violations.some((v) => v.startsWith('MALFORMED_OR_UNESCAPED_ENTITY')),
    );

    // Mutant 3: escaping AFTER slicing 140 chars causes byte overflow (>140 bytes)
    const sliceFirstThenEscape = escapeXml(('ą'.repeat(80) + '&').slice(0, 140));
    const mutant3Check = verifyXmlUtf8Invariants(sliceFirstThenEscape);
    assert.equal(mutant3Check.ok, false);
    assert.ok(mutant3Check.violations.some((v) => v.startsWith('BYTE_LIMIT_EXCEEDED')));

    // Mutant 4: unescaped XML delimiter
    const mutant4Check = verifyXmlUtf8Invariants('Acme <Corp>');
    assert.equal(mutant4Check.ok, false);
    assert.ok(mutant4Check.violations.includes('UNESCAPED_XML_DELIMITER'));
  });
});

describe('Oracle 19c PL/SQL UTF-8 XML Guard Static Invariants', () => {
  const sql = readFileSync(join(REPO_ROOT, 'oracle/utf8_xml_guard.sql'), 'utf8');
  const nonCommentLines = sql
    .split(/\r?\n/)
    .filter((line) => !/^\s*--/.test(line))
    .join('\n');

  it('defines pkg_utf8_xml_guard and deterministic truncate_utf8_xml_safe', () => {
    assert.match(sql, /CREATE OR REPLACE PACKAGE pkg_utf8_xml_guard/i);
    assert.match(sql, /CREATE OR REPLACE PACKAGE BODY pkg_utf8_xml_guard/i);
    assert.match(sql, /CREATE OR REPLACE FUNCTION truncate_utf8_xml_safe/i);
    assert.match(sql, /RETURN VARCHAR2 DETERMINISTIC/i);
  });

  it('enforces BOTH LENGTH() and LENGTHB() checks against p_max_chars and p_max_bytes', () => {
    assert.match(nonCommentLines, /LENGTH\s*\(\s*v_escaped\s*\)/i);
    assert.match(nonCommentLines, /LENGTHB\s*\(\s*v_escaped\s*\)/i);
    assert.match(nonCommentLines, /v_cur_chars\s*\+\s*v_esc_chars\s*>\s*p_max_chars/i);
    assert.match(nonCommentLines, /v_cur_bytes\s*\+\s*v_esc_bytes\s*>\s*p_max_bytes/i);
  });

  it('escapes all 5 XML entities and never calls unsafe raw SUBSTRB()', () => {
    for (const entity of ['&amp;', '&lt;', '&gt;', '&quot;', '&apos;']) {
      assert.ok(nonCommentLines.includes(entity), `Missing entity ${entity}`);
    }
    assert.doesNotMatch(
      nonCommentLines,
      /\bSUBSTRB\s*\(/i,
      'Raw SUBSTRB() can split multi-byte UTF-8 characters',
    );
  });

  it('includes an executable anonymous test block verifying Polish diacritics and XML entities', () => {
    assert.match(sql, /SET SERVEROUTPUT ON/i);
    assert.match(sql, /ąćęłńóśźż/);
    assert.match(sql, /ALL ORACLE UTF-8 XML GUARD TESTS PASSED/);
  });
});
