const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;
const St = imports.gi.St;
const GObject = imports.gi.GObject;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
imports.gi.versions.Soup = '3.0';
const Soup = imports.gi.Soup;
const Diagnostics = {
    log: message => global.log(`[Dynnamon] ${message}`),
    error: (message, error) => global.logError(`[Dynnamon] ${message}: ${error.stack || error.message || error}`),
};

class SystemMonitorService {
    constructor(onUpdate) {
        this._onUpdate = onUpdate || (() => {});
        this._timer = 0;
        this._previousCpu = null;
        this._processCounters = null;
        this._cpuCount = 1;
        this._destroyed = false;
        this._speedSession = null;
        this._cpuName = '';
        this._gpuNames = this._readLspciGpuNames();
        this._driveCounters = new Map();
        this._intelPaths = new Map();
        this._data = {
            cpu: 0, cpuName: '', gpu: [], memory: 0, usedMemory: 0,
            totalMemory: 0, ramName: '', temperatures: [], drives: [],
            topProcesses: [], topProcessesAvailable: false,
        };
    }

    start() {
        if (this._destroyed || this._timer) return;
        Diagnostics.log('System monitor started.');
        // Reset deltas after the monitor has been hidden so the first report
        // reflects a fresh interval instead of averaging across the hidden time.
        this._previousCpu = null;
        this._processCounters = null;
        this._sample();
        if (this._destroyed) return;
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 1, () => {
            if (this._destroyed) { this._timer = 0; return GLib.SOURCE_REMOVE; }
            this._sample();
            if (this._destroyed) { this._timer = 0; return GLib.SOURCE_REMOVE; }
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._timer) Diagnostics.log('System monitor stopped.');
        if (this._timer) {
            try { GLib.source_remove(this._timer); } catch (error) {
                global.logError(`Dynnamon could not stop the system monitor timer: ${error.message}`);
            }
        }
        this._timer = 0;
        this._previousCpu = null;
        this._processCounters = null;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        this.stop();
        this._onUpdate = () => {};
    }

    _read(path) {
        try {
            const [ok, bytes] = GLib.file_get_contents(path);
            return ok ? imports.byteArray.toString(bytes).trim() : '';
        } catch (e) { return ''; }
    }

    _names(path) {
        const names = [];
        let enumerator = null;
        try {
            enumerator = Gio.File.new_for_path(path).enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null))) names.push(info.get_name());
        } catch (e) {} finally { if (enumerator) enumerator.close(null); }
        return names;
    }

    _readLspciGpuNames() {
        const lspci = GLib.find_program_in_path('lspci');
        if (!lspci) return [];
        try {
            const [ok, output] = GLib.spawn_sync(null, [lspci, '-nn'], null,
                GLib.SpawnFlags.SEARCH_PATH, null);
            if (!ok) return [];
            return imports.byteArray.toString(output).split('\n')
                .filter(line => /VGA compatible controller|3D controller|Display controller/i.test(line))
                .map(line => line.replace(/^.*(?:VGA compatible controller|3D controller|Display controller)(?:\s+\[[^\]]+\])?:\s*/, '')
                    .replace(/\s*\[[0-9a-f]{4}:[0-9a-f]{4}\].*$/i, '').trim());
        } catch (e) { return []; }
    }

    _readNvidiaStats() {
        const nvidiaSmi = GLib.find_program_in_path('nvidia-smi');
        if (!nvidiaSmi) return [];
        try {
            const [ok, output] = GLib.spawn_sync(null, [nvidiaSmi,
                '--query-gpu=name,utilization.gpu', '--format=csv,noheader,nounits'], null,
                GLib.SpawnFlags.SEARCH_PATH, null);
            if (!ok) return [];
            return imports.byteArray.toString(output).trim().split('\n').filter(Boolean).map(line => {
                const [name, percent] = line.split(',').map(value => value.trim());
                const usage = Number(percent);
                return { model: name, usage: Number.isFinite(usage) ? usage : null };
            });
        } catch (e) { return []; }
    }

    _intelGpuUsage(card) {
        const root = `/sys/class/drm/${card}/device`;
        let paths = this._intelPaths.get(card);
        if (!paths) {
            paths = [];
            const addEngineCounters = directory => {
                for (const engine of this._names(directory)) {
                    for (const counter of ['busy', 'busy_ns']) {
                        const path = `${directory}/${engine}/${counter}`;
                        if (this._read(path)) paths.push(path);
                    }
                }
            };
            // i915 exposes flat/nested engine dirs; xe nests them under GTs.
            addEngineCounters(`${root}/engine`);
            for (const engineClass of this._names(`${root}/engine`))
                addEngineCounters(`${root}/engine/${engineClass}`);
            for (const tile of this._names(root).filter(name => /^tile\d+$/.test(name))) {
                const tilePath = `${root}/${tile}`;
                for (const gt of this._names(tilePath).filter(name => /^gt\d+$/.test(name)))
                    addEngineCounters(`${tilePath}/${gt}/engines`);
            }
            this._intelPaths.set(card, paths);
        }
        let total = 0;
        let count = 0;
        for (const path of paths) {
            // Intel i915/xe reports cumulative engine busy time in nanoseconds.
            const busy = Number(this._read(path));
            if (!Number.isFinite(busy)) continue;
            if (Number.isFinite(busy)) total += busy;
            count++;
        }
        if (!count) return null;
        const now = GLib.get_monotonic_time();
        const previous = this._intelBusy && this._intelBusy.get(card);
        if (!this._intelBusy) this._intelBusy = new Map();
        this._intelBusy.set(card, { total, now });
        if (!previous || now <= previous.now) return null;
        const elapsedNanoseconds = (now - previous.now) * 1000;
        return Math.max(0, Math.min(100, Math.round((total - previous.total) * 100 / elapsedNanoseconds)));
    }

    _memoryModules() {
        const modules = [];
        for (const controller of this._names('/sys/devices/system/edac/mc')) {
            const base = `/sys/devices/system/edac/mc/${controller}`;
            for (const dimm of this._names(base).filter(name => /^dimm\d+$/.test(name))) {
                const slot = `${base}/${dimm}`;
                const size = this._read(`${slot}/dimm_size`);
                if (size && size !== '0') {
                    const type = this._read(`${slot}/dimm_mem_type`);
                    const speed = this._read(`${slot}/dimm_speed`);
                    const label = this._read(`${slot}/dimm_label`);
                    modules.push([label, type, speed && `${speed} MT/s`].filter(Boolean).join(' '));
                }
            }
        }
        return modules;
    }

    _drives() {
        const drives = [];
        for (const name of this._names('/sys/block')) {
            if (!/^(sd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(name)) continue;
            const base = `/sys/block/${name}`;
            const removable = this._read(`${base}/removable`) === '1';
            const rotational = this._read(`${base}/queue/rotational`);
            if (removable || (rotational && rotational !== '0')) continue;
            const model = this._read(`${base}/device/model`) || this._read(`${base}/device/name`) || name;
            const sectors = Number(this._read(`${base}/size`)) || 0;
            const capacity = sectors ? `${(sectors * 512 / (1024 ** 3)).toFixed(0)} GB` : '';
            const counters = this._read(`${base}/stat`).split(/\s+/).map(Number);
            const total = ((counters[2] || 0) + (counters[6] || 0)) * 512;
            const previous = this._driveCounters.get(name);
            const rate = previous ? Math.max(0, (total - previous.total) / (1024 * 1024)) : 0;
            this._driveCounters.set(name, { total });
            drives.push({ name: model.replace(/\s+/g, ' ').trim(), capacity, rate });
        }
        return drives;
    }

    _readTopProcesses(deltaTotal) {
        const previous = this._processCounters || new Map();
        const current = new Map();
        const usageByName = new Map();
        for (const pid of this._names('/proc').filter(name => /^\d+$/.test(name))) {
            const stat = this._read(`/proc/${pid}/stat`);
            const closeParen = stat.lastIndexOf(')');
            if (!stat || closeParen < 0) continue;
            const fields = stat.slice(closeParen + 1).trim().split(/\s+/);
            const userTicks = Number(fields[11]);
            const systemTicks = Number(fields[12]);
            if (!Number.isFinite(userTicks) || !Number.isFinite(systemTicks)) continue;

            const ticks = userTicks + systemTicks;
            const name = (this._read(`/proc/${pid}/comm`) || stat.slice(stat.indexOf('(') + 1, closeParen)).trim();
            if (!name) continue;
            current.set(pid, { ticks, name });

            const old = previous.get(pid);
            if (!old || old.name !== name || deltaTotal <= 0) continue;
            const deltaTicks = ticks - old.ticks;
            if (deltaTicks <= 0) continue;
            const usage = deltaTicks * this._cpuCount * 100 / deltaTotal;
            usageByName.set(name, (usageByName.get(name) || 0) + usage);
        }
        this._processCounters = current;
        return Array.from(usageByName, ([name, usage]) => ({
            name,
            usage: Math.round(usage * 10) / 10,
        })).filter(process => process.usage > 0)
            .sort((a, b) => b.usage - a.usage)
            .slice(0, 5);
    }

    _sample() {
        const procStats = this._read('/proc/stat');
        const stats = procStats.match(/^cpu\s+(.+)$/m);
        let cpu = this._data.cpu;
        let topProcesses = [];
        let topProcessesAvailable = false;
        if (stats) {
            const values = stats[1].trim().split(/\s+/).map(Number);
            const idle = values[3] + (values[4] || 0);
            const total = values.reduce((a, b) => a + b, 0);
            this._cpuCount = Math.max(1, (procStats.match(/^cpu\d+\s/gm) || []).length);
            let deltaTotal = 0;
            if (this._previousCpu) {
                deltaTotal = total - this._previousCpu.total;
                const deltaIdle = idle - this._previousCpu.idle;
                if (deltaTotal > 0) cpu = Math.round(100 * (deltaTotal - deltaIdle) / deltaTotal);
            }
            this._previousCpu = { total, idle };
            topProcesses = this._readTopProcesses(deltaTotal);
            topProcessesAvailable = deltaTotal > 0;
        }
        const mem = this._read('/proc/meminfo');
        const totalMemory = Number((mem.match(/^MemTotal:\s+(\d+)/m) || [])[1]) || 0;
        const available = Number((mem.match(/^MemAvailable:\s+(\d+)/m) || [])[1]) || 0;
        const usedMemory = Math.max(0, totalMemory - available);
        if (!this._cpuName) {
            this._cpuName = (this._read('/proc/cpuinfo').match(/^model name\s*:\s*(.+)$/m) || [])[1] || 'CPU model unavailable';
        }
        const gpu = [];
        const temps = [];
        const cards = this._names('/sys/class/drm').filter(name => /^card\d+$/.test(name)).sort();
        const nvidia = this._readNvidiaStats();
        for (let index = 0; index < Math.max(cards.length, this._gpuNames.length, nvidia.length); index++) {
            const card = cards[index];
            const usageText = card ? this._read(`/sys/class/drm/${card}/device/gpu_busy_percent`) : '';
            const usage = usageText === '' ? null : Number(usageText);
            const intelUsage = card && usage === null ? this._intelGpuUsage(card) : null;
            gpu.push({ name: `GPU ${index + 1}`, model: nvidia[index]?.model || this._gpuNames[index] || `Graphics device ${index + 1}`,
                usage: nvidia[index]?.usage ?? (Number.isFinite(usage) ? usage : intelUsage) });
        }
        for (const name of this._names('/sys/class/hwmon')) {
            const base = `/sys/class/hwmon/${name}`;
            const sensorName = this._read(`${base}/name`) || name;
            for (const file of this._names(base).filter(item => /^temp\d+_input$/.test(item)).slice(0, 8)) {
                const raw = Number(this._read(`${base}/${file}`));
                const label = this._read(`${base}/${file.replace('_input', '_label')}`);
                if (Number.isFinite(raw) && raw > 0) {
                    const identity = `${sensorName} ${label}`.toLowerCase();
                    const group = /nvme|ssd|disk/.test(identity) ? 'Storage'
                        : /gpu|amdgpu|nvidia|radeon/.test(identity) ? 'GPU'
                        : /cpu|core|package|k10temp|zenpower/.test(identity) ? 'CPU' : '';
                    if (group) temps.push({ group, name: label || sensorName, value: Math.round(raw / 1000) });
                }
            }
        }
        const memoryModules = this._memoryModules();
        const drives = this._drives();
        this._data = {
            cpu,
            gpu,
            memory: totalMemory ? Math.round(usedMemory * 100 / totalMemory) : 0,
            cpuName: this._cpuName, ramName: memoryModules.join(' · ') || 'Memory module details unavailable',
            usedMemory: Math.round(usedMemory / 1024), totalMemory: Math.round(totalMemory / 1024),
            temperatures: temps,
            drives,
            topProcesses,
            topProcessesAvailable,
        };
        this._onUpdate(this._data);
    }
}

var SystemMonitorServiceClass = SystemMonitorService;

var SystemMonitorPanel = GObject.registerClass(class SystemMonitorPanel extends St.Widget {
    _init() {
        super._init({ layout_manager: new Clutter.BinLayout(), style_class: 'dynnamon-system-monitor' });
        this._destroyed = false;
        this._speedTimer = 0;
        this._data = {};
        this._gpuRows = new Map();
        this._driveRows = new Map();
        this._content = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-system-monitor-content' });
        this.add_child(this._content);
        this._cpu = this._makeGraphRow('CPU');
        this._ram = this._makeGraphRow('RAM');
        this._temperature = new St.Label({ text: 'Temperature unavailable', style_class: 'dynnamon-secondary-text' });
        this._driveLabel = new St.Label({ text: 'Storage unavailable', style_class: 'dynnamon-secondary-text' });
        this._topAppsLabel = new St.Label({ text: 'Waiting for CPU samples…', style_class: 'dynnamon-secondary-text' });
        this._speedButton = new St.Button({ label: 'Measure internet speed', can_focus: true, style_class: 'dynnamon-mini-action' });
        this._speedResult = new St.Label({ text: '', style_class: 'dynnamon-secondary-text' });
        this._speedButton.connect('clicked', () => this._measureNetworkSpeed());
        this._temperature.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._driveLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._topAppsLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._content.add_child(this._cpu.row);
        this._content.add_child(this._speedButton);
        this._content.add_child(this._speedResult);
        this._content.add_child(this._ram.row);
        this._content.add_child(this._temperature);
        this._content.add_child(this._driveLabel);
        this._content.add_child(this._topAppsLabel);
    }

    _makeGraphRow(title) {
        const row = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-monitor-row' });
        const header = new St.BoxLayout({ vertical: false, x_expand: true });
        const label = new St.Label({ text: title, x_expand: true, style_class: 'dynnamon-detail-title' });
        const value = new St.Label({ text: '—', style_class: 'dynnamon-secondary-text' });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        header.add_child(label); header.add_child(value);
        const graph = new St.DrawingArea({ height: 72, x_expand: true });
        const history = [];
        const status = { highUsage: false };
        graph.connect('repaint', area => {
            if (this._destroyed) return;
            const cr = area.get_context();
            try {
                const width = Math.max(1, area.width), height = Math.max(1, area.height);
                const top = 3, bottom = height - 3, chartHeight = bottom - top;
                cr.setLineWidth(1);
                cr.setSourceRGBA(1, 1, 1, 0.12);
                for (let i = 0; i <= 4; i++) {
                    const y = top + chartHeight * i / 4;
                    cr.moveTo(0, y); cr.lineTo(width, y);
                }
                for (let i = 0; i <= 4; i++) {
                    const x = width * i / 4;
                    cr.moveTo(x, top); cr.lineTo(x, bottom);
                }
                cr.stroke();
                const valid = history.map((point, index) => ({ point, index })).filter(item => item.point !== null);
                if (valid.length > 1) {
                    const first = valid[0].index, last = history.length - 1;
                    const coords = valid.map(({ point, index }) => [
                        width * (index - first) / Math.max(1, last - first),
                        bottom - chartHeight * Math.max(0, Math.min(100, point)) / 100,
                    ]);
                    cr.moveTo(coords[0][0], bottom);
                    cr.lineTo(coords[0][0], coords[0][1]);
                    for (let i = 1; i < coords.length; i++) cr.lineTo(coords[i][0], coords[i][1]);
                    cr.lineTo(coords[coords.length - 1][0], bottom);
                    cr.closePath();
                    if (status.highUsage)
                        cr.setSourceRGBA(1, 0.12, 0.12, 0.34);
                    else
                        cr.setSourceRGBA(1, 1, 1, 0.18);
                    cr.fillPreserve();
                    if (status.highUsage)
                        cr.setSourceRGBA(1, 0.2, 0.18, 0.98);
                    else
                        cr.setSourceRGBA(1, 1, 1, 0.96);
                    cr.setLineWidth(2);
                    cr.moveTo(coords[0][0], coords[0][1]);
                    for (let i = 1; i < coords.length; i++) cr.lineTo(coords[i][0], coords[i][1]);
                    cr.stroke();
                }
            } finally {
                cr.$dispose();
            }
        });
        row.add_child(header); row.add_child(graph);
        return { row, label, value, graph, history, status };
    }

    _updateGraph(item, title, value, history, warnAtHighUsage = false) {
        item.label.text = title;
        const numericValue = Number(value);
        item.highUsage = warnAtHighUsage && Number.isFinite(numericValue) && numericValue >= 90;
        item.status.highUsage = item.highUsage;
        item.value.text = value === null || value === undefined
            ? 'Usage unavailable'
            : `${item.highUsage ? '⚠️ ' : ''}${Math.round(numericValue || 0)}%`;
        item.value.set_style(item.highUsage ? 'color: #ff4d4f; font-weight: bold;' : '');
        history.push(value === null ? null : Math.max(0, Math.min(100, Number(value) || 0)));
        while (history.length > 60) history.shift();
        item.graph.queue_repaint();
    }

    setData(data = {}) {
        if (this._destroyed) return;
        this._data = data;
        this._updateGraph(this._cpu, data.cpuName || 'CPU', data.cpu, this._cpu.history, true);
        const gpu = (data.gpu || []).filter(item => Number.isFinite(item.usage));
        const gpuIds = new Set(gpu.map(item => item.name));
        for (const [key, item] of this._gpuRows) {
            if (!gpuIds.has(key)) {
                this._content.remove_child(item.row);
                item.row.destroy();
                this._gpuRows.delete(key);
            }
        }
        for (const item of gpu) {
            let row = this._gpuRows.get(item.name);
            if (!row) {
                row = this._makeGraphRow(item.name);
                this._gpuRows.set(item.name, row);
                this._content.insert_child_at_index(row.row, this._content.get_children().indexOf(this._ram.row));
            }
            this._updateGraph(row, `${item.name} · ${item.model || 'Graphics device'}`, item.usage, row.history, true);
        }
        const capacity = `${((data.usedMemory || 0) / 1024).toFixed(1)} / ${((data.totalMemory || 0) / 1024).toFixed(1)} GB`;
        this._updateGraph(this._ram, `RAM · ${capacity}`,
            data.memory, this._ram.history, true);
        const groups = {};
        for (const sensor of data.temperatures || []) (groups[sensor.group] ||= []).push(`${sensor.name} ${sensor.value}°C`);
        this._temperature.text = ['CPU', 'GPU', 'Storage'].filter(group => groups[group])
            .map(group => `${group}: ${groups[group].join(', ')}`).join('   ·   ');
        const drives = data.drives || [];
        const driveIds = new Set(drives.map(drive => drive.name));
        for (const [id, row] of this._driveRows) if (!driveIds.has(id)) {
            this._content.remove_child(row.row); row.row.destroy(); this._driveRows.delete(id);
        }
        for (const drive of drives) {
            let row = this._driveRows.get(drive.name);
            if (!row) {
                row = this._makeGraphRow(drive.name);
                this._driveRows.set(drive.name, row);
                this._content.insert_child_at_index(row.row, this._content.get_children().indexOf(this._speedButton));
            }
            const scaled = Math.min(100, Number(drive.rate) || 0);
            this._updateGraph(row, `SSD · ${drive.name} (${drive.capacity || '?'})`, scaled, row.history);
            row.value.text = `${(Number(drive.rate) || 0).toFixed(1)} MB/s`;
        }
        this._driveLabel.visible = !drives.length;
        this._driveLabel.text = drives.length ? '' : 'No SSDs detected';
        const topProcesses = data.topProcesses || [];
        this._topAppsLabel.text = !data.topProcessesAvailable
            ? 'Waiting for CPU samples…'
            : topProcesses.length
            ? topProcesses.map(process => `${process.name} ${Math.round(process.usage)}%`).join(' * ')
            : 'No active CPU intensive apps';
    }

    _measureNetworkSpeed() {
        if (this._destroyed || this._speedTimer || this._speedSession) return;
        this._speedButton.reactive = false;
        this._speedResult.text = 'Testing download speed…';
        Diagnostics.log('Internet speed test started.');
        const session = this._speedSession = new Soup.Session({ timeout: 30 });
        const message = Soup.Message.new('GET', 'https://speed.cloudflare.com/__down?bytes=25000000');
        const start = GLib.get_monotonic_time();
        if (!message) {
            this._speedSession = null;
            this._finishSpeedTest('Could not create test request.');
            return;
        }
        session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, null, (source, result) => {
            if (this._destroyed || this._speedSession !== session) return;
            try {
                const body = session.send_and_read_finish(result);
                const elapsed = (GLib.get_monotonic_time() - start) / 1000000;
                if (message.get_status() !== Soup.Status.OK || !body || elapsed <= 0)
                    throw new Error(`Speed test server returned HTTP ${message.get_status()}`);
                const mbps = body.get_size() * 8 / elapsed / 1000000;
                this._finishSpeedTest(`Download: ${mbps.toFixed(1)} Mbps`);
                Diagnostics.log(`Internet speed test completed (${mbps.toFixed(1)} Mbps download).`);
            } catch (error) {
                Diagnostics.error('Internet speed test failed', error);
                this._finishSpeedTest('Speed test failed. Check your connection.');
            } finally {
                session.abort();
                if (this._speedSession === session) this._speedSession = null;
            }
        });
    }

    _finishSpeedTest(text) {
        this._speedResult.text = text;
        this._speedButton.reactive = !this._destroyed;
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        if (this._speedSession) {
            try { this._speedSession.abort(); } catch (error) { Diagnostics.error('Could not cancel speed test', error); }
            this._speedSession = null;
        }
        if (this._speedTimer) {
            try { GLib.source_remove(this._speedTimer); } catch (error) {
                global.logError(`Dynnamon could not cancel the network speed measurement: ${error.message}`);
            }
            this._speedTimer = 0;
        }
        super.destroy();
    }
});

var SystemMonitorPanelClass = SystemMonitorPanel;
