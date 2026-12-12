const Main = imports.ui.main;
const Settings = imports.ui.settings;
const Util = imports.misc.util;
const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Diagnostics = {
    log: message => global.log(`[Dynnamon] ${message}`),
    error: (message, error) => global.logError(`[Dynnamon] ${message}${error ? `: ${error.stack || error.message || error}` : ''}`),
};

const PAGES = ['clock', 'system', 'media'];

class DynnamonExtension {
    constructor(metadata, modules) {
        this._metadata = metadata;
        this._modules = modules;
        this._settings = null;
        this._settingsSignals = [];
        this._notch = null;
        this._keybindings = null;
        this._altMonitorProcess = null;
        this._altMonitorInput = null;
        this._altMonitorCancellable = null;
        this._media = null;
        this._systemStatus = null;
        this._notifications = null;
        this._monitor = null;
        this._systemData = {};
        this._mediaAvailable = false;
        this._notificationHistory = [];
        this._hideMode = 'autohide';
    }

    enable() {
        if (this._notch) {
            return;
        }
        try {
            Diagnostics.log('Extension initializing.');
            this._settings = new Settings.ExtensionSettings(this, this._metadata.uuid);
            this._notch = new this._modules.bubbleManager.BubbleManagerClass({
                layout: this._settings.getValue('bubble-layout'),
                geometry: this._readGeometry(),
                hideMode: this._settings.getValue('hide-mode'),
                opacity: this._readOpacity(),
            });
            this._applyTimerDurations();
            this._keybindings = new this._modules.keybindings.KeybindingsClass(
                this._metadata.uuid,
                Main.keybindingManager
            );
            this._reloadKeybindings();
            this._settingsSignals = [];
            const connectSetting = (name, callback) => {
                const signalId = this._settings.connect(name, callback);
                this._settingsSignals.push(signalId);
                return signalId;
            };
            connectSetting('changed::previous-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::next-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::expand-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::goto-clock-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::goto-system-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::goto-media-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::goto-timer-shortcut', () => this._reloadKeybindings());
            for (const key of ['timer-duration-minutes', 'pomodoro-focus-minutes', 'pomodoro-break-minutes', 'pomodoro-long-break-minutes'])
                connectSetting(`changed::${key}`, () => this._applyTimerDurations());
            connectSetting('changed::goto-monitor-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::goto-notifications-shortcut', () => this._reloadKeybindings());
            connectSetting('changed::cycle-windows-arrows', () => this._reloadKeybindings());
            connectSetting('changed::hide-mode', () => this._applyHideMode());
            connectSetting('changed::bubble-layout', () => this._notch && this._notch.setLayout(this._settings.getValue('bubble-layout')));
            connectSetting('changed::compact-width-clock', () => this._applyGeometry());
            connectSetting('changed::compact-height-clock', () => this._applyGeometry());
            connectSetting('changed::expanded-width-clock', () => this._applyGeometry());
            connectSetting('changed::expanded-height-clock', () => this._applyGeometry());
            connectSetting('changed::compact-width-system', () => this._applyGeometry());
            connectSetting('changed::compact-height-system', () => this._applyGeometry());
            connectSetting('changed::expanded-width-system', () => this._applyGeometry());
            connectSetting('changed::expanded-height-system', () => this._applyGeometry());
            connectSetting('changed::compact-width-media', () => this._applyGeometry());
            connectSetting('changed::compact-height-media', () => this._applyGeometry());
            connectSetting('changed::expanded-width-media', () => this._applyGeometry());
            connectSetting('changed::expanded-height-media', () => this._applyGeometry());
            connectSetting('changed::opaque-clock', () => this._applyOpacity());
            connectSetting('changed::opaque-system', () => this._applyOpacity());
            connectSetting('changed::opaque-media', () => this._applyOpacity());
            connectSetting('changed::compact-content-gap', () => this._applyGeometry());
            connectSetting('changed::media-character-limit', () => this._applyGeometry());
            connectSetting('changed::media-snake-progress', () => this._applyGeometry());
            connectSetting('changed::collapsed-bubble-corner-radius', () => this._applyGeometry());
            connectSetting('changed::expanded-bubble-corner-radius', () => this._applyGeometry());

            this._media = new this._modules.mpris.MprisServiceClass(data => {
                if (this._notch) {
                    const available = Boolean(data && data.available);
                    this._mediaAvailable = available;
                    this._notch.updatePage('media', data || {});
                }
            });
            this._notch.setPageAvailability('media', true);
            this._notch.setMediaActionHandler((action, value) => {
                if (this._media) this._media.control(action, value);
            });

            this._systemStatus = new this._modules.systemStatus.SystemStatusServiceClass(data => {
                if (this._notch) {
                    this._systemData = { ...this._systemData, ...data };
                    this._notch.updatePage('system', this._systemData);
                }
            });
            this._notifications = new this._modules.notificationService.NotificationServiceClass(item => {
                this._addNotification(item);
            });
            this._notch.setSystemActionHandler((action, value, id) => {
                if (this._systemStatus) this._systemStatus.control(action, value, id);
            });
            this._monitor = new this._modules.systemMonitor.SystemMonitorServiceClass(data => {
                if (this._notch) this._notch.updatePage('monitor', data);
            });
            this._notch.setMonitorModeHandler(active => {
                if (!this._monitor) return;
                if (active) this._monitor.start();
                else this._monitor.stop();
            });
        } catch (e) {
            Diagnostics.error('Extension initialization failed', e);
            this.disable();
            throw e;
        }
    }

    disable() {
        Diagnostics.log('Extension shutting down.');
        const cleanup = (label, object, method) => {
            if (!object) {
                return;
            }
            try {
                object[method]();
            } catch (e) {
                Diagnostics.error(`Cleanup failed for ${label}`, e);
            }
        };

        this._stopAltMonitor();
        cleanup('keyboard shortcuts', this._keybindings, 'destroy');
        this._keybindings = null;
        if (this._settings) {
            for (const signalId of this._settingsSignals) {
                try {
                    this._settings.disconnect(signalId);
                } catch (e) {
                    global.logError(`Dynnamon could not disconnect a setting: ${e.message}`);
                }
            }
        }
        this._settingsSignals = [];
        cleanup('notifications', this._notifications, 'destroy');
        this._notifications = null;
        cleanup('system monitor', this._monitor, 'destroy');
        this._monitor = null;
        cleanup('system status', this._systemStatus, 'destroy');
        this._systemStatus = null;
        this._systemData = {};
        cleanup('media controls', this._media, 'destroy');
        this._media = null;
        cleanup('notch', this._notch, 'destroy');
        this._notch = null;
        cleanup('extension settings', this._settings, 'finalize');
        this._settings = null;
        this._mediaAvailable = false;
        this._notificationHistory = [];
    }

    _reloadKeybindings() {
        if (!this._keybindings || !this._settings || !this._notch) {
            return;
        }
        this._stopAltMonitor();
        this._keybindings.clear();
        const navigationBindings = [
            ['previous', 'previous-shortcut', '<Alt>Left', -1],
            ['next', 'next-shortcut', '<Alt>Right', 1],
        ];
        for (const [name, setting, fallback, direction] of navigationBindings) {
            const binding = shortcutOrDefault(this._settings.getValue(setting), fallback);
            const callback = () => this._notch && this._notch.cyclePage(direction);
            if (!this._keybindings.add(name, binding, callback) && binding !== fallback) {
                global.logWarning(`Dynnamon could not register ${name} shortcut '${binding}'; restoring '${fallback}'.`);
                this._keybindings.add(name, fallback, callback);
            }
        }
        const expandBinding = this._settings.getValue('expand-shortcut') || 'Super_L::Super_R';
        this._keybindings.setExpandBinding(expandBinding, () => {
            if (this._notch) this._notch.toggleExpandedFromKey();
        });
        const usesAltModifier = expandBinding.split('::').some(token =>
            /^<?alt(?:_[lr])?>?$/i.test(token.trim())
        );
        if (this._modules.keybindings.isModifierOnlyBinding(expandBinding) && usesAltModifier)
            this._startAltMonitor();

        const gotoBindings = [
            ['goto-clock', 'goto-clock-shortcut', 'clock'],
            ['goto-system', 'goto-system-shortcut', 'system'],
            ['goto-media', 'goto-media-shortcut', 'media'],
            ['goto-timer', 'goto-timer-shortcut', 'timer'],
            ['goto-monitor', 'goto-monitor-shortcut', 'monitor'],
            ['goto-notifications', 'goto-notifications-shortcut', 'system'],
        ];
        for (const [name, setting, page] of gotoBindings) {
            const binding = shortcutOrDefault(this._settings.getValue(setting), '');
            if (binding) {
                this._keybindings.add(name, binding, () => this._notch && this._notch.showPage(page));
            }
        }

        if (this._settings.getValue('cycle-windows-arrows')) {
            this._keybindings.add('cycle-left', '<Super>Left', () => this._notch && this._notch.cyclePage(-1));
            this._keybindings.add('cycle-right', '<Super>Right', () => this._notch && this._notch.cyclePage(1));
        }
    }

    _startAltMonitor() {
        if (GLib.getenv('XDG_SESSION_TYPE') !== 'x11') {
            global.logWarning('Dynnamon global Alt monitoring requires an X11 session.');
            return;
        }

        const python = GLib.find_program_in_path('python3');
        if (!python) {
            global.logError('Dynnamon could not start the Alt monitor: python3 was not found.');
            return;
        }

        const moduleDirectory = GLib.path_get_dirname(this._modules.keybindings.__file__);
        const helperPath = GLib.build_filenamev([moduleDirectory, '..', 'helpers', 'altKeyMonitor.py']);
        try {
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_PIPE,
            });
            this._altMonitorProcess = launcher.spawnv([python, helperPath]);
            this._altMonitorInput = new Gio.DataInputStream({
                base_stream: this._altMonitorProcess.get_stdout_pipe(),
            });
            this._altMonitorCancellable = new Gio.Cancellable();
            this._readAltMonitorOutput();
        } catch (error) {
            this._stopAltMonitor();
            global.logError(`Dynnamon could not start the global Alt monitor: ${error.message}`);
        }
    }

    _readAltMonitorOutput() {
        const input = this._altMonitorInput;
        const cancellable = this._altMonitorCancellable;
        if (!input || !cancellable) return;

        input.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (stream, result) => {
            // Cancellation can race with completion; never let an old read callback
            // address keybindings created by a later enable cycle.
            if (this._altMonitorInput !== input || this._altMonitorCancellable !== cancellable)
                return;
            let line;
            try {
                [line] = stream.read_line_finish_utf8(result);
            } catch (error) {
                if (!cancellable.is_cancelled())
                    global.logError(`Dynnamon could not read the global Alt monitor: ${error.message}`);
                return;
            }

            if (line === null) {
                if (!cancellable.is_cancelled())
                    global.logError('Dynnamon global Alt monitor stopped unexpectedly.');
                return;
            }
            if (line === 'READY')
                global.log('Dynnamon global Alt monitor is active.');
            else if (line === 'ALT' && this._keybindings)
                this._keybindings.activateExpandAction();
            else if (line)
                global.logWarning(`Dynnamon global Alt monitor sent an unexpected message: ${line}`);

            this._readAltMonitorOutput();
        });
    }

    _stopAltMonitor() {
        const cancellable = this._altMonitorCancellable;
        const process = this._altMonitorProcess;
        this._altMonitorInput = null;
        this._altMonitorCancellable = null;
        this._altMonitorProcess = null;
        if (cancellable) {
            try { cancellable.cancel(); } catch (error) {
                global.logError(`Dynnamon could not cancel the global Alt monitor read: ${error.message}`);
            }
        }
        if (process) {
            try { process.force_exit(); } catch (error) {
                global.logError(`Dynnamon could not stop the global Alt monitor: ${error.message}`);
            }
        }
    }

    _addNotification(item) {
        if (!item) return;
        const last = this._notificationHistory[0];
        if (last && last.title === item.title && last.body === item.body && last.app === item.app) {
            return;
        }
        this._notificationHistory.unshift(item);
        this._notificationHistory = this._notificationHistory.slice(0, 50);
        if (this._notch) {
            this._systemData.latestNotification = item;
            this._systemData.notificationHistory = this._notificationHistory;
            this._notch.updatePage('system', this._systemData);
        }
    }

    _applyGeometry() {
        if (this._notch && this._settings) this._notch.setGeometry(this._readGeometry());
    }

    _applyTimerDurations() {
        if (!this._settings || !this._notch) return;
        this._notch.setTimerDurations({
            timer: this._settings.getValue('timer-duration-minutes'),
            focus: this._settings.getValue('pomodoro-focus-minutes'),
            shortBreak: this._settings.getValue('pomodoro-break-minutes'),
            longBreak: this._settings.getValue('pomodoro-long-break-minutes'),
        });
    }

    _applyOpacity() {
        if (this._notch && this._settings) this._notch.setOpacity(this._readOpacity());
    }

    _applyHideMode() {
        if (!this._settings || !this._notch) return;
        this._hideMode = this._settings.getValue('hide-mode');
        this._notch.setHideMode(this._hideMode);
    }

    _readGeometry() {
        const geometry = { compact: {}, expanded: {}, opaque: {} };
        for (const page of PAGES) {
            geometry.compact[page] = {
                width: this._settings.getValue(`compact-width-${page}`),
                height: this._settings.getValue(`compact-height-${page}`),
            };
            geometry.expanded[page] = {
                width: this._settings.getValue(`expanded-width-${page}`),
                height: this._settings.getValue(`expanded-height-${page}`),
            };
            geometry.opaque[page] = Boolean(this._settings.getValue(`opaque-${page}`));
        }
        geometry.compactContentGap = this._settings.getValue('compact-content-gap');
        geometry.mediaCharacterLimit = this._settings.getValue('media-character-limit');
        geometry.mediaSnakeProgress = Boolean(this._settings.getValue('media-snake-progress'));
        geometry.collapsedCornerRadius = this._settings.getValue('collapsed-bubble-corner-radius');
        geometry.expandedCornerRadius = this._settings.getValue('expanded-bubble-corner-radius');
        return geometry;
    }

    _readOpacity() {
        const opaque = {};
        for (const page of PAGES) opaque[page] = Boolean(this._settings.getValue(`opaque-${page}`));
        return opaque;
    }
}

let extensionInstance = null;

function init(metadata) {
    const modulePaths = ['modules', 'modules/ui', 'modules/services'].map(path => `${metadata.path}/${path}`);
    for (const modulePath of modulePaths) {
        if (!imports.searchPath.includes(modulePath)) imports.searchPath.unshift(modulePath);
    }
    const modules = {
        bubbleManager: imports.bubbleManager,
        keybindings: imports.keybindings,
        mpris: imports.mpris,
        systemStatus: imports.systemStatus,
        systemMonitor: imports.systemMonitor,
        notificationService: imports.notificationService,
        nativeCalendar: imports.nativeCalendar,
    };
    extensionInstance = new DynnamonExtension(metadata, modules);
    return extensionInstance;
}

function shortcutOrDefault(value, fallback) {
    if (!value) return fallback;
    return value;
}

function enable() {
    if (extensionInstance) {
        extensionInstance.enable();
    }
}

function disable() {
    if (extensionInstance) {
        extensionInstance.disable();
        extensionInstance = null;
    }
}

function configure(metadata) {
    const uuid = metadata && metadata.uuid ? metadata.uuid : 'dynnamon@local';
    Util.spawnCommandLine(`cinnamon-settings extensions ${uuid}`);
}
