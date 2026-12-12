imports.gi.versions.Soup = '3.0';

const St = imports.gi.St;
const GObject = imports.gi.GObject;
const GLib = imports.gi.GLib;
const Clutter = imports.gi.Clutter;
const Pango = imports.gi.Pango;
const Gdk = imports.gi.Gdk;
const GdkPixbuf = imports.gi.GdkPixbuf;
const Gio = imports.gi.Gio;
const Soup = imports.gi.Soup;
const Cairo = imports.cairo;
const Cinnamon = imports.gi.Cinnamon;
const Main = imports.ui.main;
const Slider = imports.ui.slider;
const Tooltips = imports.ui.tooltips;
const CalendarModule = imports.nativeCalendar;
const TimerBubbleModule = imports.timerBubble;
const SystemMonitorModule = imports.systemMonitor;
const ClipboardHistoryModule = imports.clipboardHistory;
const Diagnostics = {
    log: message => global.log(`[Dynnamon] ${message}`),
    error: (message, error) => global.logError(`[Dynnamon] ${message}${error ? `: ${error.message || error}` : ''}${error && error.stack ? `\n${error.stack}` : ''}`),
};

const COLLAPSED_WIDTH = 100;
const COLLAPSED_HEIGHT = 24;
const EXPANDED_WIDTH = 430;
const EXPANDED_HEIGHT = 280;
const CORNER_RADIUS = 15;
const IDLE_COLLAPSE_SECONDS = 5;

const PAGES = ['clock', 'system', 'media', 'timer', 'monitor', 'clipboard'];

function clamp(value, minimum, maximum) {
    return Math.max(minimum, Math.min(maximum, value));
}

function formatEnglishDate(date) {
    const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    const months = [
        'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December',
    ];
    return `${weekdays[date.get_day_of_week() - 1]}, ${months[date.get_month() - 1]} ${String(date.get_day_of_month()).padStart(2, '0')}, ${date.get_year()}`;
}

var Bubble = GObject.registerClass(
class DynnamonNotch extends St.Widget {
    constructor(options = {}) {
        super({
            reactive: true,
            track_hover: true,
            can_focus: false,
            style_class: 'dynnamon-notch',
            layout_manager: new Clutter.BinLayout(),
        });

        this._page = options.page || options.fixedPage || 'clock';
        this._destroyed = false;
        this._managedPosition = Boolean(options.managedPosition);
        this._fixedPage = options.fixedPage || null;
        this._pageData = options.pageData || Object.create(null);
        this._pageAvailable = {
            clock: true,
            system: true,
            media: true,
            timer: true,
            monitor: true,
            ...(options.pageAvailability || {}),
        };
        this._mediaAction = options.onMediaAction || (() => {});
        this._systemAction = options.onSystemAction || (() => {});
        this._modeSwipeAction = options.onModeSwipe || (() => {});
        this._expandedAction = options.onExpandedChanged || (() => {});
        this._positionChangedAction = options.onPositionChanged || (() => {});
        this._timerPanelCreatedAction = options.onTimerPanelCreated || (() => {});
        this._soupSession = null;
        this._artCancellable = null;

        this._mediaSeekSlider = null;
        this._mediaSeekActive = false;
        this._mediaCurrentTimeLabel = null;
        this._mediaTotalTimeLabel = null;
        this._mediaLyricsLabel = null;
        this._mediaLyricsPreviewLabel = null;
        this._mediaPreviewLyricsToken = 0;
        this._mediaArtworkRegion = null;
        this._mediaArtworkCanvas = null;
        this._miniArtworkRegion = null;
        this._miniArtworkCanvas = null;
        this._miniArtworkIcon = null;
        this._mediaTitleLabel = null;
        this._mediaArtistLabel = null;

        this._geometry = normalizeGeometry(options.geometry);
        this._compactContentGap = 7;
        this._mediaCharacterLimit = 42;
        this._mediaSnakeProgress = false;
        this._opacity = options.opaque || { clock: false, system: false, media: false };
        this._expanded = false;
        this._pinned = false;
        this._sliderActive = false;
        this._sliderRefreshSource = 0;
        this._monitorResizeSource = 0;
        this._lastResizeTarget = null;
        this._collapseTimer = 0;
        this._lastInteractionTime = 0;
        this._tickTimer = 0;
        this._intelliTimer = 0;
        this._compactOverflow = false;
        this._compactInfoKey = '';
        this._edgeFadeKey = '';
        this._mediaTrackKey = '';
        this._mediaCompactKey = '';
        this._compactMediaLyricsToken = 0;
        this._compactMediaPreviewToken = 0;
        this._compactMediaCurrentLabel = null;
        this._compactMediaPreviewLabel = null;
        this._compactMediaStack = null;
        this._compactArtworkHasPixbuf = false;
        this._mediaLyricsToken = 0;
        this._artUri = '';
        this._artRetryAfter = 0;
        this._artLoadToken = 0;
        this._mediaPixbuf = null;
        this._mediaDetailKey = '';
        this._mediaSnakeAnimationSource = 0;
        this._idleSources = new Set();
        this._loggedDrawingErrors = new Set();
        this._systemDetailKey = '';
        this._systemSliders = new Map();
        this._timerPanel = null;
        this._timerDurations = null;
        this._monitorPanel = null;
        this._clipboardPanel = null;
        this._systemSections = { wifi: false, bluetooth: false, nightLight: false };
        this._pendingSessionAction = null;
        this._pointerPress = null;
        this._hideMode = normalizeHideMode(options.hideMode);

        this._calendarPanel = null;

        try {
            this._fallback = new St.Widget({ style_class: 'dynnamon-notch-fallback', x_expand: true, y_expand: true });
            this.add_child(this._fallback);

            this._shape = new St.DrawingArea({ style_class: 'dynnamon-notch-shape', x_expand: true, y_expand: true });
            this._shape.connect('repaint', area => this._drawSafely('notch shape', this._drawShape, area));
            this.add_child(this._shape);
            this.set_child_above_sibling(this._shape, this._fallback);

            this._content = new St.BoxLayout({ vertical: true, x_expand: true, y_expand: true, style_class: 'dynnamon-content' });
            this.add_child(this._content);
            this.set_child_above_sibling(this._content, this._shape);

            this._edgeFadeOverlay = new St.DrawingArea({
                style_class: 'dynnamon-edge-fade',
                x_expand: true,
                y_expand: true,
                reactive: false,
            });
            this._edgeFadeOverlay.connect('repaint', area => this._drawSafely('edge fade', this._drawEdgeFades, area));
            this._edgeFadeOverlay.hide();
            this.add_child(this._edgeFadeOverlay);
            this.set_child_above_sibling(this._edgeFadeOverlay, this._content);

            this._topRow = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: St.Align.MIDDLE,
                style_class: 'dynnamon-top-row',
            });
            this._pageLabel = new St.Label({ text: '', y_align: St.Align.MIDDLE, style_class: 'dynnamon-page-title' });
            this._pageLabel.hide();
            this._compactInfo = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: St.Align.MIDDLE,
                style_class: 'dynnamon-compact-info',
            });
            this._clockLabel = new St.Label({ text: '', y_align: St.Align.MIDDLE, style_class: 'dynnamon-clock' });
            this._topRow.add_child(this._pageLabel);
            this._topRow.add_child(this._compactInfo);
            this._topRow.add_child(this._clockLabel);
            this._topRow.y_expand = true;
            this._topRow.x_align = Clutter.ActorAlign.CENTER;
            this.connect('notify::allocation', () => {
                if (this._shape) this._shape.queue_repaint();
                if (this._fallback && this._fallback.visible)
                    this._updateFallbackCornerRadius();
            });
            this._content.add_child(this._topRow);

            this._details = new St.ScrollView({
                x_expand: true,
                y_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER,
                vscrollbar_policy: St.PolicyType.AUTOMATIC,
                style_class: 'dynnamon-details',
            });
            this._detailContent = new St.BoxLayout({ vertical: true, x_expand: true, y_expand: true, style_class: 'dynnamon-detail-content' });
            this._details.add_actor(this._detailContent);
            this._content.add_child(this._details);
            this._details.hide();

            this._applyPresentationOptions({
                compactContentGap: options.geometry && options.geometry.compactContentGap,
                mediaCharacterLimit: options.geometry && options.geometry.mediaCharacterLimit,
                mediaSnakeProgress: options.geometry && options.geometry.mediaSnakeProgress,
                collapsedCornerRadius: options.geometry && options.geometry.collapsedCornerRadius,
                expandedCornerRadius: options.geometry && options.geometry.expandedCornerRadius,
            });
            this.set_size(this._geometry.compact.clock.width, this._geometry.compact.clock.height);
            this._updateFallbackCornerRadius();
            this._updateClock();
            this._updateCompactInfo();
            this._fitCompactSize(true);

            this._tickTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (this._destroyed) {
                    this._tickTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._onSecondTick();
                if (this._destroyed) {
                    this._tickTimer = 0;
                    return GLib.SOURCE_REMOVE;
                }
                return GLib.SOURCE_CONTINUE;
            });

            this.connect('button-press-event', (actor, event) => {
                if (event.get_button() !== 1) return Clutter.EVENT_PROPAGATE;
                if (!this._isBackgroundPinTarget(event.get_source())) return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                this._pointerPress = { x, y };
                return Clutter.EVENT_STOP;
            });
            this.connect('button-release-event', (actor, event) => {
                if (event.get_button() !== 1 || !this._pointerPress)
                    return Clutter.EVENT_PROPAGATE;
                const [x, y] = event.get_coords();
                const deltaX = x - this._pointerPress.x;
                const deltaY = y - this._pointerPress.y;
                this._pointerPress = null;

                if (Math.abs(deltaX) >= 45 && Math.abs(deltaX) > Math.abs(deltaY) * 1.25) {
                    this._modeSwipeAction(deltaX < 0 ? -1 : 1);
                    return Clutter.EVENT_STOP;
                }

                const expand = !this._expanded;
                this._pinned = expand;
                if (expand) this._cancelCollapse();
                this.setExpanded(expand);
                return Clutter.EVENT_STOP;
            });
            this.connect('captured-event', (actor, event) => {
                const type = event.type();
                if (type === Clutter.EventType.MOTION ||
                    type === Clutter.EventType.BUTTON_PRESS ||
                    type === Clutter.EventType.BUTTON_RELEASE ||
                    type === Clutter.EventType.SCROLL ||
                    type === Clutter.EventType.KEY_PRESS ||
                    type === Clutter.EventType.KEY_RELEASE ||
                    type === Clutter.EventType.TOUCH_BEGIN ||
                    type === Clutter.EventType.TOUCH_UPDATE ||
                    type === Clutter.EventType.TOUCH_END) {
                    this._noteInteraction();
                }
                return Clutter.EVENT_PROPAGATE;
            });
            this.connect('notify::allocation', () => {
                this._centerOnPrimaryMonitor();
                this._updateOverflowAndFades();
                if (this._managedPosition)
                    this._positionChangedAction();
            });
            this._centerOnPrimaryMonitor();
        } catch (error) {
            // BubbleManager cannot clean up an object when its constructor throws.
            // Release timers and any child actors before propagating the failure.
            this.destroy();
            throw error;
        }
    }

    _isBackgroundPinTarget(source) {
        if (!source) return false;
        let current = source;
        while (current) {
            if (current === this._details) return false;
            if (current instanceof St.Button) return false;
            if (current === this._topRow || current === this) break;
            current = current.get_parent();
        }

        return true;
    }

    setMediaActionHandler(callback) {
        this._mediaAction = callback || (() => {});
    }

    setSystemActionHandler(callback) {
        this._systemAction = callback || (() => {});
    }

    setPageAvailability(pageId, available) {
        available = Boolean(available);
        if (pageId in this._pageAvailable) this._pageAvailable[pageId] = available;
        if (this._fixedPage === pageId)
            this.visible = available;
        if (!available && this._page === pageId) this.cyclePage(1);
    }

    setPageAvailabilityMap(availability) {
        this._pageAvailable = { ...this._pageAvailable, ...availability };
        if (this._fixedPage)
            this.visible = Boolean(this._pageAvailable[this._fixedPage]);
        if (!this._pageAvailable[this._page] && !this._fixedPage)
            this.cyclePage(1);
    }

    get isExpanded() {
        return this._expanded;
    }

    showPage(pageId) {
        const index = PAGES.indexOf(pageId);
        if (this._fixedPage && pageId !== this._fixedPage) return;
        if (index < 0 || !this._pageAvailable[pageId]) return;
        this._pinned = true;
        this._cancelCollapse();
        if (this._page !== pageId) this.setPage(pageId);
        this.setExpanded(true);
    }

    cyclePage(direction) {
        if (this._fixedPage) return;
        const start = this._activePageBubble();
        const pages = PAGES;
        let index = start;
        do {
            index = (index + direction + pages.length) % pages.length;
        } while (index !== start && !this._pageAvailable[pages[index]]);
        if (!this._pageAvailable[pages[index]]) return;
        this.setPage(pages[index]);
    }

    _activePageBubble() {
        return PAGES.indexOf(this._page) >= 0 ? PAGES.indexOf(this._page) : 0;
    }

    setPage(pageId) {
        if (this._fixedPage && pageId !== this._fixedPage) return;
        const previousPage = this._page;
        if (previousPage !== pageId) Diagnostics.log(`Bubble page changed: ${previousPage} → ${pageId}.`);
        if (previousPage !== pageId) this._noteInteraction();
        if (previousPage === 'media' && pageId !== 'media') {
            this._stopMediaSnakeAnimation();
            this._mediaArtworkRegion = null;
            this._mediaArtworkCanvas = null;
        }
        if (previousPage === 'system' && pageId !== 'system') {
            this._pendingSessionAction = null;
            this._systemAction('bluetooth-stop-scan');
        }
        this._page = pageId || 'clock';
        if (this._page === 'media' && previousPage !== 'media') {
            this._mediaTrackKey = '';
            this._mediaCompactKey = '';
        }
        const titles = {
            clock: 'CALENDAR',
            system: 'STATUS',
            media: 'MEDIA',
            timer: 'TIMER',
            monitor: 'MONITOR',
            clipboard: 'CLIPBOARD',
        };
        this._pageLabel.text = titles[this._page] || '';
        this._pageLabel.visible = this._expanded && Boolean(this._pageLabel.text);
        this._topRow.visible = !(this._expanded && this._page === 'media');
        this._toggleMediaExpandedClass();
        this._updateClock();
        this._compactInfoKey = '';
        this._updateCompactInfo();
        this._shape.queue_repaint();
        this._systemDetailKey = '';
        this._mediaDetailKey = '';
        this._renderDetails();
        if (this._page === 'clipboard' && !this._expanded) this.setExpanded(true, true);
        if (this._expanded) {
            this._details.opacity = 0;
            this._details.show();
            this._details.ease({ opacity: 255, duration: 170, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
            this._resizeForState(true, false);
        } else {
            this._details.opacity = 255;
            this._details.hide();
            this._fitCompactSize(false);
        }
        if (this._calendarPanel)
            this._calendarPanel.setVisible(this._expanded && this._page === 'clock');
        this._updateOverflowAndFades();
    }

    updatePage(pageId, data) {
        this._pageData[pageId] = data || {};
        if (pageId === 'media') {
            this._loadMediaArtwork(this._pageData.media.artUrl || '');
        }
        if (pageId === 'monitor' && this._monitorPanel)
            this._monitorPanel.setData(this._pageData.monitor);
        if (this._page !== pageId) return;

        if (this._expanded && !this._monitorResizeSource) {
            this._monitorResizeSource = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
                this._monitorResizeSource = 0;
                if (!this._destroyed && this._expanded) this._resizeForState(true, false);
                return GLib.SOURCE_REMOVE;
            });
        }

        const compactChanged = this._updateCompactInfo();
        if (this._expanded && !this._sliderActive && !this._mediaSeekActive) {
            if (pageId === 'media') {
                const key = this._getMediaDetailKey(this._pageData.media);
                if (key !== this._mediaDetailKey) this._renderDetails();
                else this._updateMediaLiveState(this._pageData.media);
            } else if (pageId === 'system') {
                const key = this._getSystemDetailKey(this._pageData.system);
                if (key !== this._systemDetailKey) this._renderDetails();
                else this._updateSystemSliderValues(this._pageData.system);
            }
        } else if (!this._expanded && compactChanged) {
            this._fitCompactSize(false);
        }
        this._updateOverflowAndFades();
    }

    toggleExpandedFromKey() {
        this._noteInteraction();
        if (this._hideMode === 'visible') {
            this.setExpanded(true);
            return;
        }
        const expand = !this._expanded;
        this._pinned = expand;
        if (expand) this._cancelCollapse();
        this.setExpanded(expand);
    }

    setPosition(x, y) {
        const nextX = Math.round(x);
        const nextY = Math.round(y);
        if (this.x === nextX && this.y === nextY)
            return;
        this.set_position(nextX, nextY);
    }

    setGeometry(geometry) {
        this._geometry = normalizeGeometry(geometry);
        this._opacity = geometry.opaque || this._opacity;
        this._applyPresentationOptions(geometry);
        this.setExpanded(this._expanded, true);
    }

    _applyPresentationOptions(geometry) {
        if (!geometry) return;
        this._compactContentGap = clamp(Number(geometry.compactContentGap) || 7, 0, 24);
        this._mediaCharacterLimit = clamp(Number(geometry.mediaCharacterLimit) || 42, 12, 120);
        this._mediaSnakeProgress = Boolean(geometry.mediaSnakeProgress);
        const collapsedCornerRadius = Number(geometry.collapsedCornerRadius);
        const expandedCornerRadius = Number(geometry.expandedCornerRadius);
        this._collapsedCornerRadius = Number.isFinite(collapsedCornerRadius)
            ? clamp(collapsedCornerRadius, 0, 32)
            : CORNER_RADIUS;
        this._expandedCornerRadius = Number.isFinite(expandedCornerRadius)
            ? clamp(expandedCornerRadius, 0, 32)
            : CORNER_RADIUS;
        this._updateFallbackCornerRadius();
        if (this._compactInfo) this._compactInfo.spacing = this._compactContentGap;
        this._configureMediaSnakeSlider();
        this._mediaCompactKey = '';
        this._compactInfoKey = '';
        this._updateCompactInfo();
        if (this._shape) this._shape.queue_repaint();
        if (this._edgeFadeOverlay) this._edgeFadeOverlay.queue_repaint();
        this._queueMediaArtworkRepaint();
        if (this._expanded && this._page === 'media') this._renderDetails();
    }

    _configureMediaSnakeSlider() {
        if (!this._mediaSeekSlider) return;
        const actor = this._mediaSeekSlider.actor;
        if (this._mediaSnakeProgress) {
            actor.add_style_class_name('dynnamon-media-progress-snake');
            if (!actor._dynnamonSnakeDrawId)
                actor._dynnamonSnakeDrawId = actor.connect('repaint', area => this._drawMediaSnake(area));
            this._startMediaSnakeAnimation();
        } else {
            actor.remove_style_class_name('dynnamon-media-progress-snake');
            if (actor._dynnamonSnakeDrawId) {
                actor.disconnect(actor._dynnamonSnakeDrawId);
                actor._dynnamonSnakeDrawId = 0;
            }
            this._stopMediaSnakeAnimation();
        }
    }

    setOpacity(opaque) {
        this._opacity = opaque || { clock: false, system: false, media: false };
        this._shape.queue_repaint();
        this._updateOverflowAndFades();
    }

    setHideMode(hideMode) {
        this._hideMode = normalizeHideMode(hideMode);
        if (this._hideMode === 'visible') {
            this._cancelCollapse();
            this.setExpanded(true);
        } else if (this._expanded) {
            this._lastInteractionTime = GLib.get_monotonic_time();
            this._scheduleCollapse(IDLE_COLLAPSE_SECONDS);
        }
    }

    centerOnPrimaryMonitor() {
        this._centerOnPrimaryMonitor();
    }

    destroy() {
        if (this._destroyed) return;
        this._destroyed = true;
        const removeSource = (sourceId, label) => {
            if (!sourceId) return;
            try { GLib.source_remove(sourceId); } catch (error) {
                global.logError(`Dynnamon could not remove the ${label} callback: ${error.message}`);
            }
        };
        this._cancelCollapse();
        this._cancelIntelliHide();
        if (this._tickTimer) {
            removeSource(this._tickTimer, 'clock timer');
            this._tickTimer = 0;
        }
        if (this._sliderRefreshSource) {
            removeSource(this._sliderRefreshSource, 'slider refresh');
            this._sliderRefreshSource = 0;
        }
        if (this._monitorResizeSource) {
            removeSource(this._monitorResizeSource, 'monitor resize');
            this._monitorResizeSource = 0;
        }
        for (const sourceId of this._idleSources) {
            try { GLib.source_remove(sourceId); } catch (error) {
                // An idle callback may already have completed during shutdown.
            }
        }
        this._idleSources.clear();
        this._artLoadToken++;
        if (this._artCancellable) {
            try { this._artCancellable.cancel(); } catch (error) {
                global.logError(`Dynnamon could not cancel artwork loading: ${error.message}`);
            }
            this._artCancellable = null;
        }
        if (this._soupSession) {
            try { this._soupSession.abort(); } catch (error) {
                global.logError(`Dynnamon could not stop the artwork session: ${error.message}`);
            }
            this._soupSession = null;
        }
        this._systemSliders.clear();
        if (this._calendarPanel) {
            try { this._calendarPanel.destroy(); } catch (error) {
                global.logError(`Dynnamon could not destroy the calendar panel: ${error.stack || error.message}`);
            }
            this._calendarPanel = null;
        }
        if (this._timerPanel) {
            try {
                if (this._timerPanel.get_parent())
                    this._timerPanel.get_parent().remove_child(this._timerPanel);
                this._timerPanel.destroy();
            } catch (error) {
                global.logError(`Dynnamon could not destroy the timer panel: ${error.stack || error.message}`);
            }
            this._timerPanel = null;
        }
        if (this._monitorPanel) {
            try {
                if (this._monitorPanel.get_parent()) this._monitorPanel.get_parent().remove_child(this._monitorPanel);
                this._monitorPanel.destroy();
            } catch (error) {
                global.logError(`Dynnamon could not destroy the system monitor panel: ${error.stack || error.message}`);
            }
            this._monitorPanel = null;
        }
        if (this._clipboardPanel) {
            try { this._clipboardPanel.destroy(); } catch (error) {
                global.logError(`[Dynnamon] Could not destroy clipboard history: ${error.message}`);
            }
            this._clipboardPanel = null;
        }
        this._stopMediaSnakeAnimation();
        if (this._mediaSeekSlider && this._mediaSeekSlider.actor._dynnamonSnakeDrawId) {
            try { this._mediaSeekSlider.actor.disconnect(this._mediaSeekSlider.actor._dynnamonSnakeDrawId); }
            catch (error) {
                global.logError(`Dynnamon could not disconnect the media progress drawing callback: ${error.message}`);
            }
            this._mediaSeekSlider.actor._dynnamonSnakeDrawId = 0;
        }
        this._compactMediaLyricsToken++;
        this._compactMediaPreviewToken++;
        this._mediaLyricsToken++;
        this._mediaPreviewLyricsToken++;
        this._mediaSeekSlider = null;
        this._mediaCurrentTimeLabel = null;
        this._mediaTotalTimeLabel = null;
        this._mediaLyricsLabel = null;
        this._mediaLyricsPreviewLabel = null;
        this._mediaArtworkRegion = null;
        this._mediaArtworkCanvas = null;
        this._miniArtworkRegion = null;
        this._miniArtworkCanvas = null;
        this._miniArtworkIcon = null;
        this._mediaTitleLabel = null;
        this._mediaArtistLabel = null;
        this._mediaAction = () => {};
        this._systemAction = () => {};
        this._modeSwipeAction = () => {};
        this._expandedAction = () => {};
        this._positionChangedAction = () => {};
        this._timerPanelCreatedAction = () => {};
        this._mediaPixbuf = null;
        super.destroy();
    }

    setExpanded(expanded, immediate = false) {
        const next = this._page === 'clipboard' ? true : Boolean(expanded);
        const stateChanged = next !== this._expanded;
        if (stateChanged) Diagnostics.log(`Bubble ${next ? 'expanded' : 'collapsed'}.`);
        if (!next && this._hideMode === 'visible') return;
        if (!next) this._stopMediaSnakeAnimation();
        this._expanded = next;
        this._updateFallbackCornerRadius(next);
        // The notch path uses _expanded to select the radius; repaint immediately
        // so the shape changes in the same frame as the state transition.
        if (stateChanged && this._shape) this._shape.queue_repaint();
        if (stateChanged && this._edgeFadeOverlay && this._edgeFadeOverlay.visible)
            this._edgeFadeOverlay.queue_repaint();
        if (next) {
            if (stateChanged || !this._collapseTimer) {
                this._lastInteractionTime = GLib.get_monotonic_time();
                this._scheduleCollapse(IDLE_COLLAPSE_SECONDS);
            }
        } else {
            this._cancelCollapse();
        }
        if (!next && this._page === 'system') {
            this._pendingSessionAction = null;
            this._systemAction('bluetooth-stop-scan');
        }
        this._pageLabel.visible = next && Boolean(this._pageLabel.text);
        this._topRow.y_expand = !next;
        this._topRow.x_align = Clutter.ActorAlign.CENTER;
        this._topRow.visible = !(next && this._page === 'media');
        this._toggleMediaExpandedClass();
        if (next) {
            this.add_style_class_name('dynnamon-expanded');
            if (stateChanged) {
                this._systemDetailKey = '';
                this._mediaDetailKey = '';
                this._renderDetails();
            }
            if (stateChanged) this._details.opacity = this._page === 'media' ? 0 : 255;
            this._details.show();
            if (this._page === 'media' && stateChanged) {
                this._details.ease({ opacity: 255, duration: 240, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
            }
        } else {
            this.remove_style_class_name('dynnamon-expanded');
            this._details.hide();
        }

        this._shape.queue_repaint();
        this._resizeForState(next, immediate);
        if (this._calendarPanel)
            this._calendarPanel.setVisible(next && this._page === 'clock');
        this._updateOverflowAndFades();
        this._scheduleIntelliHide();
        if (stateChanged) {
            this._expandedAction(this, next);
        }
    }

    _onSecondTick() {
        this._updateClock();
        this._scheduleIntelliHide();
    }

    _scheduleIntelliHide() {
        if (this._hideMode !== 'intellihide' || !this._expanded || this.hover || this._pinned) {
            this._cancelIntelliHide();
            return;
        }
        if (this._intelliTimer) return;
        this._intelliTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
            this._intelliTimer = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            this._checkIntelliHide();
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelIntelliHide() {
        if (this._intelliTimer) {
            try { GLib.source_remove(this._intelliTimer); } catch (error) {
                global.logError(`Dynnamon could not cancel the intellihide timer: ${error.message}`);
            }
            this._intelliTimer = 0;
        }
    }

    _checkIntelliHide() {
        if (this._hideMode !== 'intellihide' || !this._expanded || this.hover || this._pinned) return;
        try {
            const actors = global.get_window_actors || (() => [])();
            const nx = this.x, ny = this.y;
            const nw = this.width, nh = this.height;
            if (nw < 1 || nh < 1) return;
            for (const actor of actors) {
                const win = actor.get_meta_window ? actor.get_meta_window() : null;
                if (!win) continue;
                let rect;
                try { rect = win.get_rect(); } catch (e) { continue; }
                if (!rect || rect.width < 1 || rect.height < 1) continue;
                if (rect.x < nx + nw && rect.x + rect.width > nx &&
                    rect.y < ny + nh && rect.y + rect.height > ny) {
                    this.setExpanded(false);
                    return;
                }
            }
        } catch (e) {
            // Intellihide window check is best effort.
        }
    }

    _resizeForState(expanded, immediate) {
        const monitor = Main.layoutManager.primaryMonitor;
        const maxWidth = monitor ? monitor.width : EXPANDED_WIDTH;
        let width;
        let height;
        const g = this._geometryForPage(this._page);
        if (expanded) {
            width = Math.min(g.expanded.width, maxWidth);
            height = Math.min(this._monitorContentHeight(width), monitor ? monitor.height : 900);
        } else {
            width = Math.min(this._desiredCompactWidth(), maxWidth);
            height = g.compact.height;
        }
        if (!immediate && this._lastResizeTarget &&
            this._lastResizeTarget.width === width && this._lastResizeTarget.height === height)
            return;
        this._lastResizeTarget = { width, height };
        this.remove_all_transitions();
        // Keep the fallback layer in sync with the target state before Clutter
        // starts interpolating the actor's size.
        this._updateFallbackCornerRadius(expanded);
        const animation = {
            width,
            height,
            duration: immediate ? 0 : expanded ? 220 : 180,
            mode: expanded ? Clutter.AnimationMode.EASE_OUT_CUBIC : Clutter.AnimationMode.EASE_IN_OUT_CUBIC,
            onComplete: () => {
                if (this._destroyed) return;
                this._shape.queue_repaint();
                this._centerOnPrimaryMonitor();
                this._updateOverflowAndFades();
            },
        };
        if (immediate) this.set_size(width, height);
        else this.ease(animation);
        this._centerOnPrimaryMonitor();
    }

    _monitorContentHeight(width) {
        let natural = 0;
        try {
            const [, preferred] = this._detailContent.get_preferred_height(Math.max(1, width - 28));
            natural = Number(preferred) || 0;
        } catch (e) {
            natural = 0;
        }
        return Math.max(220, Math.ceil(natural + 44));
    }

    _geometryForPage(page) {
        const def = { compact: { width: COLLAPSED_WIDTH, height: COLLAPSED_HEIGHT }, expanded: { width: EXPANDED_WIDTH, height: EXPANDED_HEIGHT } };
        if (!this._geometry || !this._geometry.compact || !this._geometry.expanded) return def;
        const compact = this._geometry.compact[page] || {};
        const expanded = this._geometry.expanded[page] || {};
        return {
            compact: {
                width: Number.isFinite(compact.width) ? compact.width : def.compact.width,
                height: Number.isFinite(compact.height) ? compact.height : def.compact.height,
            },
            expanded: {
                width: Number.isFinite(expanded.width) ? expanded.width : def.expanded.width,
                height: Number.isFinite(expanded.height) ? expanded.height : def.expanded.height,
            },
        };
    }

    _desiredCompactWidth() {
        const [minimum, natural] = this._topRow.get_preferred_width(-1);
        const contentWidth = Math.max(minimum, natural) + 18;
        const monitor = Main.layoutManager.primaryMonitor;
        const maxCompact = monitor ? Math.min(Math.round(monitor.width * 0.45), 360) : 340;
        const g = this._geometryForPage(this._page);
        let cap = maxCompact;
        if (this._page === 'media') cap = Math.min(cap, g.expanded.width);
        return Math.min(cap, Math.max(g.compact.width, contentWidth));
    }

    _fitCompactSize(immediate) {
        if (!this._expanded && this._topRow) this._resizeForState(false, immediate);
    }

    _toggleMediaExpandedClass() {
        if (this._expanded && this._page === 'media') this.add_style_class_name('dynnamon-media-expanded');
        else this.remove_style_class_name('dynnamon-media-expanded');
    }

    _centerOnPrimaryMonitor() {
        if (this._managedPosition) return;
        const monitor = Main.layoutManager.primaryMonitor;
        if (!monitor) return;
        const x = monitor.x + Math.round((monitor.width - this.width) / 2);
        this.set_position(x, monitor.y);
    }

    _noteInteraction() {
        if (!this._expanded || this._hideMode === 'visible') return;
        this._lastInteractionTime = GLib.get_monotonic_time();
        if (!this._collapseTimer)
            this._scheduleCollapse(IDLE_COLLAPSE_SECONDS);
    }

    _scheduleCollapse(seconds = IDLE_COLLAPSE_SECONDS) {
        if (this._hideMode === 'visible' || !this._expanded) return;
        this._cancelCollapse();
        this._collapseTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, seconds, () => {
            this._collapseTimer = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            const idleTime = GLib.get_monotonic_time() - this._lastInteractionTime;
            const idleLimit = IDLE_COLLAPSE_SECONDS * GLib.USEC_PER_SEC;
            if (this._expanded && this._hideMode !== 'visible' && idleTime < idleLimit) {
                const remainingSeconds = Math.max(1, Math.ceil((idleLimit - idleTime) / GLib.USEC_PER_SEC));
                this._scheduleCollapse(remainingSeconds);
                return GLib.SOURCE_REMOVE;
            }
            if (this._expanded && this._hideMode !== 'visible') {
                this._pinned = false;
                this.setExpanded(false);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _cancelCollapse() {
        if (this._collapseTimer) {
            try { GLib.source_remove(this._collapseTimer); } catch (error) {
                global.logError(`Dynnamon could not cancel the collapse timer: ${error.message}`);
            }
            this._collapseTimer = 0;
        }
    }

    _updateClock() {
        const now = GLib.DateTime.new_now_local();
        if (!this._expanded && this._page === 'clock') {
            this._clockLabel.text = now.format('%I:%M %p').toUpperCase();
            this._clockLabel.show();
        } else {
            this._clockLabel.text = this._page === 'clock' ? now.format('%I:%M %p').toUpperCase() : '';
            this._clockLabel.visible = this._page === 'clock';
        }
        const date = formatEnglishDate(now);
        const previous = this._pageData.clock && this._pageData.clock.date;
        this._pageData.clock = { date };
        if (date !== previous && this._page === 'clock' && this._expanded) this._renderDetails();
    }

    // Compact status content and overflow handling
    _updateCompactInfo() {
        const data = this._pageData[this._page] || {};
        let renderKey;
        if (this._page === 'media') {
            const activeLyric = String(data.lyricLine || data.lyrics || '').trim();
            renderKey = JSON.stringify([
                Boolean(data.available),
                data.title || '',
                data.artist || '',
                activeLyric,
                String(data.nextLyricLine || '').trim(),
                data.playing === false,
                Boolean(this._mediaPixbuf),
            ]);
            if (renderKey === this._mediaCompactKey)
                return false;
            this._mediaCompactKey = renderKey;

            const trackKey = `${data.title || ''}\u0000${data.artist || ''}`;
            const sameTrack = trackKey === this._mediaTrackKey;
            const canUpdateLyricsInPlace = sameTrack &&
                this._compactMediaStack &&
                this._compactMediaStack.get_parent() === this._compactInfo &&
                this._compactMediaCurrentLabel &&
                this._compactMediaPreviewLabel &&
                this._compactArtworkHasPixbuf === Boolean(this._mediaPixbuf);
            if (canUpdateLyricsInPlace) {
                const preview = data.playing === false ? '' : String(data.nextLyricLine || '').trim();
                const compactText = this._compactMediaText(data);
                this._animateCompactMediaLabel(this._compactMediaCurrentLabel, compactText, false);
                this._animateCompactMediaLabel(this._compactMediaPreviewLabel, preview, true);
                return true;
            }
        } else if (this._page === 'timer') {
            renderKey = JSON.stringify(['timer', this._timerPanel?.getSummaryText() || 'Timer']);
        } else if (this._page === 'monitor') {
            renderKey = JSON.stringify([this._page, Math.round(data.cpu || 0), Math.round(data.memory || 0)]);
        } else {
            if (this._page === 'system') {
                renderKey = JSON.stringify([
                    this._page,
                    this._volumeIcon(data),
                    this._batteryIcon(data),
                    this._batteryDescription(data),
                    this._wifiIcon(data),
                    Boolean(data.wifiEnabled),
                    data.bluetoothAvailable !== false,
                    Boolean(data.bluetoothEnabled),
                    (data.notificationHistory || []).map(item =>
                        `${item.receivedAt}:${item.app}:${item.title}`
                    ),
                    (data.xappIcons || []).map(xapp => [xapp.id, xapp.iconName, xapp.tooltip, xapp.name]),
                ]);
            } else {
                renderKey = JSON.stringify([this._page]);
            }
        }
        if (this._page !== 'media') {
            if (renderKey === this._compactInfoKey) return false;
            this._compactInfoKey = renderKey;
        }
        this._compactInfo.visible = this._page !== 'clock';
        this._compactInfo.x_align = this._page === 'media'
            ? Clutter.ActorAlign.START
            : Clutter.ActorAlign.CENTER;
        if (this._page === 'media')
            this._compactInfo.add_style_class_name('dynnamon-compact-media');
        else
            this._compactInfo.remove_style_class_name('dynnamon-compact-media');
        if (this._page !== 'media') this._compactInfo.remove_clip();

        if (this._page === 'media') {
            this._clearCompactInfoChildren();
            this._compactInfo.add_child(this._createMiniArtworkRegion());
            const lyricStack = new St.BoxLayout({ vertical: true, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-compact-lyrics' });
            const trackKey = `${data.title || ''}\u0000${data.artist || ''}`;
            const changedTrack = trackKey !== this._mediaTrackKey;
            if (changedTrack) {
                this._mediaTrackKey = trackKey;
            }
            const preview = data.playing === false ? '' : String(data.nextLyricLine || '').trim();
            const compactText = this._compactMediaText(data);
            const now = new St.Label({ text: compactText, x_expand: true, style_class: 'dynnamon-compact-lyric-current' });
            now.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            lyricStack.add_child(now);
            const next = new St.Label({ text: preview, x_expand: true, style_class: 'dynnamon-compact-lyric-preview' });
            next.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            next.visible = Boolean(preview);
            lyricStack.add_child(next);
            this._compactInfo.add_child(lyricStack);
            this._compactMediaStack = lyricStack;
            this._compactMediaCurrentLabel = now;
            this._compactMediaPreviewLabel = next;
            this._compactArtworkHasPixbuf = Boolean(this._mediaPixbuf);
        } else if (this._page === 'system') {
            this._clearCompactInfoChildren();

            this._compactInfo.add_child(this._compactIcon(this._volumeIcon(data), 'Volume'));
            this._compactInfo.add_child(this._compactIcon(this._batteryIcon(data), this._batteryDescription(data)));
            this._compactInfo.add_child(this._compactIcon(this._wifiIcon(data), data.wifiEnabled ? 'Wi-Fi on' : 'Wi-Fi off'));
            if (data.bluetoothAvailable !== false) {
                this._compactInfo.add_child(this._compactIcon(
                    data.bluetoothEnabled ? 'bluetooth-active-symbolic' : 'bluetooth-disabled-symbolic',
                    data.bluetoothEnabled ? 'Bluetooth on' : 'Bluetooth off'
                ));
            }
            for (const xapp of data.xappIcons || []) {
                this._compactInfo.add_child(this._createXAppIconButton(xapp, 14));
            }
        } else if (this._page === 'timer') {
            this._clearCompactInfoChildren();
            this._compactInfo.add_child(this._compactIcon('appointment-new-symbolic', 'Timer'));
            this._compactInfo.add_child(this._compactText(
                this._timerPanel ? this._timerPanel.getSummaryText() : 'Timer'
            ));
        } else if (this._page === 'monitor') {
            this._clearCompactInfoChildren();
            this._compactInfo.add_child(this._compactIcon('utilities-system-monitor-symbolic', 'System Monitor'));
            this._compactInfo.add_child(this._compactText(`CPU ${Math.round(data.cpu || 0)}% · RAM ${Math.round(data.memory || 0)}%`));
        } else {
            this._clearCompactInfoChildren();
        }
        return true;
    }

    _compactMediaText(data) {
        const titleAndArtist = `${data.title || ''}${data.artist ? ` · ${data.artist}` : ''}`;
        const lyrics = String(data.lyricLine || data.lyrics || '').trim();
        let text = data.playing === false
            ? titleAndArtist || '♪'
            : lyrics || titleAndArtist || '♪';
        if (text.length > this._mediaCharacterLimit) {
            text = `${text.slice(0, this._mediaCharacterLimit - 1).replace(/\s+$/, '')}…`;
        }
        return text;
    }

    _animateCompactMediaLabel(label, text, isPreview) {
        if (label.text === text) return;
        const tokenName = isPreview ? '_compactMediaPreviewToken' : '_compactMediaLyricsToken';
        const token = ++this[tokenName];
        label.remove_all_transitions();
        label.ease({
            translation_y: -18,
            opacity: 0,
            duration: 120,
            mode: Clutter.AnimationMode.EASE_IN_CUBIC,
            onComplete: () => {
                if (this._destroyed || token !== this[tokenName] || !label.get_parent()) return;
                label.text = text;
                label.visible = !isPreview || Boolean(text);
                label.translation_y = 18;
                label.ease({
                    translation_y: 0,
                    opacity: 255,
                    duration: 210,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            },
        });
    }

    _clearCompactInfoChildren() {
        this._miniArtworkRegion = null;
        this._miniArtworkCanvas = null;
        this._miniArtworkIcon = null;
        for (const child of this._compactInfo.get_children()) {
            this._compactInfo.remove_child(child);
            child.destroy();
        }
    }

    _compactIcon(iconName, tooltip) {
        const icon = new St.Icon({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14,
            style_class: 'dynnamon-mini-icon',
        });
        icon.accessible_name = tooltip;
        return icon;
    }

    _compactText(text) {
        const label = new St.Label({
            text: String(text || ''),
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-compact-mode-label',
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        return label;
    }

    _createXAppIconButton(xapp, size = 14) {
        const iconHolder = new St.Bin({ style_class: 'dynnamon-xapp-icon-bin' });
        const iconName = String(xapp.iconName || '');
        const isSymbolic = iconName.includes('symbolic');
        const iconType = isSymbolic ? St.IconType.SYMBOLIC : St.IconType.FULLCOLOR;

        if (iconName.includes('/')) {
            const file = /^[a-z][a-z0-9+.-]*:/i.test(iconName)
                ? Gio.File.new_for_uri(iconName)
                : Gio.File.new_for_path(iconName);
            const gicon = new Gio.FileIcon({ file });
            iconHolder.set_child(new St.Icon({
                gicon,
                icon_type: isSymbolic ? St.IconType.SYMBOLIC : St.IconType.FULLCOLOR,
                icon_size: size,
                style_class: 'dynnamon-mini-icon',
            }));
        } else {
            iconHolder.set_child(new St.Icon({
                icon_name: iconName,
                icon_type: iconType,
                icon_size: size,
                style_class: 'dynnamon-mini-icon',
            }));
        }

        const button = new St.Button({
            child: iconHolder,
            can_focus: true,
            style_class: 'dynnamon-xapp-button',
        });
        const tooltip = xapp.tooltip || xapp.name || 'Application';
        button._dynnamonTooltip = new Tooltips.Tooltip(button, tooltip);
        button.connect('button-press-event', (actor, event) => {
            const [x, y] = button.get_transformed_position();
            this._systemAction('xapp-activate', {
                button: event.get_button(),
                x: Math.round(x / global.ui_scale),
                y: Math.round((y + button.height) / global.ui_scale),
                time: event.get_time(),
            }, xapp.id);
            return Clutter.EVENT_STOP;
        });
        return button;
    }

    _updateOverflowAndFades() {
        if (!this._edgeFadeOverlay) return;
        if (this._isOpaque(this._page)) {
            this._edgeFadeOverlay.hide();
            this._compactOverflow = false;
            this._edgeFadeKey = '';
            return;
        }
        let overflow = false;
        if (!this._expanded && this._compactInfo && this._compactInfo.visible) {
            const viewportWidth = Math.max(1, this._compactInfo.width);
            const [, naturalWidth] = this._compactInfo.get_preferred_width(-1);
            overflow = naturalWidth > viewportWidth + 1;
            if (overflow || this._page === 'media') {
                this._compactInfo.set_clip(0, 0, viewportWidth, Math.max(1, this._compactInfo.height));
            } else {
                this._compactInfo.remove_clip();
            }
        }
        this._compactOverflow = overflow;
        const showFades = this._page === 'media' || overflow;
        const fadeKey = JSON.stringify([
            this._page, this._expanded, this.width, this.height, overflow,
            Boolean(this._mediaPixbuf),
        ]);
        if (showFades) {
            this._edgeFadeOverlay.show();
            if (fadeKey !== this._edgeFadeKey) this._edgeFadeOverlay.queue_repaint();
            this._edgeFadeKey = fadeKey;
        } else {
            this._edgeFadeOverlay.hide();
            this._edgeFadeKey = '';
        }
    }

    _wifiIcon(data) {
        if (!data.wifiEnabled) return 'network-wireless-offline-symbolic';
        const strength = Number(data.wifiStrength);
        if (!Number.isFinite(strength)) return 'network-wireless-signal-none-symbolic';
        if (strength > 80) return 'network-wireless-signal-excellent-symbolic';
        if (strength > 55) return 'network-wireless-signal-good-symbolic';
        if (strength > 30) return 'network-wireless-signal-ok-symbolic';
        if (strength > 5) return 'network-wireless-signal-weak-symbolic';
        return 'network-wireless-signal-none-symbolic';
    }

    _isOpaque(page) {
        return Boolean(this._opacity && this._opacity[page]);
    }

    _drawSafely(name, draw, ...args) {
        try { draw.apply(this, args); } catch (error) {
            if (this._loggedDrawingErrors.has(name)) return;
            this._loggedDrawingErrors.add(name);
            Diagnostics.error(`${name} drawing failed`, error);
        }
    }

    // Expanded page content
    _renderDetails() {
        if (this._destroyed || !this._details) return;
        this._stopMediaSnakeAnimation();
        if (this._mediaSeekSlider && this._mediaSeekSlider.actor._dynnamonSnakeDrawId) {
            try { this._mediaSeekSlider.actor.disconnect(this._mediaSeekSlider.actor._dynnamonSnakeDrawId); }
            catch (error) { /* The old slider may already have been destroyed. */ }
            this._mediaSeekSlider.actor._dynnamonSnakeDrawId = 0;
        }
        this._mediaSeekSlider = null;
        this._mediaCurrentTimeLabel = null;
        this._mediaTotalTimeLabel = null;
        this._mediaLyricsLabel = null;
        this._mediaLyricsPreviewLabel = null;
        this._mediaArtworkRegion = null;
        this._mediaArtworkCanvas = null;
        this._miniArtworkRegion = null;
        this._miniArtworkCanvas = null;
        this._miniArtworkIcon = null;
        this._mediaTitleLabel = null;
        this._mediaArtistLabel = null;
        const vScrollAdj = this._details.vscroll ? this._details.vscroll.adjustment : null;
        const previousScroll = vScrollAdj ? vScrollAdj.value : 0;

        if (this._page !== 'media') this._mediaDetailKey = '';
        if (this._page !== 'system') this._systemDetailKey = '';
        this._systemSliders.clear();

        for (const child of this._detailContent.get_children()) {
            if (child === this._calendarRow || child === this._timerPanel || child === this._monitorPanel || child === this._clipboardPanel) {
                this._detailContent.remove_child(child);
            } else {
                child.destroy();
            }
        }
        const data = this._pageData[this._page] || {};
        try {
            if (this._page === 'clock') this._renderClock(data);
            else if (this._page === 'system') this._renderSystem(data);
            else if (this._page === 'media') this._renderMedia(data);
            else if (this._page === 'timer') this._renderTimer();
            else if (this._page === 'monitor') this._renderMonitor(data);
            else if (this._page === 'clipboard') this._renderClipboard();
        } catch (error) {
            global.logError(`[Dynnamon] Could not render ${this._page} page: ${error.message || error}\n${error.stack || ''}`);
            for (const child of this._detailContent.get_children()) {
                if (child === this._calendarRow || child === this._timerPanel || child === this._monitorPanel || child === this._clipboardPanel) {
                    this._detailContent.remove_child(child);
                } else {
                    child.destroy();
                }
            }
            this._addLabel('Could not load this panel. Check Looking Glass for details.', 'dynnamon-agenda-empty');
        }

        if (vScrollAdj && previousScroll > 0 && this._page === 'system') {
            let sourceId = 0;
            sourceId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._idleSources.delete(sourceId);
                if (this._destroyed) return GLib.SOURCE_REMOVE;
                if (this._details && this._details.vscroll) {
                    const adj = this._details.vscroll.adjustment;
                    adj.value = Math.min(previousScroll, Math.max(0, adj.upper - adj.page_size));
                }
                return GLib.SOURCE_REMOVE;
            });
            this._idleSources.add(sourceId);
        }
    }

    _renderClock(data) {
        if (!this._calendarPanel) {
            this._calendarPanel = new CalendarModule.NativeCalendarPanelClass(() => {
                if (this._calendarPanel && this._page === 'clock' && this._expanded)
                    this._renderDetails();
            });
        }
        this._calendarPanel.setVisible(this._expanded && this._page === 'clock');
        this._addLabel(this._calendarPanel.selectedDateText || data.date || '', 'dynnamon-detail-title');
        if (!this._calendarRow) {
            this._calendarRow = new St.BoxLayout({ vertical: false, x_expand: true, y_expand: true, style_class: 'dynnamon-calendar-row' });
            this._calendarRow.add_child(this._calendarPanel.actor);
            this._calendarRow.add_child(this._calendarPanel.eventsActor);
        }
        this._detailContent.add_child(this._calendarRow);
    }

    _renderTimer() {
        if (!this._timerPanel) {
            this._timerPanel = new TimerBubbleModule.TimerBubbleClass();
            this._configureTimerPanel();
            this._timerPanelCreatedAction(this._timerPanel);
        }
        if (this._timerDurations) this._timerPanel.setDurations(this._timerDurations);
        this._detailContent.add_child(this._timerPanel);
    }

    setTimerDurations(durations) {
        this._timerDurations = durations;
        if (this._timerPanel && durations) this._timerPanel.setDurations(durations);
    }

    setTimerPanel(panel) {
        if (this._timerPanel === panel)
            return;
        this._timerPanel = panel;
        if (panel)
            this._configureTimerPanel();
    }

    takeTimerPanel() {
        const panel = this._timerPanel;
        if (panel && panel.get_parent())
            panel.get_parent().remove_child(panel);
        this._timerPanel = null;
        return panel;
    }

    _configureTimerPanel() {
        this._timerPanel.x_expand = true;
        this._timerPanel.setStateChangedHandler(() => {
            if (this._page === 'timer' && !this._expanded && this._updateCompactInfo())
                this._fitCompactSize(false);
        });
    }

    _renderMonitor(data) {
        if (!this._monitorPanel) {
            this._monitorPanel = new SystemMonitorModule.SystemMonitorPanelClass();
            this._monitorPanel.x_expand = true;
        }
        this._monitorPanel.setData(data);
        this._detailContent.add_child(this._monitorPanel);
    }

    _renderClipboard() {
        if (!this._clipboardPanel)
            this._clipboardPanel = new ClipboardHistoryModule.ClipboardHistoryPanel();
        this._detailContent.add_child(this._clipboardPanel);
    }

    setClipboardPanel(panel) { this._clipboardPanel = panel; }

    takeClipboardPanel() {
        const panel = this._clipboardPanel;
        if (panel && panel.get_parent()) panel.get_parent().remove_child(panel);
        this._clipboardPanel = null;
        return panel;
    }

    _getSystemDetailKey(data) {
        return JSON.stringify([
            data.userName || '',
            Boolean(data.canSwitchUser),
            data.battery || '',
            data.powerProfile || '',
            Boolean(data.wifiAvailable),
            Boolean(data.wifiEnabled),
            data.wifiSsid || '',
            (data.wifiNetworks || []).map(n => `${n.path}:${Math.round(n.strength)}:${n.active}`),
            Boolean(data.bluetoothAvailable),
            Boolean(data.bluetoothEnabled),
            (data.bluetoothDevices || []).map(d => `${d.path}:${d.name}:${d.connected}:${d.paired}`),
            Boolean(data.nightLightAvailable),
            Boolean(data.nightLightEnabled),
            Boolean(data.brightnessAvailable),
            data.volume !== null && data.volume !== undefined,
            Boolean(data.volumeMuted),
            (data.appVolumes || []).map(a => `${a.id}:${a.name}`),
            (data.xappIcons || []).map(x => `${x.id}:${x.iconName}:${x.tooltip}`),
            this._systemSections,
            this._pendingSessionAction,
        ]);
    }

    _updateSystemSliderValues(data) {
        this._setSliderDisplay('volume', data.volume);
        this._setSliderDisplay('brightness', data.brightness);
        if (data.nightLightAvailable) {
            const temp = Number(data.nightLightTemperature || 2700);
            this._setSliderDisplay('night-light-temperature', (temp - 1000) / 5500);
        }
        for (const app of (data.appVolumes || []).slice(0, 3)) {
            this._setSliderDisplay(`app:${app.id}`, app.value);
        }
    }

    _setSliderDisplay(key, rawValue) {
        const entry = this._systemSliders.get(key);
        if (!entry || rawValue === null || rawValue === undefined) return;
        const clamped = clamp(Number(rawValue) || 0, 0, 1);
        entry.slider.setValue(clamped);
        if (entry.valueLabel) {
            if (key === 'night-light-temperature') {
                const k = Math.round(1000 + clamped * 5500);
                entry.valueLabel.text = `${k}K`;
            } else {
                entry.valueLabel.text = `${Math.round(clamped * 100)}%`;
            }
        }
    }

    _renderSystem(data) {
        this._systemDetailKey = this._getSystemDetailKey(data);
        const columns = new St.BoxLayout({ vertical: false, x_expand: true, y_expand: true, style_class: 'dynnamon-status-columns' });
        const leftColumn = new St.BoxLayout({ vertical: true, x_expand: true, y_expand: true, style_class: 'dynnamon-status-column' });
        const rightColumn = new St.BoxLayout({ vertical: false, x_expand: true, y_expand: true, style_class: 'dynnamon-status-column dynnamon-status-right' });
        this._detailContent.add_child(columns);
        columns.add_child(leftColumn);
        columns.add_child(rightColumn);

        // User + Battery + Session Header (Logout & Switch User only)
        const header = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-user-row' });
        const userLeft = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-user-info' });
        userLeft.add_child(new St.Icon({ icon_name: 'avatar-default-symbolic', icon_type: St.IconType.SYMBOLIC, icon_size: 16, style_class: 'dynnamon-user-icon' }));
        const userText = new St.BoxLayout({ vertical: true, y_align: St.Align.MIDDLE });
        this._addLabel(data.userName || 'User', 'dynnamon-user-name', userText);
        if (Number.isFinite(Number(data.batteryPercent))) {
            const batRow = new St.BoxLayout({ vertical: false, y_align: St.Align.MIDDLE, style_class: 'dynnamon-battery-inline' });
            batRow.add_child(new St.Icon({ icon_name: this._batteryIcon(data), icon_type: St.IconType.SYMBOLIC, icon_size: 11, style_class: 'dynnamon-mini-icon' }));
            this._addLabel(this._batteryDescription(data), 'dynnamon-secondary-text', batRow);
            userText.add_child(batRow);
        }
        userLeft.add_child(userText);
        header.add_child(userLeft);

        const sessionActions = new St.BoxLayout({ vertical: false, y_align: St.Align.MIDDLE, style_class: 'dynnamon-session-actions' });
        if (data.canSwitchUser !== false) {
            sessionActions.add_child(this._sessionButton('Switch user', 'system-switch-user-symbolic', 'switch-user'));
        }
        sessionActions.add_child(this._sessionButton('Log out', 'system-log-out-symbolic', 'logout'));
        header.add_child(sessionActions);
        leftColumn.add_child(header);

        const xappIcons = data.xappIcons || [];
        if (xappIcons.length) {
            const xappRow = new St.BoxLayout({
                vertical: false,
                x_expand: true,
                y_align: St.Align.MIDDLE,
                style_class: 'dynnamon-xapp-row',
            });
            this._addLabel('XApps', 'dynnamon-secondary-text', xappRow);
            for (const xapp of xappIcons)
                xappRow.add_child(this._createXAppIconButton(xapp, 15));
            leftColumn.add_child(xappRow);
        }

        // Session confirmation prompt
        if (this._pendingSessionAction) {
            const confirmCard = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-confirm-box' });
            const promptText = this._pendingSessionAction === 'logout'
                ? 'Are you sure you want to log out?'
                : 'Are you sure you want to switch users?';
            const promptLabel = this._addLabel(promptText, 'dynnamon-confirm-label', confirmCard);
            promptLabel.x_expand = true;

            const cancelBtn = new St.Button({ label: 'No', can_focus: true, style_class: 'dynnamon-confirm-cancel' });
            cancelBtn.connect('clicked', () => {
                this._pendingSessionAction = null;
                this._renderDetails();
            });
            const okBtn = new St.Button({ label: 'Yes', can_focus: true, style_class: 'dynnamon-confirm-accept' });
            okBtn.connect('clicked', () => {
                const action = this._pendingSessionAction;
                this._pendingSessionAction = null;
                this._systemAction(action);
                this._renderDetails();
            });
            confirmCard.add_child(cancelBtn);
            confirmCard.add_child(okBtn);
            leftColumn.add_child(confirmCard);
        }

        // Keep the three device toggles in one clear vertical column.
        const quickGrid = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-toggle-grid' });
        quickGrid.add_child(this._quickToggleCard(
            this._wifiIcon(data),
            'Wi-Fi',
            'wifi',
            Boolean(data.wifiEnabled),
            Boolean(data.wifiAvailable),
            'wifi'
        ));
        quickGrid.add_child(this._quickToggleCard(
            data.bluetoothEnabled ? 'bluetooth-active-symbolic' : 'bluetooth-disabled-symbolic',
            'Bluetooth',
            'bluetooth',
            Boolean(data.bluetoothEnabled),
            Boolean(data.bluetoothAvailable),
            'bluetooth'
        ));
        quickGrid.add_child(this._quickToggleCard(
            'night-light-symbolic',
            'Night Light',
            'night-light',
            Boolean(data.nightLightEnabled),
            Boolean(data.nightLightAvailable),
            'nightLight'
        ));
        leftColumn.add_child(quickGrid);

        // Expandable Wi-Fi networks list
        if (this._systemSections.wifi) {
            const wifiBox = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-system-section' });
            const wifiHeader = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE });
            const wifiSubtitle = this._addLabel(
                data.wifiSsid ? `Connected: ${data.wifiSsid}` : 'Available Wi-Fi networks',
                'dynnamon-secondary-text',
                wifiHeader
            );
            wifiSubtitle.x_expand = true;
            const scanBtn = new St.Button({ label: 'Refresh', can_focus: true, style_class: 'dynnamon-mini-action' });
            scanBtn.connect('clicked', () => this._systemAction('wifi-scan'));
            wifiHeader.add_child(scanBtn);
            wifiBox.add_child(wifiHeader);

            const networks = data.wifiNetworks || [];
            if (networks.length) {
                for (const network of networks) wifiBox.add_child(this._networkButton(network));
            } else {
                this._addLabel('Searching for networks…', 'dynnamon-secondary-text', wifiBox);
            }
            leftColumn.add_child(wifiBox);
        }

        // Expandable Bluetooth paired + nearby devices list
        if (this._systemSections.bluetooth) {
            const btBox = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-system-section' });
            const btHeader = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE });
            const btSubtitle = this._addLabel('Connected and nearby devices', 'dynnamon-secondary-text', btHeader);
            btSubtitle.x_expand = true;
            const scanBtn = new St.Button({ label: 'Scan', can_focus: true, style_class: 'dynnamon-mini-action' });
            scanBtn.connect('clicked', () => this._systemAction('bluetooth-scan'));
            btHeader.add_child(scanBtn);
            btBox.add_child(btHeader);

            const devices = data.bluetoothDevices || [];
            if (devices.length) {
                for (const device of devices) btBox.add_child(this._bluetoothDeviceButton(device));
            } else {
                this._addLabel('No devices found', 'dynnamon-secondary-text', btBox);
            }
            leftColumn.add_child(btBox);
        }

        // Expandable Night Light temperature slider
        if (this._systemSections.nightLight && data.nightLightAvailable) {
            const nlBox = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-system-section' });
            const temperature = Number(data.nightLightTemperature || 2700);
            this._addSlider('night-light-symbolic', 'Temperature', (temperature - 1000) / 5500, 'night-light-temperature', 'night-light-temperature', nlBox, `${Math.round(temperature)}K`);
            leftColumn.add_child(nlBox);
        }

        // Keep the two main sliders side-by-side to reduce expanded height.
        if (data.volume !== null && data.volume !== undefined) {
            this._addVerticalSlider(this._volumeIcon(data), data.volume, 'volume', rightColumn, () => this._systemAction('toggle-mute'));
        }
        if (data.brightnessAvailable && data.brightness !== null && data.brightness !== undefined) {
            this._addVerticalSlider('display-brightness-symbolic', data.brightness, 'brightness', rightColumn);
        }
        
        for (const app of (data.appVolumes || []).slice(0, 3)) {
            this._addSlider('audio-volume-low-symbolic', app.name || 'Application', app.value, 'app-volume', app.id, leftColumn, `${Math.round(app.value * 100)}%`);
        }

        const powerBox = new St.BoxLayout({ vertical: false, x_expand: true, style_class: 'dynnamon-power-options' });
        const options = [
            ['power-saver', 'Power Saver', 'battery-low-symbolic'],
            ['balanced', 'Balanced', 'preferences-system-symbolic'],
            ['performance', 'Performance', 'utilities-system-monitor-symbolic'],
        ];
        const supported = new Set((data.powerProfiles || []).map(item => item.profile));
        for (const [profileId, label, iconName] of options) {
            const content = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-power-option-content' });
            content.add_child(new St.Icon({ icon_name: iconName, icon_type: St.IconType.SYMBOLIC, icon_size: 12 }));
            content.add_child(new St.Label({ text: label, x_expand: true, y_align: St.Align.MIDDLE }));
            const button = new St.Button({
                child: content,
                x_expand: true,
                can_focus: supported.has(profileId),
                reactive: supported.has(profileId),
                style_class: `dynnamon-power-option${profileId === data.powerProfile ? ' dynnamon-power-option-active' : ''}`,
            });
            button.connect('clicked', () => this._systemAction('power-profile', profileId));
            powerBox.add_child(button);
        }
        leftColumn.add_child(powerBox);

    }

    _addVerticalSlider(iconName, initialValue, key, container, onIconClick = null) {
        const control = new St.BoxLayout({ vertical: true, x_expand: true, y_expand: false, style_class: 'dynnamon-vertical-control' });
        let value = clamp(Number(initialValue) || 0, 0, 1);
        let lastSent = -1;
        const bar = new St.DrawingArea({ width: 22, height: 132, x_expand: true, y_expand: false, reactive: true, can_focus: true });
        const setValue = next => {
            value = clamp(Number(next) || 0, 0, 1);
            bar.queue_repaint();
        };
        let dragging = false;
        bar.connect('repaint', area => {
            if (this._destroyed) return;
            const cr = area.get_context();
            try {
                const width = area.width, height = Math.max(1, area.height - 8);
                const trackWidth = 4, x = (width - trackWidth) / 2;
                cr.setSourceRGBA(1, 1, 1, 0.22);
                cr.rectangle(x, 0, trackWidth, height);
                cr.fill();
                const filledHeight = height * value;
                cr.setSourceRGBA(1, 1, 1, 0.92);
                cr.rectangle(x, height - filledHeight, trackWidth, filledHeight);
                cr.fill();
                cr.arc(width / 2, height - filledHeight, 6, 0, Math.PI * 2);
                cr.fill();
            } finally { cr.$dispose(); }
        });
        const updateFromEvent = event => {
            const [, stageY] = event.get_coords();
            const [, actorY] = bar.get_transformed_position();
            setValue(1 - clamp((stageY - actorY) / Math.max(1, bar.height - 8), 0, 1));
            if (Math.abs(value - lastSent) >= 0.01) {
                lastSent = value;
                this._systemAction(key, value);
            }
            return Clutter.EVENT_STOP;
        };
        bar.connect('button-press-event', (area, event) => { dragging = true; return updateFromEvent(event); });
        bar.connect('button-release-event', () => { dragging = false; return Clutter.EVENT_STOP; });
        bar.connect('motion-event', (area, event) => dragging ? updateFromEvent(event) : Clutter.EVENT_PROPAGATE);
        control.add_child(bar);
        control.add_child(new St.Widget({ height: 18, reactive: false }));
        const icon = new St.Icon({ icon_name: iconName, icon_type: St.IconType.SYMBOLIC, icon_size: 15, style_class: 'dynnamon-vertical-control-icon' });
        if (onIconClick) {
            const button = new St.Button({ child: icon, can_focus: true, style_class: 'dynnamon-icon-button' });
            button.connect('clicked', onIconClick);
            control.add_child(button);
        } else {
            control.add_child(icon);
        }
        container.add_child(control);
        this._systemSliders.set(key, { slider: { setValue }, valueLabel: null });
    }

    _quickToggleCard(iconName, label, action, enabled, available, sectionKey) {
        const card = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: St.Align.MIDDLE,
            style_class: `dynnamon-toggle-card${enabled && available ? ' dynnamon-toggle-on' : ''}`,
        });

        const toggleContent = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-toggle-content',
        });
        toggleContent.add_child(new St.Icon({
            icon_name: iconName,
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 13,
            style_class: 'dynnamon-control-icon',
        }));
        const text = new St.Label({ text: label, y_align: St.Align.MIDDLE, style_class: 'dynnamon-toggle-label' });
        text.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        toggleContent.add_child(text);

        const toggleBtn = new St.Button({
            child: toggleContent,
            x_expand: true,
            reactive: available,
            can_focus: available,
            style_class: 'dynnamon-toggle-main',
        });
        toggleBtn.connect('clicked', () => this._systemAction(action));
        card.add_child(toggleBtn);

        const isOpen = Boolean(this._systemSections[sectionKey]);
        const expandBtn = new St.Button({
            child: new St.Icon({
                icon_name: isOpen ? 'pan-up-symbolic' : 'pan-down-symbolic',
                icon_type: St.IconType.SYMBOLIC,
                icon_size: 11,
                style_class: 'dynnamon-control-icon',
            }),
            can_focus: true,
            style_class: `dynnamon-toggle-chevron${isOpen ? ' dynnamon-chevron-open' : ''}`,
        });
        expandBtn.connect('clicked', () => this._toggleSystemSection(sectionKey));
        card.add_child(expandBtn);
        return card;
    }

    _toggleSystemSection(section) {
        const opening = !this._systemSections[section];
        this._systemSections[section] = opening;
        if (section === 'wifi' && opening) this._systemAction('wifi-scan');
        if (section === 'bluetooth') {
            this._systemAction(opening ? 'bluetooth-scan' : 'bluetooth-stop-scan');
        }
        if (this._expanded && this._page === 'system') this._renderDetails();
    }

    _networkButton(network) {
        const content = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-list-button-content' });
        content.add_child(new St.Icon({
            icon_name: network.secure ? 'network-wireless-encrypted-symbolic' : this._wifiIcon({ wifiEnabled: true, wifiStrength: network.strength }),
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 13,
        }));
        const name = this._addLabel(network.name, 'dynnamon-list-label', content);
        name.x_expand = true;
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const badge = network.active ? `Connected · ${Math.round(network.strength)}%` : `${Math.round(network.strength)}%`;
        this._addLabel(badge, 'dynnamon-list-strength', content);
        const button = new St.Button({ child: content, can_focus: true, style_class: 'dynnamon-list-button' });
        button.connect('clicked', () => this._systemAction('wifi-connect', network.path));
        return button;
    }

    _bluetoothDeviceButton(device) {
        const content = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-list-button-content' });
        content.add_child(new St.Icon({
            icon_name: device.connected ? 'bluetooth-active-symbolic' : 'bluetooth-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 13,
        }));
        const name = this._addLabel(device.name, 'dynnamon-list-label', content);
        name.x_expand = true;
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        const statusText = device.connected ? 'Connected' : device.paired ? 'Paired' : 'Nearby';
        this._addLabel(statusText, 'dynnamon-list-strength', content);
        const button = new St.Button({ child: content, can_focus: true, style_class: 'dynnamon-list-button' });
        button.connect('clicked', () => this._systemAction('bluetooth-device', device.path));
        return button;
    }

    _sessionButton(label, iconName, action) {
        const content = new St.BoxLayout({ vertical: false, x_align: Clutter.ActorAlign.CENTER, y_align: St.Align.MIDDLE, style_class: 'dynnamon-session-content' });
        content.add_child(new St.Icon({ icon_name: iconName, icon_type: St.IconType.SYMBOLIC, icon_size: 12, style_class: 'dynnamon-control-icon' }));
        content.add_child(new St.Label({ text: label, y_align: St.Align.MIDDLE, style_class: 'dynnamon-session-label' }));
        const button = new St.Button({ child: content, can_focus: true, style_class: 'dynnamon-session-button' });
        button.connect('clicked', () => {
            this._pendingSessionAction = this._pendingSessionAction === action ? null : action;
            this._renderDetails();
        });
        return button;
    }

    _volumeIcon(data) {
        if (data.volumeMuted) return 'audio-volume-muted-symbolic';
        const volume = Number(data.volume);
        if (!Number.isFinite(volume) || volume <= 0.01) return 'audio-volume-muted-symbolic';
        if (volume <= 0.33) return 'audio-volume-low-symbolic';
        if (volume <= 0.66) return 'audio-volume-medium-symbolic';
        return 'audio-volume-high-symbolic';
    }

    _batteryIcon(data) {
        const percent = Number(data.batteryPercent);
        if (!Number.isFinite(percent)) return 'battery-missing-symbolic';
        const level = clamp(Math.round(percent / 10) * 10, 0, 100);
        const state = Number(data.batteryState);
        if (state === 1 || state === 5) return `battery-level-${level}-charging-symbolic`;
        if (state === 4 && level >= 90) return 'battery-level-100-charged-symbolic';
        return `battery-level-${level}-symbolic`;
    }

    _batteryDescription(data) {
        const percent = Number(data.batteryPercent);
        if (!Number.isFinite(percent)) return 'No battery';
        const state = Number(data.batteryState);
        const status = state === 1 || state === 5 ? 'charging' : state === 4 ? 'charged' : 'battery';
        return `${Math.round(percent)}% · ${status}`;
    }

    _createMiniArtworkRegion() {
        const container = new St.Widget({
            width: 18,
            height: 18,
            layout_manager: new Clutter.BinLayout(),
            style_class: 'dynnamon-mini-artwork',
            reactive: false,
        });
        const artworkCanvas = new St.DrawingArea({
            x_expand: true,
            y_expand: true,
            reactive: false,
        });
                artworkCanvas.connect('repaint', area => this._drawSafely('media artwork', this._drawMediaArtwork, area, false));
        artworkCanvas.connect('notify::allocation', () => artworkCanvas.queue_repaint());
        container.add_child(artworkCanvas);
        const placeholder = new St.Icon({
            icon_name: 'audio-x-generic-symbolic',
            icon_type: St.IconType.SYMBOLIC,
            icon_size: 14,
        });
        container.add_child(placeholder);
        placeholder.visible = !this._mediaPixbuf;
        this._miniArtworkRegion = container;
        this._miniArtworkCanvas = artworkCanvas;
        this._miniArtworkIcon = placeholder;
        container.connect('notify::allocation', () => {
            container.set_clip(0, 0, Math.max(1, container.width), Math.max(1, container.height));
            artworkCanvas.queue_repaint();
        });
        return container;
    }

    // Media controls and live playback updates
    _renderMedia(data) {
        this._stopMediaSnakeAnimation();
        this._mediaArtworkRegion = null;
        this._mediaArtworkCanvas = null;
        this._mediaLyricsToken++;
        this._mediaPreviewLyricsToken++;
        this._mediaDetailKey = this._getMediaDetailKey(data);
        this._mediaSeekSlider = null;
        this._mediaCurrentTimeLabel = null;
        this._mediaTotalTimeLabel = null;
        this._mediaLyricsLabel = null;
        this._mediaLyricsPreviewLabel = null;
        this._mediaTitleLabel = null;
        this._mediaArtistLabel = null;

        const panel = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style_class: 'dynnamon-media-overlay',
        });
        const mediaContent = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style_class: 'dynnamon-media-content',
        });
        panel.add_child(mediaContent);

        const artworkRegion = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
            x_expand: true,
            y_expand: true,
            reactive: false,
            can_focus: false,
            style_class: 'dynnamon-media-artwork-region',
        });
        const artworkCanvas = new St.DrawingArea({
            x_expand: true,
            y_expand: true,
            reactive: false,
            can_focus: false,
        });
        artworkCanvas.connect('repaint', area => this._drawSafely('compact media artwork', this._drawMediaArtwork, area, true));
        artworkCanvas.connect('notify::allocation', () => artworkCanvas.queue_repaint());
        artworkRegion.add_child(artworkCanvas);
        this._mediaArtworkCanvas = artworkCanvas;
        artworkRegion.connect('notify::allocation', () => {
            artworkRegion.set_clip(0, 0, Math.max(1, artworkRegion.width), Math.max(1, artworkRegion.height));
            artworkCanvas.queue_repaint();
        });
        this._mediaArtworkRegion = artworkRegion;

        const infoColumn = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style_class: 'dynnamon-media-info-column',
        });
        const infoContent = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style_class: 'dynnamon-media-info-content',
        });
        infoColumn.add_child(infoContent);

        const infoBox = new St.BoxLayout({ vertical: true, x_expand: true, style_class: 'dynnamon-media-meta' });
        this._mediaTitleLabel = new St.Label({
            text: data.available ? (data.title || 'Media') : 'Nothing playing',
            x_expand: true,
            style_class: 'dynnamon-media-title',
        });
        this._mediaTitleLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        infoBox.add_child(this._mediaTitleLabel);

        this._mediaArtistLabel = new St.Label({
            text: data.available ? (data.artist || '') : '',
            x_expand: true,
            style_class: 'dynnamon-media-artist',
        });
        this._mediaArtistLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._mediaArtistLabel.visible = Boolean(data.available && data.artist);
        infoBox.add_child(this._mediaArtistLabel);
        infoContent.add_child(infoBox);

        const lyricText = String(data.lyricLine || data.lyrics || '').trim();
        this._mediaLyricsLabel = new St.Label({
            text: lyricText,
            x_expand: true,
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-media-lyrics',
        });
        this._mediaLyricsLabel.clutter_text.line_wrap = false;
        this._mediaLyricsLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._mediaLyricsLabel.visible = Boolean(lyricText);

        const previewLyric = String(data.nextLyricLine || '').trim();
        this._mediaLyricsPreviewLabel = new St.Label({
            text: previewLyric,
            x_expand: true,
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-media-lyrics-preview',
        });
        this._mediaLyricsPreviewLabel.clutter_text.line_wrap = true;
        this._mediaLyricsPreviewLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        this._mediaLyricsPreviewLabel.visible = Boolean(previewLyric);
        infoContent.add_child(this._mediaLyricsLabel);
        infoContent.add_child(this._mediaLyricsPreviewLabel);

        artworkRegion.add_child(infoColumn);
        mediaContent.add_child(artworkRegion);

        // Timeline / Seek bar ABOVE transport controls
        const timeline = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: 'dynnamon-media-timeline' });
        const duration = Number(data.duration) || 0;
        const positionSec = Number(data.position) || 0;
        const ratio = duration > 0 ? clamp(positionSec / duration, 0, 1) : 0;

        this._mediaCurrentTimeLabel = new St.Label({
            text: this._formatMediaTime(positionSec),
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-media-time',
        });
        this._mediaTotalTimeLabel = new St.Label({
            text: this._formatMediaTime(duration),
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-media-time',
        });

        this._mediaSeekSlider = new Slider.Slider(ratio);
        this._mediaSeekSlider.actor.x_expand = true;
        this._mediaSeekSlider.actor.reactive = Boolean(data.canSeek && data.canControl);
        this._mediaSeekSlider.actor.can_focus = Boolean(data.canSeek && data.canControl);
        this._mediaSeekSlider.actor.add_style_class_name('dynnamon-media-progress');
        this._configureMediaSnakeSlider();
        this._mediaSeekSlider.connect('drag-begin', () => { this._mediaSeekActive = true; });
        this._mediaSeekSlider.connect('value-changed', () => {
            if (this._mediaSeekActive && duration > 0) {
                const previewSec = this._mediaSeekSlider.value * duration;
                if (this._mediaCurrentTimeLabel) {
                    this._mediaCurrentTimeLabel.text = this._formatMediaTime(previewSec);
                }
            }
        });
        this._mediaSeekSlider.connect('drag-end', () => {
            if (data.canSeek) this._mediaAction('seek', this._mediaSeekSlider.value);
            this._mediaSeekActive = false;
        });

        timeline.add_child(this._mediaCurrentTimeLabel);
        timeline.add_child(this._mediaSeekSlider.actor);
        timeline.add_child(this._mediaTotalTimeLabel);
        mediaContent.add_child(timeline);
        this._startMediaSnakeAnimation();

        // Transport controls BELOW seek bar
        const controls = new St.BoxLayout({
            vertical: false,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: St.Align.MIDDLE,
            style_class: 'dynnamon-media-controls',
        });
        controls.add_child(this._mediaButton('media-skip-backward-symbolic', 'previous', Boolean(data.available && data.canControl && data.canGoPrevious)));
        controls.add_child(this._mediaButton(
            data.playing ? 'media-playback-pause-symbolic' : 'media-playback-start-symbolic',
            'play-pause',
            Boolean(data.available && data.canControl && (data.playing ? data.canPause : data.canPlay))
        ));
        controls.add_child(this._mediaButton('media-skip-forward-symbolic', 'next', Boolean(data.available && data.canControl && data.canGoNext)));
        mediaContent.add_child(controls);

        this._detailContent.add_child(panel);
    }

    _startMediaSnakeAnimation() {
        if (!this._mediaSnakeProgress || !this._expanded || this._page !== 'media' ||
            !this._mediaSeekSlider || this._mediaSnakeAnimationSource)
            return;

        // 15 FPS is sufficient for this decorative progress effect and reduces
        // wakeups on low-power machines.
        this._mediaSnakeAnimationSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 66, () => {
            if (this._destroyed || !this._mediaSnakeProgress || !this._expanded || this._page !== 'media' || !this._mediaSeekSlider) {
                this._mediaSnakeAnimationSource = 0;
                return GLib.SOURCE_REMOVE;
            }
            this._mediaSeekSlider.actor.queue_repaint();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _stopMediaSnakeAnimation() {
        if (!this._mediaSnakeAnimationSource) return;
        try { GLib.source_remove(this._mediaSnakeAnimationSource); } catch (error) {
            global.logError(`Dynnamon could not stop the media progress animation: ${error.message}`);
        }
        this._mediaSnakeAnimationSource = 0;
    }

    _drawMediaSnake(area) {
        if (this._destroyed) return;
        const cr = area.get_context();
        try {
            const [width, height] = area.get_surface_size();
            if (!this._mediaSnakeProgress || !this._mediaSeekSlider || width < 1 || height < 1) return;

            const themeNode = area.get_theme_node();
            const handleRadius = themeNode.get_length('-slider-handle-radius');
            const trackWidth = Math.max(0, width - 2 * handleRadius);
            const value = clamp(this._mediaSeekSlider.value, 0, 1);
            const activeWidth = trackWidth * value;
            const snakeWidth = Math.min(42, activeWidth);
            if (snakeWidth < 2) return;

            const rtl = area.get_direction() === St.TextDirection.RTL;
            const progressStart = rtl ? width - handleRadius - activeWidth : handleRadius;
            const travel = Math.max(0, activeWidth - snakeWidth);
            const phase = (GLib.get_monotonic_time() % 1200000) / 1200000;
            const offset = rtl ? travel * (1 - phase) : travel * phase;
            const left = progressStart + offset;
            const centerY = height / 2;
            const halfHeight = Math.max(1, themeNode.get_length('-slider-height') / 2);

            const gradient = new Cairo.LinearGradient(left, centerY, left + snakeWidth, centerY);
            gradient.addColorStopRGBA(0, 0.72, 0.88, 1, 0.08);
            gradient.addColorStopRGBA(0.5, 0.9, 0.96, 1, 0.96);
            gradient.addColorStopRGBA(1, 0.72, 0.88, 1, 0.08);
            cr.setSource(gradient);
            cr.rectangle(left, centerY - halfHeight, snakeWidth, halfHeight * 2);
            cr.fill();

            const handleX = rtl ? width - handleRadius - trackWidth * value : handleRadius + trackWidth * value;
            Clutter.cairo_set_source_color(cr, themeNode.get_foreground_color());
            cr.arc(handleX, centerY, handleRadius, 0, Math.PI * 2);
            cr.fill();
        } finally {
            cr.$dispose();
        }
    }

    _updateMediaLiveState(data) {
        if (this._destroyed || !data) return;
        if (this._mediaSeekSlider && this._mediaCurrentTimeLabel && !this._mediaSeekActive) {
            const duration = Number(data.duration) || 0;
            const position = Number(data.position) || 0;
            const ratio = duration > 0 ? clamp(position / duration, 0, 1) : 0;
            this._mediaSeekSlider.setValue(ratio);
            this._mediaCurrentTimeLabel.text = this._formatMediaTime(position);
            if (this._mediaTotalTimeLabel) {
                this._mediaTotalTimeLabel.text = this._formatMediaTime(duration);
            }
        }
        if (this._mediaLyricsLabel) {
            const nextLyric = String(data.lyricLine || data.lyrics || '').trim();
            if (nextLyric !== this._mediaLyricsLabel.text) {
                const label = this._mediaLyricsLabel;
                const token = ++this._mediaLyricsToken;
                label.remove_all_transitions();
                label.ease({
                    translation_y: -24,
                    opacity: 0,
                    duration: 130,
                    mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                    onComplete: () => {
                        if (this._destroyed || token !== this._mediaLyricsToken || this._mediaLyricsLabel !== label)
                            return;
                        label.text = nextLyric;
                        label.visible = Boolean(nextLyric);
                        label.translation_y = 24;
                        label.ease({
                            translation_y: 0,
                            opacity: 255,
                            duration: 230,
                            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                    },
                });
            }
        }
        if (this._mediaLyricsPreviewLabel) {
            const previewLyric = String(data.nextLyricLine || '').trim();
            if (previewLyric !== this._mediaLyricsPreviewLabel.text) {
                const label = this._mediaLyricsPreviewLabel;
                const token = ++this._mediaPreviewLyricsToken;
                label.remove_all_transitions();
                label.ease({
                    translation_y: -18,
                    opacity: 0,
                    duration: 120,
                    mode: Clutter.AnimationMode.EASE_IN_CUBIC,
                    onComplete: () => {
                        if (this._destroyed || token !== this._mediaPreviewLyricsToken ||
                            this._mediaLyricsPreviewLabel !== label) return;
                        label.text = previewLyric;
                        label.visible = Boolean(previewLyric);
                        label.translation_y = 18;
                        label.ease({
                            translation_y: 0,
                            opacity: 255,
                            duration: 210,
                            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                        });
                    },
                });
            }
        }
    }

    _formatMediaTime(value) {
        const seconds = Math.max(0, Math.floor(Number(value) || 0));
        return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }

    _getMediaDetailKey(data) {
        return JSON.stringify([
            data.title || '',
            data.artist || '',
            data.artUrl || '',
            Boolean(data.playing),
            Boolean(data.available),
            Boolean(data.canControl),
            Boolean(data.canPlay),
            Boolean(data.canPause),
            Boolean(data.canGoNext),
            Boolean(data.canGoPrevious),
            Boolean(data.canSeek),
            Number(data.duration) || 0,
        ]);
    }

    _addSlider(iconName, labelText, value, action, sliderKey, container = this._detailContent, valueText = '', onIconClick = null, compact = false) {
        const row = new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE, style_class: compact ? 'dynnamon-control-row dynnamon-control-row-compact' : 'dynnamon-control-row' });
        const header = compact ? new St.BoxLayout({ vertical: false, x_expand: true, y_align: St.Align.MIDDLE }) : row;
        const icon = new St.Icon({ icon_name: iconName, icon_type: St.IconType.SYMBOLIC, icon_size: 14, style_class: 'dynnamon-control-icon' });
        if (onIconClick) {
            const iconBtn = new St.Button({ child: icon, can_focus: true, style_class: 'dynnamon-icon-button' });
            iconBtn.connect('clicked', onIconClick);
            header.add_child(iconBtn);
        } else {
            header.add_child(icon);
        }

        if (labelText) {
            const label = this._addLabel(labelText, 'dynnamon-control-label', header);
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        }

        const slider = new Slider.Slider(clamp(Number(value) || 0, 0, 1));
        slider.actor.x_expand = true;
        slider.actor.add_style_class_name('dynnamon-slider');
        const idArg = sliderKey && sliderKey !== action ? sliderKey : null;
        slider.connect('drag-begin', () => {
            this._sliderActive = true;
            if (this._sliderRefreshSource) {
                GLib.source_remove(this._sliderRefreshSource);
                this._sliderRefreshSource = 0;
            }
        });
        slider.connect('value-changed', () => {
            this._systemAction(action, slider.value, idArg);
            const entry = this._systemSliders.get(action === 'app-volume' ? `app:${idArg}` : sliderKey);
            if (entry && entry.valueLabel) {
                if (sliderKey === 'night-light-temperature') {
                    entry.valueLabel.text = `${Math.round(1000 + slider.value * 5500)}K`;
                } else {
                    entry.valueLabel.text = `${Math.round(slider.value * 100)}%`;
                }
            }
        });
        slider.connect('drag-end', () => {
            this._systemAction(action, slider.value, idArg);
            this._sliderActive = false;
            this._scheduleSliderRefresh();
        });
        if (compact) row.add_child(header);
        row.add_child(slider.actor);

        let valueLabel = null;
        if (valueText) {
            valueLabel = this._addLabel(valueText, 'dynnamon-slider-value', compact ? header : row);
        }
        const mapKey = action === 'app-volume' ? `app:${idArg}` : sliderKey;
        if (mapKey) {
            this._systemSliders.set(mapKey, { slider, valueLabel });
        }
        container.add_child(row);
    }

    _scheduleSliderRefresh() {
        if (this._sliderRefreshSource) GLib.source_remove(this._sliderRefreshSource);
        this._sliderRefreshSource = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 120, () => {
            this._sliderRefreshSource = 0;
            if (this._destroyed) return GLib.SOURCE_REMOVE;
            if (this._expanded && this._page === 'system') {
                const data = this._pageData.system || {};
                const key = this._getSystemDetailKey(data);
                if (key !== this._systemDetailKey) this._renderDetails();
                else this._updateSystemSliderValues(data);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    _mediaButton(iconName, action, available) {
        const icon = new St.Icon({ icon_name: iconName, icon_type: St.IconType.SYMBOLIC, icon_size: 22, style_class: 'dynnamon-control-icon' });
        const button = new St.Button({ child: icon, reactive: available, can_focus: available, style_class: 'dynnamon-media-button' });
        button.connect('clicked', () => this._mediaAction(action));
        return button;
    }

    _addLabel(text, styleClass, container = this._detailContent) {
        const centered = styleClass === 'dynnamon-detail-title';
        const label = new St.Label({
            text: String(text || ''),
            style_class: styleClass,
            x_expand: centered,
            x_align: centered ? Clutter.ActorAlign.CENTER : Clutter.ActorAlign.START,
        });
        label.clutter_text.line_wrap = true;
        if (centered) label.clutter_text.set_line_alignment(Pango.Alignment.CENTER);
        container.add_child(label);
        return label;
    }

    _drawShape(area) {
        if (this._destroyed) return;
        const cr = area.get_context();
        try {
            cr.save();
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.restore();
            let [surfaceWidth, surfaceHeight] = area.get_surface_size();
            if (surfaceWidth < 1 || surfaceHeight < 1) {
                surfaceWidth = area.width;
                surfaceHeight = area.height;
            }
            if (surfaceWidth < 1 || surfaceHeight < 1) return;

            const logicalWidth = Math.max(1, this.width);
            const logicalHeight = Math.max(1, this.height);
            const scaleX = surfaceWidth / logicalWidth;
            const scaleY = surfaceHeight / logicalHeight;
            cr.save();
            try {
                cr.scale(scaleX, scaleY);
                this._appendNotchPath(cr, logicalWidth, logicalHeight);
                const opaque = this._isOpaque(this._page);
                cr.setSourceRGBA(0.012, 0.014, 0.019, opaque ? 1.0 : 0.98);
                cr.fillPreserve();
                if (!opaque) {
                    cr.setSourceRGBA(0.76, 0.8, 0.9, 0.15);
                    cr.set_line_width(1);
                    cr.stroke();
                }
            } finally {
                cr.restore();
            }
        } finally {
            cr.$dispose();
        }
        this._fallback.hide();
    }

    _drawMediaArtwork(area, verticalFade) {
        if (this._destroyed) return;
        const cr = area.get_context();
        try {
            let [surfaceWidth, surfaceHeight] = area.get_surface_size();
            if (surfaceWidth < 1 || surfaceHeight < 1) {
                surfaceWidth = area.width;
                surfaceHeight = area.height;
            }
            if (surfaceWidth < 1 || surfaceHeight < 1) return;

            const width = Math.max(1, area.width);
            const height = Math.max(1, area.height);
            cr.save();
            try {
                cr.scale(surfaceWidth / width, surfaceHeight / height);
                this._paintMediaArtwork(cr, 0, 0, width, height, verticalFade);
            } finally {
                cr.restore();
            }
        } finally {
            cr.$dispose();
        }
    }

    _queueMediaArtworkRepaint() {
        if (this._mediaArtworkCanvas) this._mediaArtworkCanvas.queue_repaint();
        if (this._miniArtworkCanvas) this._miniArtworkCanvas.queue_repaint();
    }

    _paintMediaArtwork(cr, x, y, width, height, verticalFade) {
        const pixbuf = this._mediaPixbuf;
        if (!pixbuf || width <= 0 || height <= 0) return;

        const scale = width / pixbuf.get_width();
        const imageWidth = pixbuf.get_width() * scale;
        const imageHeight = pixbuf.get_height() * scale;
        const radius = Math.min(width, height) * 0.25 * this._cornerRadiusStrength(verticalFade);
        cr.save();
        this._appendRoundedRectPath(cr, x, y, width, height, radius);
        cr.clip();
        cr.save();
        cr.translate(x + (width - imageWidth) / 2, y + (height - imageHeight) / 2);
        cr.scale(scale, scale);
        Gdk.cairo_set_source_pixbuf(cr, pixbuf, 0, 0);
        cr.paint();
        cr.restore();
        if (verticalFade) {
            const fade = new Cairo.LinearGradient(x, y, x, y + height);
            fade.addColorStopRGBA(0, 0, 0, 0, 0);
            fade.addColorStopRGBA(0.45, 0, 0, 0, 0);
            fade.addColorStopRGBA(1, 0, 0, 0, 0.82);
            cr.setSource(fade);
            cr.rectangle(x, y, width, height);
            cr.fill();
        }
        cr.restore();
    }

    _appendRoundedRectPath(cr, x, y, width, height, radius) {
        const r = Math.max(0, Math.min(radius, width / 2, height / 2));
        if (r < 0.5) {
            cr.newPath();
            cr.rectangle(x, y, width, height);
            return;
        }

        cr.newPath();
        cr.moveTo(x + r, y);
        cr.lineTo(x + width - r, y);
        cr.arc(x + width - r, y + r, r, -Math.PI / 2, 0);
        cr.lineTo(x + width, y + height - r);
        cr.arc(x + width - r, y + height - r, r, 0, Math.PI / 2);
        cr.lineTo(x + r, y + height);
        cr.arc(x + r, y + height - r, r, Math.PI / 2, Math.PI);
        cr.lineTo(x, y + r);
        cr.arc(x + r, y + r, r, Math.PI, Math.PI * 1.5);
        cr.closePath();
    }

    _drawEdgeFades(area) {
        if (this._destroyed) return;
        const cr = area.get_context();
        try {
            cr.save();
            cr.setOperator(Cairo.Operator.CLEAR);
            cr.paint();
            cr.restore();
            if (this._isOpaque(this._page)) return;
            let [surfaceWidth, surfaceHeight] = area.get_surface_size();
            if (surfaceWidth < 1 || surfaceHeight < 1) {
                surfaceWidth = area.width;
                surfaceHeight = area.height;
            }
            if (surfaceWidth < 1 || surfaceHeight < 1) return;

            const logicalWidth = Math.max(1, this.width);
            const logicalHeight = Math.max(1, this.height);
            const scaleX = surfaceWidth / logicalWidth;
            const scaleY = surfaceHeight / logicalHeight;
            const fadeWidth = Math.min(this._expanded ? 22 : 16, logicalWidth / 6);
            const maxAlpha = (this._page === 'media' && this._mediaPixbuf) ? 0.65 : 0.96;

            cr.save();
            try {
                cr.scale(scaleX, scaleY);
                this._appendNotchPath(cr, logicalWidth, logicalHeight);
                cr.clip();

                const leftFade = new Cairo.LinearGradient(0, 0, fadeWidth, 0);
                leftFade.addColorStopRGBA(0, 0.012, 0.014, 0.019, maxAlpha);
                leftFade.addColorStopRGBA(1, 0.012, 0.014, 0.019, 0);
                cr.setSource(leftFade);
                cr.rectangle(0, 0, fadeWidth, logicalHeight);
                cr.fill();

                const rightFade = new Cairo.LinearGradient(logicalWidth - fadeWidth, 0, logicalWidth, 0);
                rightFade.addColorStopRGBA(0, 0.012, 0.014, 0.019, 0);
                rightFade.addColorStopRGBA(1, 0.012, 0.014, 0.019, maxAlpha);
                cr.setSource(rightFade);
                cr.rectangle(logicalWidth - fadeWidth, 0, fadeWidth, logicalHeight);
                cr.fill();
            } finally {
                cr.restore();
            }
        } finally {
            cr.$dispose();
        }
    }

    _appendNotchPath(cr, width, height) {
        const radius = Math.min(height / 2, width / 2) * this._cornerRadiusStrength();
        cr.newPath();
        cr.moveTo(0, 0);
        cr.lineTo(width, 0);
        cr.lineTo(width, height - radius);
        cr.curveTo(
            width,
            height - radius * 0.45,
            width - radius * 0.45,
            height,
            width - radius,
            height
        );
        cr.lineTo(radius, height);
        cr.curveTo(
            radius * 0.45,
            height,
            0,
            height - radius * 0.45,
            0,
            height - radius
        );
        cr.closePath();
    }

    _cornerRadiusStrength(expanded = this._expanded) {
        const radius = expanded ? this._expandedCornerRadius : this._collapsedCornerRadius;
        return clamp(radius / 32, 0, 1);
    }

    _updateFallbackCornerRadius(expanded = this._expanded) {
        if (!this._fallback) return;
        const radius = Math.min(this.width, this.height) / 2 * this._cornerRadiusStrength(expanded);
        this._fallback.set_style(`border-radius: 0 0 ${radius}px ${radius}px;`);
    }

    _updateMiniArtworkPlaceholder() {
        if (this._miniArtworkIcon)
            this._miniArtworkIcon.visible = !this._mediaPixbuf;
    }

    _loadMediaArtwork(uri) {
        if (this._destroyed) return;
        const nextUri = String(uri || '').trim();
        if (nextUri === this._artUri) {
            if (!nextUri || this._mediaPixbuf || this._artCancellable ||
                GLib.get_monotonic_time() < this._artRetryAfter) return;
        }
        this._artUri = nextUri;
        this._artRetryAfter = 0;
        const token = ++this._artLoadToken;
        if (this._artCancellable) {
            this._artCancellable.cancel();
            this._artCancellable = null;
        }
        this._mediaPixbuf = null;
        this._updateMiniArtworkPlaceholder();
        if (this._shape) this._shape.queue_repaint();
        this._queueMediaArtworkRepaint();
        if (!nextUri) return;

        const cancellable = new Gio.Cancellable();
        this._artCancellable = cancellable;

        const decodeStream = (stream, closeStream = true) => {
            GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, 900, 900, true, cancellable, (pixbufSource, pixbufResult) => {
                try {
                    const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(pixbufResult);
                    if (this._destroyed || token !== this._artLoadToken || !this._shape) return;
                    if (!pixbuf) {
                        global.logError('Dynnamon could not decode media artwork: image decoder returned no image.');
                        this._artCancellable = null;
                        this._artRetryAfter = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
                        return;
                    }
                    this._mediaPixbuf = pixbuf;
                    this._artCancellable = null;
                    this._updateMiniArtworkPlaceholder();
                    this._queueMediaArtworkRepaint();
                    this._shape.queue_repaint();
                    if (this._page === 'media' && !this._expanded && this._updateCompactInfo()) {
                        this._fitCompactSize(false);
                    }
                    if (this._edgeFadeOverlay && this._edgeFadeOverlay.visible) {
                        this._edgeFadeOverlay.queue_repaint();
                    }
                } catch (error) {
                    const cancelled = typeof error.matches === 'function' &&
                        error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED);
                    if (!this._destroyed && token === this._artLoadToken && !cancelled) {
                        this._mediaPixbuf = null;
                        this._updateMiniArtworkPlaceholder();
                        this._queueMediaArtworkRepaint();
                        global.logError(`Dynnamon could not display media artwork: ${error.message}`);
                        this._artCancellable = null;
                        this._artRetryAfter = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
                    }
                } finally {
                    if (closeStream) {
                        try { stream.close_async(GLib.PRIORITY_DEFAULT, null, () => {}); } catch (e) { /* Closed. */ }
                    }
                }
            });
        };

        try {
            if (/^data:image\/[^;]+;base64,/i.test(nextUri)) {
                const base64 = nextUri.split(',')[1];
                if (!base64) throw new Error('Media artwork data URI is empty.');
                const decoded = GLib.base64_decode(base64);
                const stream = Gio.MemoryInputStream.new_from_bytes(GLib.Bytes.new(decoded));
                decodeStream(stream, true);
                return;
            }

            if (/^https?:\/\//i.test(nextUri)) {
                if (!this._soupSession)
                    this._soupSession = new Soup.Session();
                const message = Soup.Message.new('GET', nextUri);
                if (!message) throw new Error('Could not create an artwork request.');
                message.get_request_headers().append('User-Agent', 'Dynnamon/0.5.0');
                this._soupSession.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        if (this._destroyed || token !== this._artLoadToken) return;
                        if (message.get_status() >= 400 || !bytes || bytes.get_size() === 0) {
                            global.logError(`Dynnamon could not fetch media artwork (HTTP ${message.get_status()}).`);
                            this._artCancellable = null;
                            this._artRetryAfter = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
                            return;
                        }
                        const stream = Gio.MemoryInputStream.new_from_bytes(bytes);
                        decodeStream(stream, true);
                    } catch (error) {
                        if (!this._destroyed && token === this._artLoadToken && !error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED)) {
                            global.logError(`Dynnamon could not fetch media artwork: ${error.message}`);
                            this._artCancellable = null;
                            this._artRetryAfter = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
                        }
                    }
                });
                return;
            }

            const file = /^[a-z][a-z0-9+.-]*:/i.test(nextUri)
                ? Gio.File.new_for_uri(nextUri)
                : Gio.File.new_for_path(nextUri);
            file.read_async(GLib.PRIORITY_DEFAULT, cancellable, (source, result) => {
                let stream;
                try {
                    stream = source.read_finish(result);
                } catch (error) {
                    if (!this._destroyed && token === this._artLoadToken && !error.matches(Gio.io_error_quark(), Gio.IOErrorEnum.CANCELLED)) {
                        global.logError(`Dynnamon could not open media artwork: ${error.message}`);
                        this._artCancellable = null;
                        this._artRetryAfter = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
                    }
                    return;
                }
                decodeStream(stream, true);
            });
        } catch (error) {
            global.logError(`Dynnamon could not load media artwork: ${error.message}`);
            if (!this._destroyed && token === this._artLoadToken) {
                this._artCancellable = null;
                this._artRetryAfter = GLib.get_monotonic_time() + 10 * GLib.USEC_PER_SEC;
            }
        }
    }
});

function normalizeGeometry(geometry = {}) {
    const pick = (key, fallback, minimum, maximum) => {
        const value = Number(key);
        return clamp(Number.isFinite(value) ? Math.round(value) : fallback, minimum, maximum);
    };
    const pages = PAGES;
    const out = { compact: {}, expanded: {}, opaque: {} };
    for (const page of pages) {
        const c = (geometry.compact && geometry.compact[page]) || {};
        const e = (geometry.expanded && geometry.expanded[page]) || {};
        const o = geometry.opaque && geometry.opaque[page];
        const defaultExpandedHeight = page === 'media' ? 240 : page === 'monitor' ? 620 : EXPANDED_HEIGHT;
        out.compact[page] = {
            width: pick(c.width, COLLAPSED_WIDTH, 60, 340),
            height: pick(c.height, COLLAPSED_HEIGHT, 20, 56),
        };
        out.expanded[page] = {
            width: Math.max(out.compact[page].width, pick(e.width, EXPANDED_WIDTH, 300, 680)),
            height: pick(e.height, defaultExpandedHeight, 180, page === 'monitor' ? 900 : 500),
        };
        out.opaque[page] = Boolean(o);
    }

    return out;
}

function normalizeHideMode(value) {
    const mode = String(value || '').trim().toLowerCase();
    if (mode === 'visible' || mode === 'visível o tempo todo') return 'visible';
    if (mode === 'intellihide' || mode === 'ocultar inteligente (intellihide)') return 'intellihide';
    return 'autohide';
}
