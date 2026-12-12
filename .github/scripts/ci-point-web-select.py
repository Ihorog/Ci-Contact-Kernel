#!/usr/bin/env python3
"""Tap the named item exposed by the actual Android WebView accessibility tree."""
import re
import subprocess
import sys
import time
from xml.etree import ElementTree

label = sys.argv[1]
for _ in range(25):
    dump = subprocess.run(["adb", "shell", "uiautomator", "dump", "/sdcard/ci-web.xml"],
                          capture_output=True, timeout=25)
    if dump.returncode == 0:
        xml = subprocess.run(["adb", "exec-out", "cat", "/sdcard/ci-web.xml"], capture_output=True)
        try:
            nodes = ElementTree.fromstring(xml.stdout).iter("node")
            for node in nodes:
                if label not in (node.get("text"), node.get("content-desc")):
                    continue
                x1, y1, x2, y2 = map(int, re.findall(r"\d+", node.get("bounds")))
                subprocess.run(["adb", "shell", "input", "tap", str((x1+x2)//2), str((y1+y2)//2)], check=True)
                sys.exit(0)
        except ElementTree.ParseError:
            pass
    time.sleep(1)
sys.exit("WebView did not show " + label)
