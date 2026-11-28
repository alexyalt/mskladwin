# -*- coding: utf-8 -*-
"""
Голосовой воркер Msklad Scanner.

Запускается приложением один раз при первой подсказке и живёт в фоне до выхода:
загрузка модели Silero занимает несколько секунд, поэтому перезапуск на каждую
фразу недопустим. Протокол — построчный: одна строка текста в stdin = одна
подсказка, числа переводятся в слова (`10 БУХ 8` → «десять БУХ восемь»).

Сам синтез — это torch и sounddevice, которые лежат рядом с EXE (в папке
`sileroTTS`), а не внутри него: скрипт только пользуется ими.

Ручная проверка из консоли:

    python tts_worker.py --model ..\\sileroTTS\\model\\v5_ru.pt
    > 10 БУХ 8
    > run

Пустая строка — не выход (в отличие от примера-скрипта), а пустой stdin (EOF) —
выход.
"""

import argparse
import os
import re
import sys

# --- консоль Windows по умолчанию не в UTF-8: без этого кириллица падает при печати
for stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

DEFAULT_SPEAKER = "baya"
SAMPLE_RATE = 48000


def parse_args(argv):
    parser = argparse.ArgumentParser(description="Silero TTS worker for Msklad Scanner")
    parser.add_argument("--model", required=True, help="путь к файлу модели, например v5_ru.pt")
    parser.add_argument("--speaker", default=DEFAULT_SPEAKER, help="голос: baya, aidar, kseniya, xenia, eugene")
    parser.add_argument("--threads", type=int, default=4, help="потоки torch")
    parser.add_argument("--once", default="", help="озвучить одну фразу и выйти")
    parser.add_argument("--volume", type=float, default=1.0, help="множитель громкости")
    return parser.parse_args(argv)


def main(argv):
    args = parse_args(argv)

    if not os.path.isfile(args.model):
        print(f"модель не найдена: {args.model}", file=sys.stderr, flush=True)
        return 2

    import warnings

    import numpy as np
    import sounddevice as sd
    import torch
    from num2words import num2words

    warnings.filterwarnings("ignore", category=UserWarning)

    torch.set_num_threads(max(1, args.threads))
    device = torch.device("cpu")
    try:
        model = torch.package.PackageImporter(args.model).load_pickle("tts_models", "model")
    except Exception as error:  # noqa: BLE001 — причину надо показать в лог приложения
        print(f"не удалось загрузить модель: {error}", file=sys.stderr, flush=True)
        return 3
    model.to(device)
    print("озвучка готова", flush=True)

    number_re = re.compile(r"\d+(?:[.,]\d+)?")

    def number_to_words_ru(text):
        """Заменяет числа в тексте на русские слова; на нечислах не падает."""

        def replace_match(match):
            raw = match.group().replace(",", ".")
            try:
                if "." in raw:
                    whole, fraction = raw.split(".", 1)
                    return (
                        num2words(int(whole), lang="ru")
                        + " целых "
                        + num2words(int(fraction), lang="ru")
                    )
                return num2words(int(raw), lang="ru")
            except Exception:
                return match.group()

        return number_re.sub(replace_match, text)

    def split_into_sentences(text):
        parts = re.split(r"(?<=[.!?])\s+|\n+", text)
        return [part.strip() for part in parts if part.strip()]

    def speak_text(text):
        if not text.strip():
            return
        audio = model.apply_tts(text=text, speaker=args.speaker, sample_rate=SAMPLE_RATE)
        samples = audio.numpy().astype(np.float32)
        if args.volume and args.volume != 1.0:
            samples = np.clip(samples * args.volume, -1.0, 1.0)
        sd.play(samples, SAMPLE_RATE)
        sd.wait()

    def speak(text):
        prepared = number_to_words_ru(text)
        print(prepared, flush=True)
        for sentence in split_into_sentences(prepared):
            try:
                speak_text(sentence)
            except Exception as error:  # noqa: BLE001 — одна фраза не должна ронять воркер
                print(f"ошибка воспроизведения: {error}", file=sys.stderr, flush=True)

    if args.once:
        speak(args.once)
        return 0

    # stdin читается отдельным потоком: пока звучит фраза, новые строки копятся в очереди,
    # а озвучивается только самая свежая — при быстром сканировании подсказка не отстаёт.
    import queue
    import threading

    lines = queue.Queue()

    def reader():
        for raw in sys.stdin:
            lines.put(raw)
        lines.put(None)

    threading.Thread(target=reader, daemon=True).start()

    while True:
        line = lines.get()
        if line is None:
            break
        while True:
            try:
                newer = lines.get_nowait()
            except queue.Empty:
                break
            if newer is None:
                lines.put(None)
                break
            if newer.strip():
                line = newer
        text = line.strip()
        if not text:
            continue
        if text.lower() == "quit":
            break
        if text.lower() == "__warmup__":
            # прогрев: модель уже загружена, синтезируем тихо, чтобы первая подсказка была быстрой
            try:
                model.apply_tts(text="готово", speaker=args.speaker, sample_rate=SAMPLE_RATE)
                print("прогрев завершён", flush=True)
            except Exception as error:  # noqa: BLE001
                print(f"прогрев: {error}", file=sys.stderr, flush=True)
            continue
        if text.lower() == "run":
            for demo in (
                "Программа запущена.",
                "Найдено 15 файлов.",
                "10 БУХ 8",
            ):
                speak(demo)
            continue
        speak(text)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(0)
