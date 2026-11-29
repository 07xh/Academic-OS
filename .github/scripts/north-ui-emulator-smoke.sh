#!/usr/bin/env bash
set -euo pipefail

SMOKE_DIR=/tmp/xiaoxu-smoke
mkdir -p "$SMOKE_DIR"

# android-emulator-runner may report booted before ADB leaves the offline state.
boot_completed=""
device_state=""
attempt=0
while [ "$attempt" -lt 90 ]; do
  device_state="$(adb get-state 2>/dev/null || true)"
  if [ "$device_state" = "device" ]; then
    boot_completed="$(adb shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)"
    if [ "$boot_completed" = "1" ]; then
      break
    fi
  fi
  attempt=$((attempt + 1))
  sleep 2
done

if [ "$device_state" != "device" ] || [ "$boot_completed" != "1" ]; then
  echo "Emulator did not become ready: adb_state=$device_state boot_completed=$boot_completed" >&2
  adb devices -l >&2 || true
  exit 1
fi
echo "Emulator ready after $attempt readiness checks."

adb shell settings put global window_animation_scale 0.0 >/dev/null 2>&1 || true
adb shell settings put global transition_animation_scale 0.0 >/dev/null 2>&1 || true
adb shell settings put global animator_duration_scale 0.0 >/dev/null 2>&1 || true

apk=apps/xiaoxu-android/migrated/app/build/outputs/apk/debug/app-debug.apk
test_apk=apps/xiaoxu-android/migrated/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
test -s "$apk"
test -s "$test_apk"
adb install --no-streaming -r "$apk"
adb install --no-streaming -r "$test_apk"

adb shell am instrument -w -r \
  -e class io.github.x07xh.xiaoxu.data.LocalTaskDatabaseMigrationTest \
  io.github.x07xh.xiaoxu.northui.test/androidx.test.runner.AndroidJUnitRunner \
  > "$SMOKE_DIR/room-migration-test.txt"
cat "$SMOKE_DIR/room-migration-test.txt"
grep -Eq 'OK \([0-9]+ tests?\)' "$SMOKE_DIR/room-migration-test.txt"

adb shell am force-stop io.github.x07xh.xiaoxu.northui
adb shell am start -W -n io.github.x07xh.xiaoxu.northui/com.tyust.course.MainActivity \
  > "$SMOKE_DIR/activity-start.txt"
cat "$SMOKE_DIR/activity-start.txt"
sleep 8

# Dismiss the optional first-run usage notice by its visible label. This keeps
# the smoke test deterministic without supplying credentials or accepting it.
adb shell uiautomator dump /sdcard/window-before.xml >/dev/null
adb pull /sdcard/window-before.xml "$SMOKE_DIR/window-before.xml"
python3 - <<'PY'
import subprocess
import xml.etree.ElementTree as ET

tree = ET.parse('/tmp/xiaoxu-smoke/window-before.xml')
for node in tree.iter('node'):
    if node.attrib.get('text', '').strip() != '暂不开启':
        continue
    bounds = node.attrib.get('bounds', '')
    numbers = bounds.replace('][', ',').strip('[]').split(',')
    if len(numbers) != 4 or not all(value.isdigit() for value in numbers):
        raise SystemExit('Usage notice skip control has invalid bounds.')
    x1, y1, x2, y2 = map(int, numbers)
    subprocess.run(
        ['adb', 'shell', 'input', 'tap', str((x1 + x2) // 2), str((y1 + y2) // 2)],
        check=True,
    )
    print('Dismissed optional first-run usage notice without opting in.')
    break
else:
    print('No first-run usage notice was present.')
PY
sleep 3

adb shell uiautomator dump /sdcard/window.xml >/dev/null
adb pull /sdcard/window.xml "$SMOKE_DIR/window.xml"
adb shell screencap -p /sdcard/screen.png
adb pull /sdcard/screen.png "$SMOKE_DIR/screen.png"
adb shell dumpsys activity activities > "$SMOKE_DIR/activities.txt"
test -s "$SMOKE_DIR/screen.png"

python3 - <<'PY'
import re
import xml.etree.ElementTree as ET

activity_text = open('/tmp/xiaoxu-smoke/activities.txt', encoding='utf-8').read()
top_line = next((line.strip() for line in activity_text.splitlines()
                 if 'topResumedActivity=' in line), '')
tree = ET.parse('/tmp/xiaoxu-smoke/window.xml')
labels = []
schedule = []
for node in tree.iter('node'):
    label = (node.attrib.get('text', '') + ' ' +
             node.attrib.get('content-desc', '')).strip()
    if label:
        labels.append(label)
    if '课表' in label:
        bounds = node.attrib.get('bounds', '')
        numbers = bounds.replace('][', ',').strip('[]').split(',')
        if len(numbers) == 4 and all(value.isdigit() for value in numbers):
            x1, y1, x2, y2 = map(int, numbers)
            schedule.append((y1, (x1 + x2) // 2, (y1 + y2) // 2))

if 'com.tyust.course.LoginActivity' in top_line:
    if not any(any(key in label for key in ('学号', '密码', '登录教务系统', 'Cookie 登录'))
               for label in labels):
        raise SystemExit('LoginActivity is top-resumed but expected login controls are absent.')
    with open('/tmp/xiaoxu-smoke/smoke-summary.txt', 'w', encoding='utf-8') as out:
        out.write('result=login_required\n')
        out.write('top_activity=LoginActivity\n')
        out.write('schedule_ui=not_tested_no_credentials\n')
    print('Fresh emulator correctly reached the login gate. No school credentials were injected; authenticated timetable UI is explicitly not claimed.')
elif 'com.tyust.course.MainActivity' in top_line:
    if not schedule:
        raise SystemExit('MainActivity is top-resumed but the original timetable tab is missing.')
    _, x, y = max(schedule)
    import subprocess, time
    subprocess.run(['adb', 'shell', 'input', 'tap', str(x), str(y)], check=True)
    time.sleep(5)
    subprocess.run(['adb', 'shell', 'uiautomator', 'dump', '/sdcard/schedule.xml'],
                   check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['adb', 'pull', '/sdcard/schedule.xml',
                    '/tmp/xiaoxu-smoke/schedule.xml'], check=True)
    size = subprocess.check_output(['adb', 'shell', 'wm', 'size'], text=True)
    match = re.search(r'(\d+)x(\d+)', size)
    if not match:
        raise SystemExit('Could not determine emulator display dimensions.')
    width, height = map(int, match.groups())
    subprocess.run(['adb', 'shell', 'input', 'swipe',
                    str(width // 2), str(height * 4 // 5),
                    str(width // 2), str(height * 9 // 20), '350'], check=True)
    subprocess.run(['adb', 'shell', 'input', 'swipe',
                    str(width * 4 // 5), str(height * 2 // 3),
                    str(width // 5), str(height * 2 // 3), '350'], check=True)
    time.sleep(2)
    subprocess.run(['adb', 'shell', 'screencap', '-p', '/sdcard/schedule.png'], check=True)
    subprocess.run(['adb', 'pull', '/sdcard/schedule.png',
                    '/tmp/xiaoxu-smoke/schedule.png'], check=True)
    with open('/tmp/xiaoxu-smoke/smoke-summary.txt', 'w', encoding='utf-8') as out:
        out.write('result=authenticated_main_ui\n')
        out.write('top_activity=MainActivity\n')
        out.write('schedule_ui=captured\n')
    print('Captured the original timetable route and performed in-bounds, non-destructive scroll/swipe smoke gestures.')
else:
    raise SystemExit('Unexpected top-resumed activity; see activities.txt: ' + top_line)
PY

adb shell dumpsys gfxinfo io.github.x07xh.xiaoxu.northui framestats \
  > "$SMOKE_DIR/frame-stats-after-gate.txt"

adb shell am instrument -w -r \
  -e class 'io.github.x07xh.xiaoxu.data.CampusRunEncryptedStorageTest,io.github.x07xh.xiaoxu.data.CampusUtilitiesEncryptedStorageTest' \
  io.github.x07xh.xiaoxu.northui.test/androidx.test.runner.AndroidJUnitRunner \
  > "$SMOKE_DIR/migrated-storage-instrumentation.txt"
cat "$SMOKE_DIR/migrated-storage-instrumentation.txt"
grep -Eq 'OK \(4 tests\)' "$SMOKE_DIR/migrated-storage-instrumentation.txt"

cat "$SMOKE_DIR/smoke-summary.txt"
