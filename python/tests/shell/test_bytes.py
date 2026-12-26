import pytest

from mirage.shell.bytes import (
    byte_char,
    byte_view,
    decode_text,
    encode_text,
    encode_text_chunks,
    from_byte_view,
    is_utf8,
    lossy_text,
    text_view,
    utf8_locale,
)


def test_ascii_bytes_stand_for_themselves():
    assert byte_char(0x41) == "A"
    assert byte_char(0x00) == "\0"
    assert encode_text(byte_char(0x41)) == b"A"


def test_a_byte_above_ascii_round_trips():
    assert encode_text(byte_char(0xFF)) == b"\xff"
    assert encode_text(byte_char(0xC3) + byte_char(0xA9)) == b"\xc3\xa9"


def test_ordinary_text_still_encodes_as_utf8():
    assert encode_text("café\n") == "café\n".encode()


def test_bytes_and_text_mix():
    assert encode_text("a" + byte_char(0xFF) + "b") == b"a\xffb"


def test_three_octal_digits_past_a_byte_keep_the_low_byte():
    # bash writes \400 as 0x00 and \777 as 0xff.
    assert encode_text(byte_char(0o400)) == b"\x00"
    assert encode_text(byte_char(0o777)) == b"\xff"


def test_a_non_bmp_character_is_not_a_byte():
    assert encode_text("\U00010080") == "\U00010080".encode()
    assert (
        encode_text("a\U00010080" + byte_char(0xFF))
        == "a\U00010080".encode() + b"\xff"
    )


def test_decode_text_round_trips_every_byte():
    # A replacing decode reads 0xff as U+FFFD, three bytes wide, so every
    # offset counted back past it ran ahead of GNU's.
    assert decode_text(b"\xffa") == "\udcffa"
    assert decode_text("café abc".encode()) == "café abc"
    raw = b"\xffa\xc3\xa9\xfe"
    assert encode_text(decode_text(raw)) == raw


@pytest.mark.parametrize(
    "raw,expected",
    [
        (b"\xef\xbb\xbfa", "\ufeffa"),
        (b"\xc0\xaf\xc1\xbf", "\udcc0\udcaf\udcc1\udcbf"),
        (b"\xe0\x80\x80\xed\xa0\x80", "\udce0\udc80\udc80\udced\udca0\udc80"),
        (b"\xf0\x80\x80\x80", "\udcf0\udc80\udc80\udc80"),
        (b"\xf4\x90\x80\x80\xf5\xff", "\udcf4\udc90\udc80\udc80\udcf5\udcff"),
        (
            b"\xc2A\xe1\x80B\xf0\x90\x80",
            "\udcc2A\udce1\udc80B\udcf0\udc90\udc80",
        ),
        (
            b"\xef\xbb\xbf\xff\xc2\x80\xe0\xa0\x80\xed\x9f\xbf\xf0\x90\x82\x80\xf4\x8f\xbf\xbf",
            "\ufeff\udcff\u0080\u0800\ud7ff𐂀\U0010ffff",
        ),
    ],
)
def test_decode_utf8_boundaries_without_replacing_bytes(raw, expected):
    assert decode_text(raw) == expected
    assert encode_text(decode_text(raw)) == raw


def test_decode_large_malformed_line():
    expected = ("x" * 8190 + "𐂀\udcffé") * 4
    assert decode_text(encode_text(expected)) == expected


def test_every_byte_round_trips_through_text_and_byte_views():
    raw = bytes(range(256))
    assert from_byte_view(byte_view(raw)) == raw
    assert encode_text(decode_text(raw)) == raw
    assert from_byte_view(byte_view(decode_text(raw))) == raw


def test_literal_text_and_byte_escapes_have_the_same_byte_view():
    for literal in ("é", "€", "😀", "\ufeff", "\U00010080"):
        raw = literal.encode()
        escaped = "".join(byte_char(value) for value in raw)
        assert byte_view(literal) == byte_view(escaped) == byte_view(raw)
        assert text_view(byte_view(escaped)) == literal
        assert from_byte_view(byte_view(literal)[1:]) == raw[1:]


def test_invalid_utf8_is_never_replaced():
    for raw in (
        b"\xc0\xaf",
        b"\xed\xa0\x80",
        b"\xf4\x90\x80\x80",
        b"\xe2\x82",
    ):
        assert encode_text(decode_text(raw)) == raw
        assert encode_text(text_view(byte_view(raw))) == raw


@pytest.mark.parametrize(
    "env,expected",
    [
        (None, False),
        ({}, False),
        ({"LANG": "C.UTF-8"}, True),
        ({"LANG": "C.UTF-8", "LC_ALL": "C"}, False),
        ({"LANG": "C.UTF-8", "LC_ALL": ""}, True),
        ({"LANG": "C", "LC_CTYPE": "en_US.utf8"}, True),
        ({"LC_CTYPE": "C.UTF-8", "LC_ALL": "POSIX"}, False),
        ({"LC_ALL": "de_DE.UTF-8@euro"}, True),
        ({"LC_ALL": "en_US.ISO-8859-1"}, False),
        ({"LC_ALL": "UTF-8"}, False),
    ],
)
def test_utf8_locale_follows_setlocale_precedence(env, expected):
    assert utf8_locale(env) is expected


def test_utf8_locale_answers_unset_only_when_no_locale_is_set():
    assert utf8_locale(None, unset=True) is True
    assert utf8_locale({"LC_ALL": ""}, unset=True) is True
    assert utf8_locale({"LC_ALL": "C"}, unset=True) is False
    assert utf8_locale({"LANG": "POSIX"}, unset=True) is False
    assert utf8_locale({"LANG": "C.UTF-8"}, unset=True) is True


def test_utf8_locale_reads_only_ascii_letters_and_digits_of_the_codeset():
    assert utf8_locale({"LC_ALL": "en_US.utf8"}) is True
    assert utf8_locale({"LC_ALL": "C.UTF\u00e98"}) is True
    assert utf8_locale({"LC_ALL": "C.UTF\u212a8"}) is True


def test_a_utf8_view_is_the_text_itself():
    raw = "规定é".encode() + b"\xff"
    view = byte_view(raw, True)
    assert view == "规定é\udcff"
    assert len(view) == 4
    assert byte_view("规定", True) == "规定"
    assert from_byte_view(view, True) == raw
    assert text_view(view, True) == view
    assert len(byte_view(raw)) == len(raw)


@pytest.mark.asyncio
@pytest.mark.parametrize("offset", [16383, 16384])
async def test_chunked_encoding_preserves_unicode_and_raw_bytes(offset):
    text = "x" * offset + "𐂀\udcffé\ufeff"
    parts = [part async for part in encode_text_chunks(text)]
    assert len(parts) > 1
    assert b"".join(parts) == encode_text(text)
    assert all(len(part) <= 4 * 16384 for part in parts)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "prefix,invalid",
    [
        (16383, "\ud800\udcff" * 20000),
        (16380, "\udcff" * 10 + "\ud800" * 20000),
    ],
)
async def test_chunked_encoding_preserves_full_error_spans(prefix, invalid):
    text = "x" * prefix + invalid + "z"
    with pytest.raises(UnicodeEncodeError) as expected:
        encode_text(text)
    with pytest.raises(UnicodeEncodeError) as actual:
        _ = [part async for part in encode_text_chunks(text)]
    assert actual.value.object is text
    assert actual.value.args == expected.value.args


def test_a_raw_byte_is_not_utf8_and_reads_as_the_replacement_character():
    assert is_utf8("") and is_utf8("caf\u00e9 \u2713")
    assert not is_utf8("n\udcff")
    assert lossy_text("caf\u00e9") == "caf\u00e9"
    assert lossy_text("n\udcff\udcfe") == "n\ufffd\ufffd"
    # The start of a character cut short is one replacement, as Rust has it.
    assert lossy_text("\udce2\udc9c!") == "\ufffd!"
