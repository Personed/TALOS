"""Offline protocol checks. Run with python -m unittest discover -s deploy/media."""

import contextlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from worker import Generator, installed, process


class WorkerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.job = self.root / "12345678-0000-8000-8000-0123456789ab.json"
        self.ask = dict(kind="image", prompt="Test input", aspect="1:1", seconds=0)
        self.job.write_text(json.dumps(self.ask))

    def test_only_installed_models(self):
        self.assertFalse(installed(self.root, "image"))
        image = self.root / "image"
        image.mkdir()
        (image / "model_index.json").write_text('{"_class_name":"StableDiffusionPipeline"}')
        self.assertFalse(installed(self.root, "image"))
        (image / "tokenizer").mkdir()
        for part in ["text_encoder", "unet", "vae"]:
            (image / part).mkdir()
            (image / part / "weights.safetensors").touch()
        self.assertTrue(installed(self.root, "image"))
        self.assertFalse(installed(self.root, "video"))
        generator = Generator(self.root)
        generator.load = Mock()
        for invalid in [dict(aspect="4:3"), dict(seconds=4), dict(prompt=" "), dict(kind="../image")]:
            with self.assertRaises((KeyError, ValueError)):
                generator.generate(**(self.ask | invalid))
        generator.load.assert_not_called()

    def test_process_once(self):
        generator = Mock()
        generator.generate.return_value = b"result"
        process(self.job, generator)
        process(self.job, generator)
        self.assertEqual(self.job.with_suffix(".out").read_bytes(), b"result")
        generator.generate.assert_called_once_with(**self.ask)
        os.utime(self.job, (0, 0))
        process(self.job, generator)
        self.assertFalse(self.job.exists())
        self.assertFalse(self.job.with_suffix(".out").exists())

    def test_failure_is_private(self):
        generator = Mock()
        generator.generate.side_effect = ValueError(self.ask["prompt"])
        with contextlib.redirect_stdout(io.StringIO()) as log:
            process(self.job, generator)
            process(self.job, generator)
        generator.generate.assert_called_once()
        self.assertNotIn(self.ask["prompt"], log.getvalue())
        self.assertEqual(self.job.with_suffix(".error").read_bytes(), b"failed")
        self.assertFalse(self.job.with_suffix(".out").exists())

    def test_unrelated_files_are_ignored(self):
        other = self.job.rename(self.root / "unrelated.json")
        generator = Mock()
        process(other, generator)
        generator.generate.assert_not_called()
