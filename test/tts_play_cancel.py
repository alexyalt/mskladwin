# -*- coding: utf-8 -*-
"""Проверка прерывания воспроизведения в tts_worker.play_samples (без torch и звука).

Запуск: python test/tts_play_cancel.py  (вызывается из test/tts-play-cancel.test.js)
"""

import os
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "src", "tts"))

import tts_worker  # noqa: E402


class FakeSD:
    """Имитирует sounddevice: звук «играет», пока не придёт stop() или тест не отпустит `finish`."""

    def __init__(self, finished=False):
        self.played = 0
        self.stopped = 0
        self._done = threading.Event()
        if finished:
            self._done.set()

    def play(self, samples, rate):
        self.played += 1

    def wait(self):
        self._done.wait(5)

    def stop(self):
        self.stopped += 1
        self._done.set()


def test_cancel_during_playback_stops_sound():
    sd = FakeSD()
    flag = {"cancel": False}
    threading.Timer(0.1, lambda: flag.__setitem__("cancel", True)).start()
    started = time.monotonic()
    result = tts_worker.play_samples(sd, [0.0], 48000, lambda: flag["cancel"])
    elapsed = time.monotonic() - started
    assert result is False
    assert sd.stopped == 1
    assert elapsed < 1.0, f"обрыв должен быть почти мгновенным, а не {elapsed:.2f}s"


def test_cancel_before_play_does_not_play():
    sd = FakeSD()
    assert tts_worker.play_samples(sd, [0.0], 48000, lambda: True) is False
    assert sd.played == 0


def test_finished_playback_returns_true():
    sd = FakeSD(finished=True)
    assert tts_worker.play_samples(sd, [0.0], 48000, lambda: False) is True
    assert sd.stopped == 0


def test_no_cancel_callback_waits_normally():
    sd = FakeSD(finished=True)
    assert tts_worker.play_samples(sd, [0.0], 48000, None) is True
    assert sd.played == 1


if __name__ == "__main__":
    for name, fn in list(globals().items()):
        if name.startswith("test_") and callable(fn):
            fn()
            print("ok", name)
