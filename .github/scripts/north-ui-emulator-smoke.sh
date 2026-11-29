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

# Dismiss only the optional first-run notice's explicit "not now" control.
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
sleep 2

# Use the app's explicit read-only demo entry point. DemoData.school() uses
# demo.invalid and in-memory/sample records; no school credentials or write APIs.
python3 - <<'PY'
import subprocess
import time
import xml.etree.ElementTree as ET

def dump(path):
    subprocess.run(['adb', 'shell', 'uiautomator', 'dump', '/sdcard/current.xml'],
                   check=True, stdout=subprocess.DEVNULL)
    subprocess.run(['adb', 'pull', '/sdcard/current.xml', path],
                   check=True, stdout=subprocess.DEVNULL)
    return ET.parse(path)

size = subprocess.check_output(['adb', 'shell', 'wm', 'size'], text=True)
import re
match = re.search(r'(\d+)x(\d+)', size)
if not match:
    raise SystemExit('Could not determine emulator display dimensions.')
width, height = map(int, match.groups())

demo_node = None
for attempt in range(8):
    tree = dump(f'/tmp/xiaoxu-smoke/login-scroll-{attempt}.xml')
    for node in tree.iter('node'):
        if node.attrib.get('text', '').strip() == '体验只读演示模式':
            demo_node = node
            break
    if demo_node is not None:
        break
    subprocess.run([
        'adb', 'shell', 'input', 'swipe',
        str(width // 2), str(height * 4 // 5),
        str(width // 2), str(height // 4), '400'
    ], check=True)
    time.sleep(0.6)

if demo_node is None:
    raise SystemExit('Read-only demo entry was not found after scrolling the login screen.')

bounds = demo_node.attrib.get('bounds', '')
numbers = bounds.replace('][', ',').strip('[]').split(',')
if len(numbers) != 4 or not all(value.isdigit() for value in numbers):
    raise SystemExit('Read-only demo entry has invalid UI bounds.')
x1, y1, x2, y2 = map(int, numbers)
subprocess.run([
    'adb', 'shell', 'input', 'tap',
    str((x1 + x2) // 2), str((y1 + y2) // 2)
], check=True)
print('Entered the app-provided local read-only demo mode.')
time.sleep(6)

activities = subprocess.check_output(
    ['adb', 'shell', 'dumpsys', 'activity', 'activities'], text=True
)
with open('/tmp/xiaoxu-smoke/activities-after-demo.txt', 'w', encoding='utf-8') as f:
    f.write(activities)
top_line = next((line.strip() for line in activities.splitlines()
                 if 'topResumedActivity=' in line), '')
if 'com.tyust.course.MainActivity' not in top_line:
    raise SystemExit('Demo entry did not reach foreground MainActivity: ' + top_line)

# The original app shows a one-time share recommendation after first launch.
# Dismiss it with its neutral acknowledgement; do not open the announcement center.
tree = dump('/tmp/xiaoxu-smoke/main-before-dismiss.xml')
acknowledgement = next((node for node in tree.iter('node')
                        if node.attrib.get('text', '').strip() == '我知道了'), None)
if acknowledgement is not None:
    bounds = acknowledgement.attrib.get('bounds', '')
    numbers = bounds.replace('][', ',').strip('[]').split(',')
    if len(numbers) != 4 or not all(value.isdigit() for value in numbers):
        raise SystemExit('First-run recommendation acknowledgement has invalid bounds.')
    x1, y1, x2, y2 = map(int, numbers)
    subprocess.run([
        'adb', 'shell', 'input', 'tap',
        str((x1 + x2) // 2), str((y1 + y2) // 2)
    ], check=True)
    print('Dismissed the optional first-run share recommendation.')
    time.sleep(2)
else:
    print('No first-run share recommendation was present.')

schedule_node = None
tree = None
for attempt in range(6):
    tree = dump(f'/tmp/xiaoxu-smoke/main-before-schedule-{attempt}.xml')
    for node in tree.iter('node'):
        label = (node.attrib.get('text', '') + ' ' +
                 node.attrib.get('content-desc', '')).strip()
        if label == '课表' or label.startswith('课表 '):
            schedule_node = node
            break
    if schedule_node is not None:
        break
    time.sleep(1)

if schedule_node is None:
    visible_labels = [
        (node.attrib.get('text', '') + ' ' + node.attrib.get('content-desc', '')).strip()
        for node in tree.iter('node')
    ]
    visible_labels = [label for label in visible_labels if label]
    raise SystemExit('Original bottom navigation timetable tab was not found after dismissing overlays. Visible labels: ' + repr(visible_labels[:60]))

bounds = schedule_node.attrib.get('bounds', '')
numbers = bounds.replace('][', ',').strip('[]').split(',')
if len(numbers) != 4 or not all(value.isdigit() for value in numbers):
    raise SystemExit('Timetable navigation node has invalid UI bounds.')
x1, y1, x2, y2 = map(int, numbers)
subprocess.run([
    'adb', 'shell', 'input', 'tap',
    str((x1 + x2) // 2), str((y1 + y2) // 2)
], check=True)
time.sleep(5)

tree = dump('/tmp/xiaoxu-smoke/schedule.xml')
labels = []
for node in tree.iter('node'):
    label = (node.attrib.get('text', '') + ' ' +
             node.attrib.get('content-desc', '')).strip()
    if label:
        labels.append(label)
expected = ('数据结构', '概率论', '学术英语', '人工智能', '操作系统')
visible = [name for name in expected if any(name in label for label in labels)]

# The emulator's current date can be Sunday. The original timetable defaults
# to day view, where the local demo fixture intentionally has no Sunday class.
# Switch to the original week-view control before treating an empty day as a
# broken timetable. This exercises the upstream UI rather than changing data.
if not visible:
    week_view = next((node for node in tree.iter('node')
                      if node.attrib.get('text', '').strip() == '周视图'
                      or node.attrib.get('content-desc', '').strip() == '周视图'), None)
    if week_view is not None:
        bounds = week_view.attrib.get('bounds', '')
        numbers = bounds.replace('][', ',').strip('[]').split(',')
        if len(numbers) != 4 or not all(value.isdigit() for value in numbers):
            raise SystemExit('Original week-view toggle has invalid UI bounds.')
        x1, y1, x2, y2 = map(int, numbers)
        subprocess.run([
            'adb', 'shell', 'input', 'tap',
            str((x1 + x2) // 2), str((y1 + y2) // 2)
        ], check=True)
        time.sleep(3)
        tree = dump('/tmp/xiaoxu-smoke/schedule-week.xml')
        labels = []
        for node in tree.iter('node'):
            label = (node.attrib.get('text', '') + ' ' +
                     node.attrib.get('content-desc', '')).strip()
            if label:
                labels.append(label)
        visible = [name for name in expected if any(name in label for label in labels)]

if not visible:
    raise SystemExit('Timetable week view opened but no known local demo course labels were exposed.')

subprocess.run(['adb', 'shell', 'screencap', '-p', '/sdcard/schedule.png'], check=True)
subprocess.run(['adb', 'pull', '/sdcard/schedule.png',
                '/tmp/xiaoxu-smoke/schedule.png'], check=True)
with open('/tmp/xiaoxu-smoke/smoke-summary.txt', 'w', encoding='utf-8') as out:
    out.write('result=demo_schedule_captured\n')
    out.write('top_activity=MainActivity\n')
    out.write('data_source=local_read_only_DemoData\n')
    out.write('schedule_ui=captured\n')
    out.write('visible_demo_courses=' + ','.join(visible) + '\n')
print('Captured original timetable UI using local demo data only: ' + ', '.join(visible))
PY

adb shell dumpsys gfxinfo io.github.x07xh.xiaoxu.northui framestats \
  > "$SMOKE_DIR/frame-stats-after-demo-schedule.txt"

adb shell am instrument -w -r \
  -e class 'io.github.x07xh.xiaoxu.data.CampusRunEncryptedStorageTest,io.github.x07xh.xiaoxu.data.CampusUtilitiesEncryptedStorageTest' \
  io.github.x07xh.xiaoxu.northui.test/androidx.test.runner.AndroidJUnitRunner \
  > "$SMOKE_DIR/migrated-storage-instrumentation.txt"
cat "$SMOKE_DIR/migrated-storage-instrumentation.txt"
grep -Eq 'OK \(4 tests\)' "$SMOKE_DIR/migrated-storage-instrumentation.txt"

cat "$SMOKE_DIR/smoke-summary.txt"
