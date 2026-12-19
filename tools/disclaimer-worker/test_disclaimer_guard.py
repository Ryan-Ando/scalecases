import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont
import disclaimer_image as image
import disclaimer_video as video


def sample(caption=False, footer=True, offset=0):
    frame = Image.new("RGB", (720, 1280), "black")
    draw = ImageDraw.Draw(frame)
    if caption:
        draw.text((12, 1085 if footer else 1180), "CALL TODAY", font=ImageFont.truetype(image.FONT_BOLD, 72), fill="white")
    if footer:
        for i in range(4):
            draw.text((15, 1170 + i * 23 + offset), "Terms and conditions apply. Results vary. " * 2,
                      font=ImageFont.truetype(image.FONT_REG, 16), fill="white")
    return frame


class GuardTests(unittest.TestCase):
    def test_footer(self):
        for protect in (True, False):
            band = image.find_disclaimer_band(np.asarray(sample(True).convert("L")), protect)
            self.assertGreaterEqual(band[0], 1170)
            self.assertIsNone(image.find_disclaimer_band(np.asarray(sample(True, False).convert("L")), protect))

    def test_stricter_retry(self):
        gray = np.asarray(sample(offset=-35).convert("L"))
        self.assertIsNotNone(image.find_disclaimer_band(gray))
        self.assertIsNone(image.find_disclaimer_band(gray, True))

    def test_no_growth_over_copy(self):
        gray = np.asarray(sample(True).convert("L"))
        start = image.room_for_footer(gray, "Terms apply. " * 42, image.FONT_REG, 1170, 1268, False)
        self.assertGreaterEqual(start, 1160)
        self.assertGreaterEqual(image.room_for_footer(gray, "Terms apply. " * 42, image.FONT_REG,
                                                       1170, 1268, True), image.footer_limit(1280, True))

    def test_separate_footer_preserves_entire_creative(self):
        with tempfile.TemporaryDirectory() as root:
            src, out = [str(Path(root) / name) for name in ("in.png", "out.png")]
            original = sample(True, False)
            original.save(src)
            result = image.run_image(src, "Terms apply.", out, {"protect_copy": True})
            self.assertIn("separate_footer", result["flags"])
            h = result["band"][0]
            w = round(original.width * h / original.height)
            left = (original.width - w) // 2
            with Image.open(out) as rendered:
                self.assertEqual(original.size, rendered.size)
                np.testing.assert_array_equal(np.asarray(rendered)[:h, left:left+w],
                    np.asarray(original.resize((w, h), Image.Resampling.LANCZOS)))

    def test_image_output(self):
        with tempfile.TemporaryDirectory() as root:
            src, out = [str(Path(root) / name) for name in ("in.png", "out.png")]
            original = sample(True)
            original.save(src)
            image.run_image(src, "Terms apply. Results vary.", out, {"protect_copy": True})
            with Image.open(out) as result:
                np.testing.assert_array_equal(np.asarray(original)[:1160], np.asarray(result)[:1160])
            with self.assertRaises(ValueError):
                image.run_image(src, "Terms apply. " * 400, out)

    @unittest.skipUnless(shutil.which("ffmpeg"), "requires ffmpeg")
    def test_video(self):
        with tempfile.TemporaryDirectory() as root:
            src, out = [str(Path(root) / name) for name in ("in.mp4", "out.mp4")]
            def encode(frames):
                subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
                                "-s", "720x1280", "-r", "10", "-i", "-", "-pix_fmt", "yuv420p", src],
                               input=b"".join(f.tobytes() for f in frames), check=True)
            small, large = sample(True), sample(True, False)
            encode([small] * 12)
            result = video.run_video(src, "Terms apply.", out, {"protect_copy": True})
            self.assertGreaterEqual(result["ranges"][0]["band"][0], 1152)
            for frames in ([large] * 12, [small] * 5 + [large] + [small] * 6):
                encode(frames)
                with self.assertRaisesRegex(ValueError, "No safe"):
                    video.run_video(src, "Terms apply.", out)
            encode([sample(False, False)] * 12)
            self.assertTrue(video.run_video(src, "Terms apply.", out)["ranges"][0]["inserted"])
            with self.assertRaisesRegex(ValueError, "No safe"):
                video.run_video(src, "Terms apply.", out, {"protect_copy": True})
