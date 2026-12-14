import unittest
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vace_shot import align_controls, windows


class TemporalTest(unittest.TestCase):
    def test_irregular_windows_preserve_each_requested_frame_once(self):
        for n in [1, 2, 6, 9, 11, 37, 81, 137, 307]:
            for size in [5, 9, 17, 33, 81]:
                played = []
                for left, start, end in windows(n, size):
                    self.assertLessEqual(end - left, size)
                    if start:
                        self.assertLess(left, start)
                    x = list(range(left, end))
                    frames, masks = align_controls(x, x, 4)
                    self.assertEqual((len(frames) - 1) % 4, 0)
                    self.assertEqual(masks, frames)
                    self.assertEqual(frames[:len(x)], x)
                    played.extend(frames[start-left:end-left])
                self.assertEqual(played, list(range(n)))

    def test_refuses_missing_controls(self):
        for video, masks in [([], []), ([1], []), ([1, 2], [1])]:
            with self.assertRaises(ValueError):
                align_controls(video, masks, 4)


if __name__ == "__main__":
    unittest.main()
