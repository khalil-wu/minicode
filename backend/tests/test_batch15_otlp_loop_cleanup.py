"""Regression tests for OTLP event loop weakref retention and shutdown cleanup."""
from __future__ import annotations

import asyncio
import gc
import warnings
import weakref

from backend.agent import otlp_exporter


def test_register_otlp_event_loop_does_not_pin_closed_loop() -> None:
    loop = asyncio.new_event_loop()
    loop_ref = weakref.ref(loop)
    try:
        otlp_exporter.register_otlp_event_loop(loop)
    finally:
        loop.close()
    del loop
    gc.collect()
    assert loop_ref() is None


def test_otlp_background_loop_shutdown_closes_loop_cleanly() -> None:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always", ResourceWarning)
        bg_loop = otlp_exporter._ensure_otlp_background_loop()
        assert bg_loop is not None
        assert not bg_loop.is_closed()
        otlp_exporter._shutdown_otlp_background_loop()
        assert bg_loop.is_closed()
        del bg_loop
        gc.collect()
    assert not any(issubclass(w.category, ResourceWarning) for w in caught), caught
