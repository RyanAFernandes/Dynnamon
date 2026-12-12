const Main = imports.ui.main;
const Bubble = imports.bubble;
const ClipboardHistory = imports.clipboardHistory;
const Diagnostics = {
    log: message => global.log(`[Dynnamon] ${message}`),
    error: (message, error) => global.logError(`[Dynnamon] ${message}${error ? `: ${error.stack || error.message || error}` : ''}`),
};

const PAGES = ['clock', 'system', 'media', 'timer', 'monitor', 'clipboard'];

var BubbleManager = class BubbleManager {
    constructor(options = {}) {
        this._destroyed = false;
        this._layout = options.layout || 'combined';
        this._hideMode = options.hideMode || 'never';
        this._opacity = options.opacity || {};
        this._geometry = options.geometry || {};
        this._activePage = options.activePage || 'clock';
        this._pageAvailability = Object.fromEntries(PAGES.map(page => [page, true]));
        this._pageData = Object.fromEntries(PAGES.map(page => [page, {}]));
        this._monitorModeHandler = null;
        this._timerDurations = null;
        this._timerPanel = null;
        this._clipboardPanel = new ClipboardHistory.ClipboardHistoryPanel();
        this._mediaActionHandler = null;
        this._systemActionHandler = null;
        this._bubbles = [];
        this._bubbleByPage = {};
        try {
            this._createBubbles();
        } catch (error) {
            this.destroy();
            throw error;
        }
    }

    _createBubbles() {
        for (const bubble of this._bubbles) {
            const timerPanel = bubble.takeTimerPanel();
            if (timerPanel) {
                this._timerPanel = timerPanel;
            }
            const clipboardPanel = bubble.takeClipboardPanel();
            if (clipboardPanel) this._clipboardPanel = clipboardPanel;
        }
        this._destroyBubbles();

        try {
            if (this._layout === 'individual') {
                for (const page of PAGES) {
                    const bubble = this._createBubble({
                        fixedPage: page,
                        managedPosition: true,
                    });
                    this._bubbleByPage[page] = bubble;
                    this._bubbles.push(bubble);
                }
            } else {
                const bubble = this._createBubble({
                    page: this._activePage,
                    managedPosition: true,
                });
                this._bubbleByPage.combined = bubble;
                this._bubbles.push(bubble);
            }

            if (this._timerPanel) {
                const timerBubble = this._layout === 'individual'
                    ? this._bubbleByPage.timer
                    : this._bubbles[0];
                timerBubble.setTimerPanel(this._timerPanel);
            }
            const clipboardBubble = this._layout === 'individual' ? this._bubbleByPage.clipboard : this._bubbles[0];
            clipboardBubble.setClipboardPanel(this._clipboardPanel);
            if (this._layout === 'individual' && this._activePage === 'clipboard') clipboardBubble.setExpanded(true, true);
            this._positionAll();
            this._syncActiveBubbleVisibility();
        } catch (error) {
            this._destroyBubbles();
            throw error;
        }
    }

    _createBubble(options) {
        Diagnostics.log(`Creating ${options.fixedPage || options.page || 'clock'} bubble.`);
        const bubble = new Bubble.Bubble({
            ...options,
            hideMode: this._hideMode,
            opaque: this._opacity,
            geometry: this._geometry,
            pageAvailability: this._pageAvailability,
            pageData: this._pageData,
            onMediaAction: (action, value) => {
                if (this._mediaActionHandler)
                    this._mediaActionHandler(action, value);
            },
            onSystemAction: (action, value, id) => {
                if (this._systemActionHandler)
                    this._systemActionHandler(action, value, id);
            },
            onExpandedChanged: (source, expanded) => this._onBubbleExpanded(source, expanded),
            onModeSwipe: direction => this.cyclePage(direction),
            onPositionChanged: () => this._positionAll(),
            onTimerPanelCreated: panel => {
                this._timerPanel = panel;
            },
        });
        let trackedByLayout = false;
        try {
            if (this._timerDurations) bubble.setTimerDurations(this._timerDurations);
            Main.layoutManager.addChrome(bubble, {
                affectsStruts: false,
                affectsInputRegion: true,
            });
            trackedByLayout = true;
            this._raiseBubble(bubble);
            return bubble;
        } catch (error) {
            if (trackedByLayout) {
                try { Main.layoutManager.removeChrome(bubble); } catch (cleanupError) {
                    global.logError(`Dynnamon could not untrack a partial bubble: ${cleanupError.message}`);
                }
            }
            try { bubble.destroy(); } catch (cleanupError) {
                global.logError(`Dynnamon could not destroy a partial bubble: ${cleanupError.message}`);
            }
            throw error;
        }
    }

    _raiseBubble(bubble) {
        const parent = bubble.get_parent() || Main.uiGroup;
        if (parent && typeof parent.set_child_above_sibling === 'function')
            parent.set_child_above_sibling(bubble, null);
    }

    _destroyBubbles() {
        const bubbles = this._bubbles;
        this._bubbles = [];
        this._bubbleByPage = {};
        for (const bubble of bubbles) {
            try { Main.layoutManager.removeChrome(bubble); } catch (error) {
                global.logError(`Dynnamon could not remove a bubble from the chrome layer: ${error.message}`);
            }
            try { bubble.destroy(); Diagnostics.log('Bubble destroyed.'); } catch (error) {
                Diagnostics.error('Bubble destruction failed', error);
            }
        }
    }

    _syncActiveBubbleVisibility() {
        if (this._layout !== 'individual') return;
        for (const page of PAGES) {
            const bubble = this._bubbleByPage[page];
            if (bubble) bubble.visible = page === this._activePage || bubble.isExpanded;
        }
    }

    _showActiveBubbleForFocus() {
        this._syncActiveBubbleVisibility();
    }

    _onBubbleExpanded(source, expanded) {
        if (expanded && this._layout === 'individual') {
            for (const bubble of this._bubbles) {
                if (bubble !== source)
                    bubble.setExpanded(false);
            }
        }
        this._positionAll();
    }

    _positionAll() {
        if (!this._bubbles.length)
            return;

        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        const gap = 12;
        if (this._layout !== 'individual') {
            const bubble = this._bubbles[0];
            bubble.setPosition(
                monitor.x + Math.round((monitor.width - bubble.width) / 2),
                monitor.y
            );
            this._raiseBubble(bubble);
            return;
        }

        const widths = this._bubbles.map(bubble => bubble.width || 100);
        const totalWidth = widths.reduce((total, width) => total + width, 0) +
            gap * (this._bubbles.length - 1);
        let x = Math.max(monitor.x + gap, monitor.x + Math.round((monitor.width - totalWidth) / 2));
        const y = monitor.y;

        for (let index = 0; index < this._bubbles.length; index++) {
            const bubble = this._bubbles[index];
            const width = widths[index];
            bubble.setPosition(x, y);
            this._raiseBubble(bubble);
            x += width + gap;
        }
    }

    setPage(page) {
        if (this._destroyed || !PAGES.includes(page) || !this._pageAvailability[page])
            return false;
        if (this._activePage !== page) Diagnostics.log(`Active bubble mode: ${page}.`);

        this._activePage = page;
        if (this._monitorModeHandler) this._monitorModeHandler(page === 'monitor');
        if (this._layout !== 'individual')
            this._bubbles[0].setPage(page);
        else {
            this._syncActiveBubbleVisibility();
        }
        this._positionAll();
        return true;
    }

    showPage(page) {
        if (!this.setPage(page))
            return false;
        if (this._layout === 'combined')
            this._bubbles[0].setExpanded(true);
        else
            this._bubbleByPage[page].setExpanded(true);
        this._positionAll();
        return true;
    }

    cyclePage(direction) {
        const availablePages = PAGES.filter(page => this._pageAvailability[page]);
        if (availablePages.length < 2)
            return false;
        const currentIndex = Math.max(0, availablePages.indexOf(this._activePage));
        const nextIndex = (currentIndex + direction + availablePages.length) % availablePages.length;
        return this.setPage(availablePages[nextIndex]);
    }

    setPageAvailabilityMap(availability) {
        this._pageAvailability = Object.fromEntries(
            PAGES.map(page => [page, availability[page] !== false])
        );
        for (const bubble of this._bubbles)
            bubble.setPageAvailabilityMap(this._pageAvailability);

        if (!this._pageAvailability[this._activePage]) {
            const nextPage = PAGES.find(page => this._pageAvailability[page]);
            if (nextPage)
                this.setPage(nextPage);
        }
    }

    setPageAvailability(page, available) {
        if (!PAGES.includes(page))
            return;
        this._pageAvailability[page] = Boolean(available);
        for (const bubble of this._bubbles)
            bubble.setPageAvailability(page, available);
        if (!available && this._activePage === page) {
            const nextPage = PAGES.find(candidate => this._pageAvailability[candidate]);
            if (nextPage)
                this.setPage(nextPage);
        }
    }

    updatePage(page, data) {
        if (this._destroyed || !PAGES.includes(page))
            return;
        this._pageData[page] = data || {};
        if (this._layout === 'individual') {
            this._bubbleByPage[page]?.updatePage(page, this._pageData[page]);
        } else {
            this._bubbles[0]?.updatePage(page, this._pageData[page]);
        }
    }

    setMonitorModeHandler(handler) { this._monitorModeHandler = handler; }

    setTimerDurations(durations) {
        this._timerDurations = durations;
        for (const bubble of this._bubbles) bubble.setTimerDurations(durations);
    }

    setMediaActionHandler(handler) {
        this._mediaActionHandler = handler;
    }

    setSystemActionHandler(handler) {
        this._systemActionHandler = handler;
    }


    setLayout(layout) {
        if (this._destroyed || !['combined', 'individual'].includes(layout) || this._layout === layout)
            return;
        this._layout = layout;
        this._createBubbles();
        this.setPage(this._activePage);
    }

    setHideMode(mode) {
        this._hideMode = mode;
        for (const bubble of this._bubbles)
            bubble.setHideMode(mode);
    }

    setOpacity(opacity) {
        this._opacity = opacity || {};
        for (const bubble of this._bubbles)
            bubble.setOpacity(this._opacity);
    }

    setGeometry(geometry) {
        this._geometry = geometry || {};
        for (const bubble of this._bubbles)
            bubble.setGeometry(this._geometry);
        this._positionAll();
    }

    toggleExpanded() {
        this._showActiveBubbleForFocus();
        if (this._layout === 'individual') {
            const activeBubble = this._bubbleByPage[this._activePage];
            activeBubble?.setExpanded(!activeBubble.isExpanded);
        } else {
            const bubble = this._bubbles[0];
            bubble?.setExpanded(!bubble.isExpanded);
        }
        this._positionAll();
    }

    toggleExpandedFromKey() {
        this._showActiveBubbleForFocus();
        const activeBubble = this._layout === 'individual'
            ? this._bubbleByPage[this._activePage]
            : this._bubbles[0];
        activeBubble?.toggleExpandedFromKey();
        this._positionAll();
    }

    setExpanded(expanded) {
        if (expanded) this._showActiveBubbleForFocus();
        if (this._layout === 'individual') {
            const activeBubble = this._bubbleByPage[this._activePage];
            for (const bubble of this._bubbles)
                bubble.setExpanded(bubble === activeBubble && expanded);
        } else {
            this._bubbles[0]?.setExpanded(expanded);
        }
        this._positionAll();
    }

    showNotifications(notifications) {
        this.updatePage('system', {
            ...this._pageData.system,
            notifications: notifications || [],
        });
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        const timerPanel = this._timerPanel;
        this._timerPanel = null;
        const clipboardPanel = this._clipboardPanel;
        this._clipboardPanel = null;
        const monitorModeHandler = this._monitorModeHandler;
        this._monitorModeHandler = null;
        this._mediaActionHandler = null;
        this._systemActionHandler = null;
        if (monitorModeHandler) {
            try { monitorModeHandler(false); } catch (error) {
                global.logError(`Dynnamon could not stop monitor mode: ${error.stack || error.message}`);
            }
        }
        if (timerPanel && timerPanel.get_parent())
            try { timerPanel.get_parent().remove_child(timerPanel); } catch (error) {
                global.logError(`Dynnamon could not detach the timer panel: ${error.message}`);
            }
        this._destroyBubbles();
        if (timerPanel) {
            try { timerPanel.destroy(); } catch (error) {
                global.logError(`Dynnamon could not destroy the timer panel: ${error.stack || error.message}`);
            }
        }
        if (clipboardPanel) clipboardPanel.destroy();
    }
};

var BubbleManagerClass = BubbleManager;
