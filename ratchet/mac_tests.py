"""Discover every Ratchet test except the receipt module run on Ubuntu."""
from pathlib import Path
import unittest


class MacLoader(unittest.TestLoader):
    def loadTestsFromModule(self, module, *, pattern=None):
        if module.__name__ == "test_dictation_ready":
            return self.suiteClass()
        return super().loadTestsFromModule(module, pattern=pattern)


def load_tests(loader, tests, pattern):
    return MacLoader().discover(str(Path(__file__).parent), pattern="test_*.py")


if __name__ == "__main__":
    unittest.main()
