# -*- coding: utf-8 -*-
"""
Голосовой воркер Msklad Scanner.

Запускается приложением один раз при первой подсказке и живёт в фоне до выхода:
загрузка модели Silero занимает несколько секунд, поэтому перезапуск на каждую
фразу недопустим. Протокол — построчный: одна строка в stdin = одна реплика.
Разбор строки и превращение цифр в слова живут в `tts_text.py` (чистые функции,
проверяются без модели).

Новое сканирование обрывает текущую фразу: строки читает главный поток, звук
играет отдельный поток-проигрыватель, поэтому `sd.stop()` срабатывает сразу,
не дожидаясь конца синтеза. Устаревшие строки, накопившиеся за время
воспроизведения, отбрасываются — озвучивается только самая свежая.

Кроме `sd.stop()` у каждой реплики есть номер (`serial`): фраза состоит из нескольких
сегментов и предложений, и перед каждым следующим воркер сверяет номер. Как только
пришёл новый код, номер меняется — остаток старой реплики (в том числе длинное
название товара) уже не доигрывается.

Голос можно задать на сегмент строки протокола (`g@1.2~aidar:6408`), поэтому первая
фраза может звучать мужским голосом, а продолжение — женским. Общий голос воркера
задаётся `--speaker`.

Сам синтез — это torch и sounddevice, которые лежат рядом с EXE (в папке
`sileroTTS`), а не внутри него: скрипт только пользуется ими.

Ручная проверка из консоли:

    python tts_worker.py --model ..\\sileroTTS\\model\\v5_ru.pt
    > g:6408|n:10|r:БРАВО
    > g@1.2:6408|n:10|r:БРАВО
    > run

Пустая строка — не выход (в отличие от примера-скрипта), а пустой stdin (EOF) —
выход.
"""

import argparse
import os
import queue
import re
import sys
import threading

import tts_text

# --- консоль Windows по умолчанию не в UTF-8: без этого кириллица падает при печати
for stream in (sys.stdin, sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:  # noqa: BLE001
        pass

DEFAULT_SPEAKER = "baya"
SAMPLE_RATE = 48000
# Сколько ждать проигрыватель, прежде чем проверить, не пора ли выходить.
PLAYER_TICK = 0.2
# Опрос отмены во время проигрывания: новая реплика (`__stop__`/новый код) должна оборвать звук
# сразу, а не после окончания фразы. Шаг короткий, чтобы обрыв был почти мгновенным.
PLAY_POLL = 0.05


def play_samples(sd, samples, sample_rate, cancelled=None):
    """Проигрывает массив и ждёт конца; прерывает на ходу, как только `cancelled()` вернул True.

    Раньше `sd.play()` шёл после последней проверки отмены: `sd.stop()` из другого потока,
    пришедший в это окно, ничего не останавливал, и фраза доигрывала до конца. Теперь отмена
    проверяется и после старта воспроизведения, поэтому `sd.stop()` всегда снимает звук.
    Возвращает False, если воспроизведение было прервано.
    """
    if cancelled and cancelled():
        return False
    sd.play(samples, sample_rate)
    if cancelled is None:
        sd.wait()
        return True
    finished = threading.Event()

    def waiter():
        try:
            sd.wait()
        finally:
            finished.set()

    threading.Thread(target=waiter, daemon=True).start()
    while not finished.wait(PLAY_POLL):
        if cancelled():
            try:
                sd.stop()  # sd.wait() в потоке-ожидателе вернётся сразу
            except Exception:  # noqa: BLE001 — звук уже мог закончиться
                pass
            return False
    return True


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

    def split_into_sentences(text):
        parts = re.split(r"(?<=[.!?])\s+|\n+", text)
        return [part.strip() for part in parts if part.strip()]

    def apply_rate(samples, rate):
        """Скорость речи: линейная передискретизация. 1.2 — быстрее, 0.8 — медленнее.

        Silero не умеет менять темп напрямую, поэтому меняем длину сигнала: тон
        сдвигается вместе с темпом, но для подсказок из двух-трёх слов это
        незаметно, а главное — скорость считается на месте и не требует
        перезапуска модели.
        """
        if not rate or abs(rate - 1.0) < 0.01 or samples.size < 2:
            return samples
        new_length = max(1, int(round(samples.size / rate)))
        positions = np.linspace(0.0, samples.size - 1, new_length)
        return np.interp(positions, np.arange(samples.size), samples).astype(np.float32)

    def speak_text(text, rate=None, speaker=None, cancelled=None):
        """Синтез → скорость → воспроизведение. False, если реплику отменили по ходу."""
        if not text.strip():
            return True
        if cancelled and cancelled():
            return False
        audio = model.apply_tts(text=text, speaker=speaker or args.speaker, sample_rate=SAMPLE_RATE)
        # Синтез небыстрый: пока он шёл, мог прийти новый код — тогда играть уже нечего.
        if cancelled and cancelled():
            return False
        samples = apply_rate(audio.numpy().astype(np.float32), rate)
        if args.volume and args.volume != 1.0:
            samples = np.clip(samples * args.volume, -1.0, 1.0)
        # Синтез и передискретизация небыстрые: новый код мог прийти уже после `sd.stop()`,
        # и тогда эта проверка — последняя возможность не начинать устаревшую фразу.
        if cancelled and cancelled():
            return False
        return play_samples(sd, samples, SAMPLE_RATE, cancelled)

    def speak_line(line, cancelled=None):
        """Одна строка протокола: сегменты через «|» произносятся подряд.

        `cancelled` спрашивается перед каждым предложением, поэтому новая реплика
        обрывает старую на середине, а не после последнего слова.
        """
        for mode, text, rate, speaker in tts_text.parse_line(line):
            prepared = tts_text.render(mode, text)
            if not prepared.strip():
                continue
            label = f"{prepared} @{rate}" if rate else prepared
            print(f"{label} ~{speaker}" if speaker else label, flush=True)
            for sentence in split_into_sentences(prepared):
                if cancelled and cancelled():
                    return
                try:
                    if not speak_text(sentence, rate, speaker, cancelled):
                        return
                except Exception as error:  # noqa: BLE001 — одна фраза не должна ронять воркер
                    print(f"ошибка воспроизведения: {error}", file=sys.stderr, flush=True)

    if args.once:
        speak_line(args.once)
        return 0

    # Проигрыватель: держит только самую свежую реплику, новую строку получает
    # через `latest`, а прерывание — через `sd.stop()` из главного потока.
    latest = {"line": None, "serial": 0}
    latest_lock = threading.Lock()
    wake = threading.Event()
    stopping = threading.Event()
    # Номер реплики: пока он не менялся, фразу доигрываем; пришёл новый код — номер вырос,
    # и speak_line выходит на ближайшей проверке.
    serial = {"value": 0}

    def bump_serial():
        with latest_lock:
            serial["value"] += 1
            return serial["value"]

    def take_latest():
        """Самая свежая строка вместе с её номером (или (None, 0))."""
        with latest_lock:
            line = latest["line"]
            value = latest["serial"]
            latest["line"] = None
            return line, value

    def player():
        while not stopping.is_set():
            wake.wait(PLAYER_TICK)
            wake.clear()
            line, value = take_latest()
            if line is None or stopping.is_set():
                continue
            speak_line(line, lambda stale=value: stale != serial["value"])

    def interrupt():
        """Обрывает текущую фразу; если ничего не играет — безвредно."""
        try:
            sd.stop()
        except Exception:  # noqa: BLE001
            pass

    player_thread = threading.Thread(target=player, daemon=True)
    player_thread.start()

    lines = queue.Queue()

    def reader():
        for raw in sys.stdin:
            lines.put(raw)
        lines.put(None)

    threading.Thread(target=reader, daemon=True).start()

    try:
        while True:
            line = lines.get()
            if line is None:
                break
            # Пока играла фраза, в очереди могли накопиться строки — берём последнюю.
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
            lowered = text.lower()
            if lowered == "quit":
                break
            if lowered == "__warmup__":
                # прогрев: модель уже загружена, синтезируем тихо, чтобы первая
                # подсказка была быстрой
                try:
                    model.apply_tts(text="готово", speaker=args.speaker, sample_rate=SAMPLE_RATE)
                    print("прогрев завершён", flush=True)
                except Exception as error:  # noqa: BLE001
                    print(f"прогрев: {error}", file=sys.stderr, flush=True)
                continue
            if lowered == "__stop__":
                # Явная отмена: новый код отсканирован, но говорить по нему нечего
                # (товар не найден, озвучка выключена). Обрываем старую реплику сразу.
                bump_serial()
                interrupt()
                continue
            if lowered == "run":
                for demo in (
                    "Программа запущена.",
                    "Найдено 15 файлов.",
                    "g:6408|n:10|r:БРАВО",
                ):
                    speak_line(demo)
                continue
            # Новая реплика: сначала новый номер (старая фраза увидит его на проверке),
            # потом обрыв звука и подмена ожидающей строки.
            value = bump_serial()
            interrupt()
            with latest_lock:
                latest["line"] = text
                latest["serial"] = value
            wake.set()
    finally:
        stopping.set()
        wake.set()
        interrupt()
        player_thread.join(timeout=5)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except KeyboardInterrupt:
        sys.exit(0)
