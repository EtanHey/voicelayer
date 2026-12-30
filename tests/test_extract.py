import io
import itertools
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from src.cli import extract


class ExtractTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.enterContext(patch.object(extract, "VOICES_DIR", self.root))
        self.enterContext(patch.object(extract, "check_dependencies", return_value=[]))
        self.download = self.enterContext(patch.object(extract, "download_audio"))
        self.enterContext(redirect_stdout(io.StringIO()))

    def run_cli(self, *flags):
        with patch.object(sys, "argv", ["extract", "--source", "fixture", "--name", "tone", *flags]):
            extract.main()

    def test_finished_tones_follow_input_order(self):
        import numpy as np
        import soundfile as sf

        # Identical basenames also occur after vocal separation.
        inputs = [self.root / label / "vocals.wav" for label in ("a", "b")]
        for path, hz in zip(inputs, (440, 880)):
            path.parent.mkdir()
            sf.write(path, 0.4 * np.sin(2 * np.pi * hz * np.arange(7 * 48000) / 48000), 48000)
        self.download.return_value = inputs
        vad = Mock()
        vad.read_audio.return_value = range(7 * 16000)
        self.enterContext(patch.dict(sys.modules, {"silero_vad": vad, "torch": Mock()}))
        self.enterContext(patch.object(extract, "_get_version", return_value="fixture"))
        pieces = [{"start": 0, "end": 3}, {"start": 4, "end": 7}]
        for count in (1, 2):
            with self.subTest(first_input_pieces=count):
                vad.get_speech_timestamps.side_effect = [pieces[:count], pieces[:1]]
                self.run_cli()
                frequencies = []
                for sample in sorted((self.root / "tone" / "samples").glob("*.wav")):
                    data, rate = sf.read(sample)
                    frequencies.append(int(np.abs(np.fft.rfft(data[:rate])).argmax()))
                self.assertEqual(frequencies, [440] * count + [880])

    def test_demucs_and_speaker_flags(self):
        source = self.root / "source.wav"
        vocals = self.root / "vocals.wav"
        self.download.return_value = [source]
        demucs = self.enterContext(patch.object(extract, "run_demucs", return_value=vocals))
        diarize = self.enterContext(patch.object(extract, "run_diarization", return_value={}))
        segment = self.enterContext(patch.object(extract, "segment_with_vad", return_value=[source]))
        self.enterContext(patch.object(extract, "normalize_audio", return_value=True))
        metadata = self.enterContext(patch.object(extract, "create_metadata", return_value={"total_duration_s": 3}))
        self.enterContext(patch.object(extract, "create_profile"))

        for force, skip, single in itertools.product((False, True), repeat=3):
            flags = ["--diarize", "--single-speaker" if single else "--no-single-speaker"]
            if force:
                flags.append("--demucs")
            if skip:
                flags.append("--skip-demucs")
            with self.subTest(flags=flags):
                demucs.reset_mock()
                diarize.reset_mock()
                segment.reset_mock()
                self.run_cli(*flags)
                if force:
                    demucs.assert_called_once_with(source, self.root / "tone" / "demucs_output")
                else:
                    demucs.assert_not_called()
                processed = vocals if force else source
                self.assertEqual(segment.call_args.kwargs["wav_path"], processed)
                if single:
                    diarize.assert_not_called()
                else:
                    diarize.assert_called_once_with(processed)
                self.assertEqual(metadata.call_args.kwargs["pipeline_config"],
                                 {"demucs": force, "diarization": not single})
