"""Test the Android Preview on a disposable cloud emulator, not a personal phone."""
import datetime
import re
import subprocess
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path

PREVIEW = "ua.cimeika.ci.preview"
BASE = "ua.cimeika.ci"
MAIN = "ua.cimeika.cipoint.MainActivity"
OUT = "/sdcard/Download/ci-birthday-card.svg"


def adb(*args):
    return subprocess.check_output(["adb", *args], text=True)


def ui():
    adb("shell", "uiautomator", "dump", "/sdcard/ci-smoke-ui.xml")
    return list(ET.fromstring(adb("shell", "cat", "/sdcard/ci-smoke-ui.xml")).iter("node"))


def find(*names, field="text", required=True, tries=10):
    last = []
    for _ in range(tries):
        try:
            last = ui()
            for node in last:
                value = node.get(field, "")
                if any(name == value or (name.endswith("*") and value.startswith(name[:-1]))
                       for name in names):
                    return node
        except (subprocess.CalledProcessError, ET.ParseError):
            pass
        time.sleep(0.4)
    if required:
        raise AssertionError((names, [(v.get("text"), v.get("content-desc")) for v in last]))
    return None


def click(*names, field="text", node=None):
    match = node if node is not None else find(*names, field=field)
    x1, y1, x2, y2 = map(int, re.findall(r"\d+", match.get("bounds")))
    adb("shell", "input", "tap", str((x1+x2)//2), str((y1+y2)//2))


def open_downloads(name):
    node = find(name, required=False, tries=2)
    if node is None:
        click("Show roots", "Open navigation drawer", field="content-desc")
        click("Downloads")
        node = find(name)
    click(node=node)


def main():
    packages = adb("shell", "pm", "list", "packages").splitlines()
    assert "package:" + BASE in packages and "package:" + PREVIEW in packages, packages
    permissions = adb("shell", "dumpsys", "package", PREVIEW)
    for forbidden in ("INTERNET", "RECORD_AUDIO", "SYSTEM_ALERT_WINDOW", "READ_CALENDAR"):
        assert "android.permission." + forbidden not in permissions, forbidden
    today = datetime.date.fromisoformat(adb("shell", "date", "+%F").strip())
    occurrence = today.replace(month=12, day=24)
    if occurrence < today:
        occurrence = occurrence.replace(year=occurrence.year + 1)
    due = max(today, occurrence - datetime.timedelta(days=1))
    with tempfile.TemporaryDirectory() as tmp:
        fixture = Path(tmp) / "ci-calendar-proof.ics"
        fixture.write_text("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n"
                           "UID:neutral-annual-fixture\r\nDTSTART;VALUE=DATE:20001224\r\n"
                           "RRULE:FREQ=YEARLY\r\nSUMMARY:Preview birthday\r\n"
                           "END:VEVENT\r\nBEGIN:VEVENT\r\n"
                           f"DTSTART;VALUE=DATE:{occurrence:%Y%m%d}\r\nSUMMARY:Another birthday\r\n"
                           "END:VEVENT\r\nEND:VCALENDAR\r\n", encoding="utf-8")
        adb("shell", "mkdir", "-p", "/sdcard/Download")
        adb("push", str(fixture), "/sdcard/Download/ci-calendar-proof.ics")
        adb("shell", "rm", "-f", OUT)
        adb("shell", "svc", "wifi", "disable")
        adb("shell", "svc", "data", "disable")
        try:
            adb("shell", "am", "start", "-W", "-n", f"{PREVIEW}/{MAIN}")
            find("Сі · Листівка")
            find("Наступний крок: вибрати подію.")
            click("Вибрати файл .ics")
            open_downloads("ci-calendar-proof.ics")
            click(f"{occurrence} · Preview birthday")
            find(f"Пропозиція: підготувати до {due}.*")
            assert find("Зберегти SVG").get("enabled") == "false"
            click(node=find("android.widget.EditText", field="class"))
            adb("shell", "input", "text", "CiCloud")
            adb("shell", "input", "keyevent", "KEYCODE_BACK")
            click("Підготувати листівку")
            find("Листівка готова локально.")
            find("Підготовлено. Наступний крок: зберегти SVG.")
            adb("shell", "am", "force-stop", PREVIEW)
            adb("shell", "am", "start", "-W", "-n", f"{PREVIEW}/{MAIN}")
            find("З днем народження, CiCloud!*")
            click("Зберегти SVG")
            # AOSP may consume the first Back only to dismiss the filename keyboard.
            for _ in range(3):
                if find("Підготовлено. Наступний крок: зберегти SVG.", required=False, tries=1) is not None:
                    break
                adb("shell", "input", "keyevent", "KEYCODE_BACK")
            find("Підготовлено. Наступний крок: зберегти SVG.")
            click("Зберегти SVG")
            click("Save", "SAVE")
            find("SVG збережено.")
            find("Факт: SVG збережено. Відправлення не виконувалось.")
            svg = Path(tmp) / "proof.svg"
            adb("pull", OUT, str(svg))
            root = ET.parse(svg).getroot()
            content = list(root.itertext())
            assert root.tag.endswith("}svg") and str(occurrence) in content and "CiCloud" in content
            adb("shell", "am", "force-stop", PREVIEW)
            adb("shell", "am", "start", "-W", "-n", f"{PREVIEW}/{MAIN}")
            find("Факт: SVG збережено. Відправлення не виконувалось.")
            click("Вибрати файл .ics")
            open_downloads("ci-calendar-proof.ics")
            click(f"{occurrence} · Another birthday")
            find(f"Пропозиція: підготувати до {due}.*")
            assert find("Зберегти SVG").get("enabled") == "false"
            click("Видалити локальну листівку")
            find("Поки немає готової листівки.")
            adb("shell", "am", "force-stop", PREVIEW)
            adb("shell", "am", "start", "-W", "-n", f"{PREVIEW}/{MAIN}")
            find("Поки немає готової листівки.")
        finally:
            adb("shell", "svc", "wifi", "enable")
            adb("shell", "svc", "data", "enable")
    print("CI_ANDROID_CALENDAR_PREVIEW=PASS: coexistence, annual .ics projection, cancelled export, persisted fact, date collision isolation, parsed SVG, deletion")


if __name__ == "__main__":
    main()
