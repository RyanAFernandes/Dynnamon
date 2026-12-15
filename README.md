# Dynnamon


<div align="center">

![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?style=flat-square&logo=javascript&logoColor=black)
![CSS3](https://img.shields.io/badge/CSS3-1572B6?style=flat-square&logo=css3&logoColor=white)
![JSON](https://img.shields.io/badge/JSON-000000?style=flat-square&logo=json&logoColor=white)
![Python](https://img.shields.io/badge/Python-3776AB?style=flat-square&logo=python&logoColor=white)
![Bash](https://img.shields.io/badge/Bash-4EAA25?style=flat-square&logo=gnubash&logoColor=white)
![Cinnamon](https://img.shields.io/badge/Cinnamon-4A86CF?style=flat-square)
![AI-assisted Codex](https://img.shields.io/badge/AI--assisted-Codex-000000?style=flat-square&logo=openai&logoColor=white)

</div>

Dynnamon is a Cinnamon 6.6 desktop extension that adds a compact, top-centered
notch to the desktop panel. It brings the calendar, system controls, media,
timers, and a lightweight system monitor into one small interface. The Cinnamon
panel remains visible while Dynnamon is enabled.

> This project is under active development. Hardware metrics depend on what the
> Linux kernel and device drivers expose.

## Features

- **Calendar:** shows the date and events provided by Cinnamon's calendar
  service.
- **System menu:** provides volume, battery, Wi-Fi, Bluetooth, XApp tray icons,
  brightness, Night Light, user/session actions, and recent notifications.
  Wi-Fi and Bluetooth controls and nearby network/device lists appear in the
  expanded view when the corresponding services are available.
- **Media:** displays MPRIS player information, album art, playback controls,
  and lyrics supplied by the player or fetched from LRCLIB. The expanded view
  includes a seek bar and album artwork.
- **Timer and Pomodoro:** includes a countdown timer and focus/break cycle. The
  default timer, focus interval, short break, and long break can be configured
  in the extension preferences.
- **System Monitor:** displays CPU, memory, GPU, storage activity, temperature,
  and network-interface throughput where supported. Graphs update while the
  Monitor mode is selected. The network button measures traffic on the active
  interfaces; it is not an external internet speed test.
- **Bubble layouts:** use one combined bubble or separate bubbles for each
  mode.

## Shortcuts and interaction

- **Alt + Left/Right:** switch between modes.
- **Alt by itself:** expand or collapse the selected mode.
- **Pointer:** hover to expand; click the top bar to pin or unpin the bubble.

Shortcuts can be changed in **System Settings → Extensions → Dynnamon →
Configure → Behavior**. The modifier-only Alt shortcut uses an X11 helper;
modifier-only global monitoring is not supported in Wayland sessions.

## Install

1. Copy or clone this repository to Cinnamon's extensions directory:

   ```sh
   mkdir -p ~/.local/share/cinnamon/extensions
   cp -r Dynnamon ~/.local/share/cinnamon/extensions/dynnamon@local
   ```

   If cloning directly into that location, use the directory name
   `dynnamon@local`.

2. Enable **Dynnamon** in **System Settings → Extensions**.
3. Open its preferences to configure shortcuts, layout, appearance, and
   timer intervals.

Log out and back in if Cinnamon does not discover the extension immediately.

## Preferences

### Appearance

The Clock, System, and Media pages have compact and expanded width/height
settings. The Monitor page sizes itself to its content, subject to the available
screen height. Shared settings control content spacing and the collapsed and
expanded corner radii.

### Timer

The Timer preferences let you set:

| Setting | Default |
| --- | ---: |
| Countdown duration | 5 minutes |
| Pomodoro focus | 25 minutes |
| Short break | 5 minutes |
| Long break | 15 minutes |

The Pomodoro cycle takes a long break after every four completed focus
intervals.

## System Monitor support

CPU and memory usage are read from Linux process information. GPU models may be
read from `lspci`; NVIDIA utilization uses `nvidia-smi` when available, while
other GPU utilization depends on driver-provided DRM counters. SSD activity,
temperatures, and network throughput are read from Linux system interfaces.
Some systems do not expose every metric, so unavailable peripherals are
omitted. Hardware temperature names and labels vary by driver.

## Requirements

- Cinnamon 6.6
- Linux desktop services used by enabled features, such as NetworkManager,
  BlueZ, and Cinnamon's audio and calendar services
- Python 3 and X11 for the modifier-only Alt shortcut
- An MPRIS-compatible media player for media controls

No separate recording service is included; screen recording was removed from
the project.

## Project layout

```text
Dynnamon/
├── extension.js
├── metadata.json
├── settings-schema.json
├── stylesheet.css
└── modules/
    ├── bubble.js
    ├── bubbleManager.js
    ├── keybindings.js
    ├── mpris.js
    ├── nativeCalendar.js
    ├── notificationService.js
    ├── systemMonitor.js
    ├── systemStatus.js
    └── timerBubble.js
```

`extension.js` loads settings, services, and shortcut bindings. `bubbleManager.js`
owns desktop actors, mode navigation, and layout. `bubble.js` renders the
calendar, system menu, media, timer, and monitor views. The service modules
handle MPRIS, Cinnamon calendar integration, notifications, system controls,
and on-demand system monitoring.
