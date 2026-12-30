--------------------------------------------------------------------------------
-- File:    oracle/utf8_xml_guard.sql
-- Purpose: Clean-room Oracle 19c (AL32UTF8) PL/SQL package and function that
--          XML-escapes text and truncates safely on character boundaries while
--          guaranteeing BOTH:
--            1. LENGTH(result)  <= p_max_chars (default 140)
--            2. LENGTHB(result) <= p_max_bytes (default 140)
--          AFTER XML 1.0 entity escaping (&amp;, &lt;, &gt;, &quot;, &apos;).
--
-- Notes:
--   - Never uses raw SUBSTRB() on unescaped multi-byte UTF-8 input, preventing
--     split multi-byte sequences (e.g. Polish diacritics, currency symbols)
--     and preventing half-truncated XML entities (e.g. "&am").
--   - Strips illegal XML 1.0 C0 control characters (0x00-0x08, 0x0B, 0x0C,
--     0x0E-0x1F, 0x7F) while preserving TAB (0x09), LF (0x0A), and CR (0x0D).
--   - Designed for ISO 20022 Max140Text remittance payloads and strict XSDs.
--   - 100% clean-room implementation using synthetic Acme Corp test fixtures.
--------------------------------------------------------------------------------

CREATE OR REPLACE PACKAGE pkg_utf8_xml_guard AS
  -- Escape a single character according to XML 1.0 predefined entities.
  FUNCTION escape_xml_char(
    p_char IN VARCHAR2
  ) RETURN VARCHAR2 DETERMINISTIC;

  -- Strip forbidden XML 1.0 control characters, escape XML entities, and
  -- truncate without ever splitting multi-byte UTF-8 sequences or entities.
  FUNCTION truncate_utf8_xml_safe(
    p_input     IN VARCHAR2,
    p_max_chars IN PLS_INTEGER DEFAULT 140,
    p_max_bytes IN PLS_INTEGER DEFAULT 140
  ) RETURN VARCHAR2 DETERMINISTIC;
END pkg_utf8_xml_guard;
/

CREATE OR REPLACE PACKAGE BODY pkg_utf8_xml_guard AS

  FUNCTION is_illegal_xml_control(p_char IN VARCHAR2) RETURN BOOLEAN IS
    v_code PLS_INTEGER;
  BEGIN
    IF p_char IS NULL THEN
      RETURN FALSE;
    END IF;
    v_code := ASCII(p_char);
    -- In AL32UTF8, ASCII C0 controls map to 0..31 and DEL to 127;
    -- multi-byte UTF-8 characters return values > 127 and are preserved.
    IF (v_code BETWEEN 0 AND 8)
       OR v_code IN (11, 12)
       OR (v_code BETWEEN 14 AND 31)
       OR v_code = 127 THEN
      RETURN TRUE;
    END IF;
    RETURN FALSE;
  END is_illegal_xml_control;

  FUNCTION escape_xml_char(
    p_char IN VARCHAR2
  ) RETURN VARCHAR2 DETERMINISTIC IS
  BEGIN
    IF p_char IS NULL THEN
      RETURN NULL;
    END IF;

    CASE p_char
      WHEN '&'  THEN RETURN '&amp;';
      WHEN '<'  THEN RETURN '&lt;';
      WHEN '>'  THEN RETURN '&gt;';
      WHEN '"'  THEN RETURN '&quot;';
      WHEN '''' THEN RETURN '&apos;';
      ELSE           RETURN p_char;
    END CASE;
  END escape_xml_char;

  FUNCTION truncate_utf8_xml_safe(
    p_input     IN VARCHAR2,
    p_max_chars IN PLS_INTEGER DEFAULT 140,
    p_max_bytes IN PLS_INTEGER DEFAULT 140
  ) RETURN VARCHAR2 DETERMINISTIC IS
    v_total_chars PLS_INTEGER;
    v_ch          VARCHAR2(16 CHAR);
    v_escaped     VARCHAR2(32 CHAR);
    v_esc_chars   PLS_INTEGER;
    v_esc_bytes   PLS_INTEGER;
    v_cur_chars   PLS_INTEGER := 0;
    v_cur_bytes   PLS_INTEGER := 0;
    v_result      VARCHAR2(32767) := '';
  BEGIN
    IF p_max_chars IS NULL OR p_max_chars <= 0 THEN
      RAISE_APPLICATION_ERROR(-20001, 'p_max_chars must be a positive integer');
    END IF;

    IF p_max_bytes IS NULL OR p_max_bytes <= 0 THEN
      RAISE_APPLICATION_ERROR(-20002, 'p_max_bytes must be a positive integer');
    END IF;

    IF p_input IS NULL THEN
      RETURN NULL;
    END IF;

    v_total_chars := LENGTH(p_input);

    -- Character-oriented SUBSTR() in AL32UTF8 extracts complete characters,
    -- guaranteeing multi-byte UTF-8 sequences are never split.
    FOR i IN 1 .. v_total_chars LOOP
      v_ch := SUBSTR(p_input, i, 1);

      IF is_illegal_xml_control(v_ch) THEN
        CONTINUE;
      END IF;

      v_escaped   := escape_xml_char(v_ch);
      v_esc_chars := LENGTH(v_escaped);
      v_esc_bytes := LENGTHB(v_escaped);

      -- Stop BEFORE appending if either char or UTF-8 byte budget would overflow.
      EXIT WHEN (v_cur_chars + v_esc_chars > p_max_chars)
             OR (v_cur_bytes + v_esc_bytes > p_max_bytes);

      v_result    := v_result || v_escaped;
      v_cur_chars := v_cur_chars + v_esc_chars;
      v_cur_bytes := v_cur_bytes + v_esc_bytes;
    END LOOP;

    RETURN v_result;
  END truncate_utf8_xml_safe;

END pkg_utf8_xml_guard;
/

-- Standalone deterministic convenience function for direct SQL projection usage.
CREATE OR REPLACE FUNCTION truncate_utf8_xml_safe(
  p_input     IN VARCHAR2,
  p_max_chars IN PLS_INTEGER DEFAULT 140,
  p_max_bytes IN PLS_INTEGER DEFAULT 140
) RETURN VARCHAR2 DETERMINISTIC AS
BEGIN
  RETURN pkg_utf8_xml_guard.truncate_utf8_xml_safe(
    p_input     => p_input,
    p_max_chars => p_max_chars,
    p_max_bytes => p_max_bytes
  );
END truncate_utf8_xml_safe;
/

--------------------------------------------------------------------------------
-- Self-Verification Anonymous PL/SQL Test Suite (Oracle 19c / AL32UTF8)
-- Run in SQL*Plus / SQLcl / SQL Developer with SERVEROUTPUT ON.
--------------------------------------------------------------------------------
SET SERVEROUTPUT ON SIZE UNLIMITED

DECLARE
  v_out VARCHAR2(4000);

  PROCEDURE assert_invariants(
    p_label     IN VARCHAR2,
    p_actual    IN VARCHAR2,
    p_max_chars IN PLS_INTEGER DEFAULT 140,
    p_max_bytes IN PLS_INTEGER DEFAULT 140
  ) IS
    v_len_c PLS_INTEGER := NVL(LENGTH(p_actual), 0);
    v_len_b PLS_INTEGER := NVL(LENGTHB(p_actual), 0);
    v_pos   PLS_INTEGER := 1;
    v_idx   PLS_INTEGER;
    v_tail  VARCHAR2(16);
  BEGIN
    IF v_len_c > p_max_chars THEN
      RAISE_APPLICATION_ERROR(-20101, p_label || ': LENGTH() exceeded ' || v_len_c);
    END IF;

    IF v_len_b > p_max_bytes THEN
      RAISE_APPLICATION_ERROR(-20102, p_label || ': LENGTHB() exceeded ' || v_len_b);
    END IF;

    IF p_actual IS NOT NULL THEN
      IF REGEXP_LIKE(p_actual, '[<>"'']') THEN
        RAISE_APPLICATION_ERROR(-20103, p_label || ': unescaped XML delimiter detected');
      END IF;

      LOOP
        v_idx := INSTR(p_actual, '&', v_pos);
        EXIT WHEN v_idx = 0;
        v_tail := SUBSTR(p_actual, v_idx, 6);
        IF NOT REGEXP_LIKE(v_tail, '^&(amp|lt|gt|quot|apos);') THEN
          RAISE_APPLICATION_ERROR(-20104, p_label || ': malformed or split XML entity at ' || v_idx);
        END IF;
        v_pos := v_idx + 1;
      END LOOP;
    END IF;

    DBMS_OUTPUT.PUT_LINE(
      'PASS [' || p_label || '] chars=' || v_len_c || ' bytes=' || v_len_b
    );
  END assert_invariants;

BEGIN
  -- Test 1: Pure Polish 2-byte UTF-8 diacritics (80 chars = 160 UTF-8 bytes -> max 70 chars / 140 bytes)
  v_out := truncate_utf8_xml_safe(RPAD('ąćęłńóśźżĄ', 80, 'ąćęłńóśźżĄ'), 140, 140);
  assert_invariants('polish_diacritics_140b', v_out);
  IF LENGTH(v_out) <> 70 OR LENGTHB(v_out) <> 140 THEN
    RAISE_APPLICATION_ERROR(-20110, 'Expected exact 70 chars / 140 bytes for 2-byte Polish chars');
  END IF;

  -- Test 2: Boundary at 139 bytes + 2-byte Polish character ('ź') -> must stop at 139 bytes
  v_out := truncate_utf8_xml_safe(RPAD('A', 139, 'A') || 'ź', 140, 140);
  assert_invariants('boundary_139b_plus_2b_char', v_out);
  IF LENGTHB(v_out) <> 139 THEN
    RAISE_APPLICATION_ERROR(-20111, 'Expected 139 bytes when 2-byte char does not fit');
  END IF;

  -- Test 3: Boundary at 136 bytes + '&' ('&amp;' = 5 bytes) -> must stop at 136 bytes (no '&am')
  v_out := truncate_utf8_xml_safe(RPAD('B', 136, 'B') || '&<>"''', 140, 140);
  assert_invariants('boundary_136b_plus_entity', v_out);
  IF LENGTHB(v_out) <> 136 THEN
    RAISE_APPLICATION_ERROR(-20112, 'Expected 136 bytes when &amp; does not fit');
  END IF;

  -- Test 4: Boundary at 135 bytes + '&' ('&amp;' = 5 bytes) -> fits cleanly at 140 bytes
  v_out := truncate_utf8_xml_safe(RPAD('C', 135, 'C') || '&extra', 140, 140);
  assert_invariants('boundary_135b_plus_entity_exact', v_out);
  IF LENGTHB(v_out) <> 140 OR SUBSTR(v_out, -5) <> '&amp;' THEN
    RAISE_APPLICATION_ERROR(-20113, 'Expected exact 140 bytes ending with &amp;');
  END IF;

  -- Test 5: Synthetic Acme Corp ISO 20022 Max140Text remittance payload (Polish + XML entities + EUR)
  v_out := truncate_utf8_xml_safe(
    'Acme Corp Sp. z o.o. — CNT-2026-001 & załącznik <PILNE> "zażółć gęślą jaźń" ąćęłńóśźżĄĆĘŁŃÓŚŹŻ: rozliczenie usług doradczych Q2/2026 €15000',
    140,
    140
  );
  assert_invariants('acme_iso20022_remittance', v_out);

  -- Test 6: NULL handling and C0 control-char stripping
  v_out := truncate_utf8_xml_safe(NULL, 140, 140);
  IF v_out IS NOT NULL THEN
    RAISE_APPLICATION_ERROR(-20114, 'Expected NULL input to return NULL');
  END IF;
  DBMS_OUTPUT.PUT_LINE('PASS [null_input_passthrough]');

  v_out := truncate_utf8_xml_safe('Acme' || CHR(0) || CHR(7) || '&' || 'Corp', 140, 140);
  assert_invariants('control_char_strip', v_out);
  IF v_out <> 'Acme&amp;Corp' THEN
    RAISE_APPLICATION_ERROR(-20115, 'Expected control chars stripped and & escaped');
  END IF;

  DBMS_OUTPUT.PUT_LINE('ALL ORACLE UTF-8 XML GUARD TESTS PASSED');
END;
/
