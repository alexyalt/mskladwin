# -*- coding: utf-8 -*-
"""
Текстовая часть голосового воркера: разбор строки протокола и превращение
цифр в русские слова. Здесь нет ни torch, ни sounddevice — только чистые
функции, поэтому модуль можно проверять тестами без модели и без звука.

Протокол (одна строка stdin = одна фраза):

    n:10                    числа словами («десять»)
    g:6408                  код по группам («шестьдесят четыре ноль восемь»)
    d:БП-00001235           по одной цифре, дефис — словом
    r:БРАВО                 как есть, без преобразований
    10 БУХ 8                без префикса — режим n (совместимость)

Скорость речи задаётся на сегмент: `g@1.2:6408` — тот же режим, но в 1.2 раза
быстрее. Без пометки — 1.0. Диапазон ограничен 0.5…2.0, некорректное значение
игнорируется.

Голос тоже задаётся на сегмент: `g@1.2~aidar:6408` — фраза этим сегментом читается
голосом aidar, остальные — голосом воркера (`--speaker`). Так первая фраза может
звучать мужским голосом, а продолжение — женским. Без пометки — голос воркера.

Части фразы разделяются «|» и произносятся подряд, одной репликой:

    g:6408|n:10|r:БРАВО     → «шестьдесят четыре ноль восемь, десять, БРАВО»

Разделение на группы (согласовано с заказчиком): режим слева по две цифры;
если в конце осталась одна цифра — она приклеивается к предыдущей группе
и та становится трёхзначной. Группа, начинающаяся с нуля, читается по цифрам,
иначе — числом.

Ведущие нули кода не режутся на пары, а проговариваются числом нулей — иначе
`00011` звучало бы как «ноль ноль ноль один один» вместо «три нуля одиннадцать»:

    00011     → «три нуля одиннадцать»
    00422     → 00 422    → «два нуля четыреста двадцать два»
    006408    → 00 64 08  → «два нуля шестьдесят четыре ноль восемь»
    006522    → 00 65 22  → «два нуля шестьдесят пять двадцать два»
    6408      → 64 08     → «шестьдесят четыре ноль восемь»
    00236     → 00 236    → «два нуля двести тридцать шесть»
    01222     → 0 1222    → «ноль двенадцать двадцать два»
    00001235  → 00 00 12 35
    12345     → 12 345
"""

import re
import sys

try:  # num2words ставится вместе с Silero TTS; без него работаем по цифрам
    from num2words import num2words
except Exception:  # noqa: BLE001
    num2words = None

MODES = ("n", "d", "g", "r")
DEFAULT_MODE = "n"
GROUP_SIZE = 2

DIGIT_WORDS = (
    "ноль",
    "один",
    "два",
    "три",
    "четыре",
    "пять",
    "шесть",
    "семь",
    "восемь",
    "девять",
)

NUMBER_RE = re.compile(r"\d+(?:[.,]\d+)?")
# Префикс сегмента: режим, необязательные скорость (`@1.2`) и голос (`~aidar`).
MODE_RE = re.compile(r"^([ndgr])(?:@(\d{1,3}(?:[.,]\d+)?))?(?:~([A-Za-z0-9_-]{1,24}))?:(.*)$", re.S)
RATE_MIN = 0.5
RATE_MAX = 2.0
NON_DIGIT_RE = re.compile(r"[^0-9]")
SEGMENT_SEPARATOR = "|"


def digits_only(text):
    """Оставляет только десятичные цифры: «БП-0000 1235» → «00001235»."""
    return NON_DIGIT_RE.sub("", str(text if text is not None else ""))


def _words(number):
    """Русское числительное. Без num2words — по цифрам, чтобы не падать."""
    if num2words is None:
        return " ".join(DIGIT_WORDS[int(ch)] for ch in str(int(number)))
    try:
        return num2words(int(number), lang="ru")
    except Exception:  # noqa: BLE001
        return str(int(number))


def group_code(text, size=GROUP_SIZE):
    """«6408» → ['64', '08']. Хвост из одной цифры уходит в предыдущую группу."""
    digits = digits_only(text)
    groups = []
    index = 0
    while index < len(digits):
        left = len(digits) - index
        if left <= size:
            take = left
        elif left == size + 1:
            # одна цифра осталась бы висеть — забираем её в текущую группу
            take = left
        else:
            take = size
        groups.append(digits[index:index + take])
        index += take
    return groups


def read_group(group):
    """Группа → слова. С ведущим нулём читаем по цифрам: «08» → «ноль восемь»."""
    digits = digits_only(group)
    if not digits:
        return ""
    if digits[0] == "0":
        return " ".join(DIGIT_WORDS[int(ch)] for ch in digits)
    return _words(digits)


def split_leading_zeros(digits):
    """«00011» → ('000', '11'): ведущие нули отдельно, значимая часть отдельно."""
    index = 0
    while index < len(digits) and digits[index] == "0":
        index += 1
    return digits[:index], digits[index:]


def zero_words(count):
    """Сколько нулей подряд: 1 → «ноль», 3 → «три нуля», 5 → «пять нулей»."""
    if count <= 0:
        return ""
    if count == 1:
        return "ноль"
    tail = "нуля" if count % 10 in (2, 3, 4) and count % 100 not in (12, 13, 14) else "нулей"
    return f"{_words(count)} {tail}"


def read_code(text, size=GROUP_SIZE):
    """Код: ведущие нули — числом, остальное — по группам.

    «00011» → «три нуля одиннадцать», «006408» → «два нуля шестьдесят четыре ноль восемь».
    """
    digits = digits_only(text)
    if not digits:
        return ""
    zeros, rest = split_leading_zeros(digits)
    parts = []
    if zeros:
        parts.append(zero_words(len(zeros)))
    if rest:
        parts.extend(read_group(group) for group in group_code(rest, size))
    return " ".join(part for part in parts if part).strip()


def read_digits(text):
    """По одной цифре; дефис проговариваем, остальное (буквы, пробелы) опускаем."""
    words = []
    for char in str(text if text is not None else ""):
        if char.isdigit():
            words.append(DIGIT_WORDS[int(char)])
        elif char == "-":
            words.append("дефис")
    return " ".join(words)


def number_to_words_ru(text):
    """Заменяет числа в тексте на русские слова; на нечислах не падает."""

    def replace_match(match):
        raw = match.group().replace(",", ".")
        try:
            if "." in raw:
                whole, fraction = raw.split(".", 1)
                return f"{_words(whole)} целых {_words(fraction)}"
            return _words(raw)
        except Exception:  # noqa: BLE001
            return match.group()

    return NUMBER_RE.sub(replace_match, text)


def render(mode, text):
    """Готовый к синтезу текст для одного сегмента."""
    mode = mode if mode in MODES else DEFAULT_MODE
    raw = str(text if text is not None else "").strip()
    if mode == "r":
        return raw
    if mode == "g":
        return read_code(raw) or raw
    if mode == "d":
        return read_digits(raw) or raw
    return number_to_words_ru(raw)


def parse_rate(value):
    """«1.2» → 1.2; мусор → None; диапазон ограничен 0.5…2.0."""
    try:
        rate = float(str(value).replace(",", "."))
    except (TypeError, ValueError):
        return None
    if rate != rate:  # NaN
        return None
    return max(RATE_MIN, min(RATE_MAX, rate))


def parse_line(line):
    """Строка протокола → [(mode, text, rate, speaker), ...]. Пустые части пропускаются."""
    segments = []
    for chunk in str(line if line is not None else "").split(SEGMENT_SEPARATOR):
        chunk = chunk.strip()
        if not chunk:
            continue
        match = MODE_RE.match(chunk)
        if match:
            body = match.group(4).strip()
            if body:
                segments.append((match.group(1), body, parse_rate(match.group(2)), match.group(3) or None))
        else:
            segments.append((DEFAULT_MODE, chunk, None, None))
    return segments


# --------------------------------------------------------------- самопроверка

def self_check_groups():
    """Проверка одного разбиения — не требует num2words."""
    cases = {
        "6408": ["64", "08"],
        "00236": ["00", "236"],
        "01222": ["01", "222"],
        "00001235": ["00", "00", "12", "35"],
        "12345": ["12", "345"],
        "5": ["5"],
        "12": ["12"],
        "": [],
        "БП-0000 1235": ["00", "00", "12", "35"],
        "000": ["000"],
    }
    failed = 0
    for code, expected in cases.items():
        actual = group_code(code)
        status = "ok" if actual == expected else "ПРОВАЛ"
        if actual != expected:
            failed += 1
        print(f"{status}\t{code or '(пусто)'}\t{' '.join(actual)}")
    return 1 if failed else 0


def self_check_render():
    """Проверка чтения группами — нужен num2words."""
    if num2words is None:
        print("SKIP num2words не установлен")
        return 0
    cases = {
        "6408": "шестьдесят четыре ноль восемь",
        "00236": "два нуля двести тридцать шесть",
        "01222": "ноль двенадцать двадцать два",
        "08": "ноль восемь",
        "00": "два нуля",
        "000": "три нуля",
        "236": "двести тридцать шесть",
        # жалоба заказчика: «00011» звучало как «ноль ноль ноль один один»
        "00011": "три нуля одиннадцать",
        "00422": "два нуля четыреста двадцать два",
        "006408": "два нуля шестьдесят четыре ноль восемь",
        "006522": "два нуля шестьдесят пять двадцать два",
    }
    failed = 0
    for code, expected in cases.items():
        actual = read_code(code)
        if actual != expected:
            failed += 1
            print(f"ПРОВАЛ\t{code}\t{actual} (ожидалось: {expected})")
        else:
            print(f"ok\t{code}\t{actual}")
    return 1 if failed else 0


def self_check_protocol():
    """Проверка разбора строки протокола: режим, скорость, текст."""
    cases = {
        "g:6408": [("g", "6408", None, None)],
        "g@1.2:6408": [("g", "6408", 1.2, None)],
        "g@0,9:6408|n:10": [("g", "6408", 0.9, None), ("n", "10", None, None)],
        "r@3:БРАВО": [("r", "БРАВО", 2.0, None)],
        # Голос на сегмент: «10» мужским, «БРАВО» — голосом воркера.
        "n~aidar:10|n:БРАВО": [("n", "10", None, "aidar"), ("n", "БРАВО", None, None)],
        "g@1.1~baya:6408": [("g", "6408", 1.1, "baya")],
        "10": [("n", "10", None, None)],
        "": [],
    }
    failed = 0
    for line, expected in cases.items():
        actual = parse_line(line)
        if actual != expected:
            failed += 1
            print(f"ПРОВАЛ\t{line}\t{actual} (ожидалось: {expected})")
        else:
            print(f"ok\t{line}\t{actual}")
    return 1 if failed else 0


if __name__ == "__main__":
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:  # noqa: BLE001
            pass
    if "--check-groups" in sys.argv[1:]:
        sys.exit(self_check_groups())
    if "--check-protocol" in sys.argv[1:]:
        sys.exit(self_check_protocol())
    if "--check" in sys.argv[1:]:
        sys.exit(self_check_groups() or self_check_render() or self_check_protocol())
    for raw in sys.stdin:
        for mode, text, rate, speaker in parse_line(raw):
            suffix = f" @{rate}" if rate is not None else ""
            if speaker:
                suffix += f" ~{speaker}"
            print(f"{mode}{suffix}\t{render(mode, text)}")
