var EventEmitter = require('eventemitter3');
var cloneDeep = require('lodash.clonedeep');
var deepFreeze = require('deep-freeze');
var ERROR = require('../error');

var SUBS_SCALE_FACTOR = 0.0066;
var EOF_END_TOLERANCE = 60000;
var AUDIO_DELAY_APPLY_TIMEOUT = 300;

var stremioToMPVProps = {
    'loaded': 'loaded',
    'stream': null,
    'paused': 'pause',
    'time': 'time-pos',
    'duration': 'duration',
    'chapters': 'chapters',
    'buffering': 'buffering',
    'buffered': 'demuxer-cache-time',
    'volume': 'volume',
    'muted': 'mute',
    'playbackSpeed': 'speed',
    'audioTracks': 'audioTracks',
    'selectedAudioTrackId': 'aid',
    'audioDelay': 'audio-delay',
    'subtitlesTracks': 'subtitlesTracks',
    'selectedSubtitlesTrackId': 'sid',
    'subtitlesSize': 'sub-scale',
    'subtitlesOffset': 'sub-pos',
    'subtitlesDelay': 'sub-delay',
    'subtitlesTextColor': 'sub-color',
    'subtitlesBackgroundColor': 'sub-back-color',
    'subtitlesOutlineColor': 'sub-border-color',
    'subtitlesBold': 'sub-bold',
    'assSubtitlesStylingActive': null,
    'hdrInfo': null,
    'videoScale': null,
    'mediaTitle': null,
};

function parseVersion(version) {
    return version.split('.').slice(0, 2).map(function (v) { return parseInt(v); });
}

function versionGTE(a, b) {
    var versionA = parseVersion(a);
    var versionB = parseVersion(b);
    if (versionA[0] > versionB[0]) return true;
    if (versionA[0] < versionB[0]) return false;
    return versionA[1] >= versionB[1];
}

function ShellVideo(options) {
    options = options || {};

    var ipc = options.shellTransport;
    var observedProps = {};
    var props = {};
    var stremioProps = {};
    Object.keys(stremioToMPVProps).forEach(function(key) {
        if(stremioToMPVProps[key]) {
            stremioProps[stremioToMPVProps[key]] = key;
        }
    });
    var resolveMPVVersion;
    var waitForMPVVersion = new Promise(function (resolve) {
        resolveMPVVersion = resolve;
    });
    command('unload');

    ipc.send('mpv-command', ['stop']);
    ipc.send('mpv-observe-prop', 'path');

    ipc.send('mpv-observe-prop', 'time-pos');
    ipc.send('mpv-observe-prop', 'volume');
    ipc.send('mpv-observe-prop', 'pause');
    ipc.send('mpv-observe-prop', 'seeking');
    ipc.send('mpv-observe-prop', 'eof-reached');

    ipc.send('mpv-observe-prop', 'duration');
    ipc.send('mpv-observe-prop', 'metadata');
    ipc.send('mpv-observe-prop', 'video-params'); // video width/height
    ipc.send('mpv-observe-prop', 'track-list');
    if (ipc.capabilities && ipc.capabilities.embeddedChapters) {
        ipc.send('mpv-observe-prop', 'chapter-list');
        ipc.send('mpv-observe-prop', 'seekable');
    }

    ipc.send('mpv-observe-prop', 'paused-for-cache');
    ipc.send('mpv-observe-prop', 'cache-buffering-state');
    ipc.send('mpv-observe-prop', 'demuxer-cache-time');

    ipc.send('mpv-observe-prop', 'aid');
    ipc.send('mpv-observe-prop', 'audio-delay');
    ipc.send('mpv-observe-prop', 'vid');
    ipc.send('mpv-observe-prop', 'sid');
    ipc.send('mpv-observe-prop', 'sub-scale');
    ipc.send('mpv-observe-prop', 'sub-pos');
    ipc.send('mpv-observe-prop', 'sub-delay');
    ipc.send('mpv-observe-prop', 'sub-bold');
    ipc.send('mpv-observe-prop', 'speed');

    ipc.send('mpv-observe-prop', 'mpv-version');
    ipc.send('mpv-observe-prop', 'ffmpeg-version');

    var events = new EventEmitter();
    var destroyed = false;
    var stream = null;
    var assSubtitlesStylingEnabled = false;

    var avgDuration = 0;
    var durationReady = false;
    var minClipDuration = 30;
    var activeVideoReadyLoadId = null;
    var videoReadyEventsSupported = false;
    var audioDelaySupported = false;
    var audioDelayTimeout = null;
    var pendingAudioDelay = null;
    var defaultAudioDelay = null;
    var loadGeneration = 0;

    function setBackground(visible) {
        // This is a bit of a hack but there is no better way so far
        var bg = visible ? '' : 'transparent';
        for(var container = options.containerElement; container; container = container.parentElement) {
            container.style.background = bg;
        }
        if (((window || {}).document || {}).getElementsByTagName) {
            var body = window.document.getElementsByTagName('body');
            if ((body || [])[0]) {
                body[0].style.background = bg;
            }
        }
    }
    // Preserve loading for legacy shells that do not emit mpv-event-video-ready.
    function updateLoaded() {
        if (!videoReadyEventsSupported && !props.loaded && durationReady && props['video-params'] && props['paused-for-cache'] === false) {
            props.loaded = true;
            setBackground(false);
            onPropChanged('loaded');
        }
    }
    function logProp(args) {
        // eslint-disable-next-line no-console
        console.log(args.name+': '+args.data);
    }
    function embeddedProp(args) {
        return args.data && args.data !== 'no' ? 'EMBEDDED_' + args.data.toString() : null;
    }
    function getSelectedSubtitleTrack() {
        if (typeof props.sid !== 'string' || !props.sid.startsWith('EMBEDDED_') || !Array.isArray(props['track-list'])) {
            return null;
        }

        var selectedId = props.sid.slice('EMBEDDED_'.length);
        return props['track-list'].find(function(track) {
            return track.type === 'sub' && String(track.id) === selectedId;
        }) || null;
    }
    function applySubtitleStyle() {
        if (stream === null) {
            return;
        }

        if (props.assSubtitlesStylingActive) {
            ipc.send('mpv-set-prop', ['sub-scale', 1]);
            ipc.send('mpv-set-prop', ['sub-pos', 100]);
            return;
        }
        if (typeof props.subtitlesSize === 'number') {
            ipc.send('mpv-set-prop', ['sub-scale', props.subtitlesSize * SUBS_SCALE_FACTOR]);
        }
        if (typeof props.subtitlesOffset === 'number') {
            ipc.send('mpv-set-prop', ['sub-pos', 100 - props.subtitlesOffset]);
        }
    }
    function updateASSSubtitlesStylingActive() {
        var track = getSelectedSubtitleTrack();
        var codec = track && typeof track.codec === 'string' ? track.codec.toLowerCase() : null;
        var active = assSubtitlesStylingEnabled && (codec === 'ass' || codec === 'ssa');
        if (props.assSubtitlesStylingActive !== active) {
            props.assSubtitlesStylingActive = active;
            applySubtitleStyle();
            onPropChanged('assSubtitlesStylingActive');
        }
    }

    function updateChapterAvailability() {
        var duration = props.duration;
        updateDuration();
        if (props.duration !== duration) {
            onPropChanged('duration');
        }
        onPropChanged('chapters');
    }

    function updateDuration() {
        props.duration = props.stableDuration !== null &&
            (props.stableDuration >= minClipDuration * 1000 || (props.seekable && props.chapters.length > 0)) ?
            props.stableDuration : null;
    }

    function clearPendingAudioDelay() {
        clearTimeout(audioDelayTimeout);
        audioDelayTimeout = null;
        pendingAudioDelay = null;
    }
    function applyPendingAudioDelay() {
        ipc.send('mpv-set-prop', ['audio-delay', pendingAudioDelay / 1000]);
        clearPendingAudioDelay();
    }

    var last_time = 0;
    ipc.on('mpv-prop-change', function(args) {
        var crossedChapter = false;
        switch (args.name) {
            case 'mpv-version':
                resolveMPVVersion(args.data);
                props[args.name] = logProp(args);
                break;
            case 'ffmpeg-version': {
                props[args.name] = logProp(args);
                break;
            }
            case 'duration': {
                var intDuration = args.data | 0;
                // Accumulate average duration over time. if it is greater than minClipDuration
                // and equal to the currently reported duration, it is returned as video length.
                // If the reported duration changes over time the average duration is always
                // smaller than the currently reported one so we set the video length to 0 as
                // this is a live stream.
                props.stableDuration = args.data > 0 && (!avgDuration || intDuration === avgDuration) ? Math.round(args.data * 1000) : null;
                updateDuration();
                // The average duration is calculated using right bit shifting by one of the sum of
                // the previous average and the currently reported value. This method is not very precise
                // as we get integer value but we avoid floating point errors. JS uses 32 bit values
                // for bitwise maths so the maximum supported video duration is 1073741823 (2 ^ 30 - 1)
                // which is around 34 years of playback time.
                avgDuration = avgDuration ? (avgDuration + intDuration) >> 1 : intDuration;
                durationReady = intDuration > 0;
                updateLoaded();
                break;
            }
            case 'time-pos': {
                var previousTime = props[args.name];
                props[args.name] = typeof args.data === 'number' && isFinite(args.data) ? Math.round(args.data * 1000) : null;
                if (props.seekable && last_time === Math.floor(props[args.name] / 1000) && previousTime !== props[args.name]) {
                    crossedChapter = props.chapters.some(({ time }) =>
                        (previousTime < time && props[args.name] >= time) ||
                        (previousTime >= time && props[args.name] < time));
                }
                break;
            }
            case 'sub-scale': {
                props[args.name] = Math.round(args.data / SUBS_SCALE_FACTOR);
                if (!props.assSubtitlesStylingActive) {
                    props.subtitlesSize = props[args.name];
                }
                break;
            }
            case 'sub-pos': {
                props[args.name] = 100 - args.data;
                if (!props.assSubtitlesStylingActive) {
                    props.subtitlesOffset = props[args.name];
                }
                break;
            }
            case 'sub-delay':
            case 'audio-delay': {
                if (typeof args.data !== 'number' || !isFinite(args.data)) return;
                if (args.name === 'audio-delay') {
                    audioDelaySupported = true;
                    if (defaultAudioDelay === null) defaultAudioDelay = args.data;
                    if (pendingAudioDelay !== null) return;
                }
                props[args.name] = Math.round(args.data * 1000);
                break;
            }
            case 'volume': {
                if (typeof args.data === 'number' && isFinite(args.data)) {
                    props[args.name] = args.data;
                    onPropChanged('volume');
                }
                break;
            }
            case 'paused-for-cache':
            case 'seeking':
            {
                props[args.name] = args.data;
                if (args.name === 'paused-for-cache') {
                    updateLoaded();
                }
                if(props.buffering !== args.data) {
                    props.buffering = args.data;
                    onPropChanged('buffering');
                }
                break;
            }
            case 'demuxer-cache-time': {
                var cacheTime = args.data || 0;
                props[args.name] = cacheTime > 0 ? Math.floor(cacheTime * 1000) : null;
                onPropChanged('buffered');
                break;
            }
            case 'aid':
            case 'sid':
            case 'vid': {
                props[args.name] = embeddedProp(args);
                if (args.name === 'sid') {
                    updateASSSubtitlesStylingActive();
                }
                break;
            }
            case 'video-params': {
                props[args.name] = args.data;
                updateLoaded();
                var params = args.data || {};
                var gamma = typeof params.gamma === 'string' ? params.gamma : null;
                if (gamma === 'pq' || gamma === 'hlg') {
                    props.hdrInfo = {
                        gamma: gamma,
                        primaries: typeof params.primaries === 'string' ? params.primaries : null,
                        maxCll: typeof params['max-cll'] === 'number' ? params['max-cll'] : null,
                        maxLuma: typeof params['max-luma'] === 'number' ? params['max-luma'] : null,
                    };
                } else {
                    props.hdrInfo = null;
                }
                onPropChanged('hdrInfo');
                break;
            }
            case 'chapter-list': {
                props.chapters = stream !== null && Array.isArray(args.data) ?
                    args.data
                        .filter((chapter) => chapter && Number.isFinite(chapter.time) && chapter.time >= 0)
                        .map((chapter) => ({
                            title: typeof chapter.title === 'string' ? chapter.title.trim() : '',
                            time: Math.round(chapter.time * 1000),
                        }))
                        .sort((a, b) => a.time - b.time) : [];
                updateChapterAvailability();
                break;
            }
            case 'seekable': {
                props.seekable = stream !== null && args.data === true;
                updateChapterAvailability();
                break;
            }
            // In that case onPropChanged() is manually invoked as track-list contains all
            // the tracks but we have different event for each track type
            case 'track-list': {
                props['track-list'] = args.data;
                props.audioTracks = args.data.filter(function(x) { return x.type === 'audio'; })
                    .map(function(x, index) {
                        return {
                            id: 'EMBEDDED_' + x.id,
                            lang: x.lang === undefined ? 'Track' + (index + 1) : x.lang,
                            label: x.title === undefined || x.lang === undefined ? '' : x.title || x.lang,
                            origin: 'EMBEDDED',
                            embedded: true,
                            mode: x.id === props.aid ? 'showing' : 'disabled',
                        };
                    });
                onPropChanged('audioTracks');

                props.subtitlesTracks = args.data
                    .filter(function(x) { return x.type === 'sub'; })
                    .map(function(x, index) {
                        var codec = typeof x.codec === 'string' ? x.codec.toLowerCase() : null;
                        return {
                            id: 'EMBEDDED_' + x.id,
                            lang: x.lang === undefined ? 'Track ' + (index + 1) : x.lang,
                            label: x.title || x.lang || '',
                            origin: 'EMBEDDED',
                            embedded: true,
                            mode: x.id === props.sid ? 'showing' : 'disabled',
                            ass: codec === 'ass' || codec === 'ssa',
                            nativeExternal: x.external === true,
                            nativeExternalFilename: x['external-filename'],
                            nativeExternalTitle: x.title,
                        };
                    });
                onPropChanged('subtitlesTracks');
                updateASSSubtitlesStylingActive();
                break;
            }
            default: {
                props[args.name] = args.data;
                break;
            }
        }

        // Emit time updates once per second and when entering a chapter.
        var current_time = args.name === 'time-pos' ? Math.floor(props['time-pos'] / 1000) : null;
        if ((!current_time || last_time !== current_time || crossedChapter) && stremioProps[args.name]) {
            if(current_time) {
                last_time = current_time;
            }
            onPropChanged(stremioProps[args.name]);
        }
    });
    ipc.on('mpv-event-ended', function(args) {
        // older shells report 'other' for every non-error reason, including eof
        if (args.error) onError(args.error);
        else if (!args.reason || args.reason === 'eof' || args.reason === 'other') {
            if (!isKnownEarlyEof()) onEnded();
        } else if (args.reason === 'stop' && videoReadyEventsSupported && props.loaded) {
            onEnded();
        }
    });
    ipc.on('mpv-event-video-ready', function(args) {
        if (!args || !Number.isSafeInteger(args.loadId) || typeof args.ready !== 'boolean') {
            return;
        }
        videoReadyEventsSupported = true;
        if (!args.ready) {
            if (activeVideoReadyLoadId === null || args.loadId > activeVideoReadyLoadId) {
                activeVideoReadyLoadId = args.loadId;
                props.loaded = false;
            }
        } else if (args.loadId === activeVideoReadyLoadId && !props.loaded) {
            props.loaded = true;
            setBackground(false);
            onPropChanged('loaded');
        }
    });

    function getProp(propName) {
        if (propName === 'chapters') return props.seekable ? props.chapters : [];
        if (propName === 'hdrInfo') return props.hdrInfo || null;
        if (propName === 'videoScale') return props.videoScale || 'contain';
        if (propName === 'mediaTitle') return props.mediaTitle || null;
        if (propName === 'assSubtitlesStylingActive') return props.assSubtitlesStylingActive === true;
        if (propName === 'subtitlesSize' && typeof props.subtitlesSize === 'number') return props.subtitlesSize;
        if (propName === 'subtitlesOffset' && typeof props.subtitlesOffset === 'number') return props.subtitlesOffset;
        if (propName === 'subtitlesBold') return props['sub-bold'] === true;
        if (propName === 'audioDelay') return audioDelaySupported ? props['audio-delay'] || 0 : null;
        if(stremioToMPVProps[propName]) return props[stremioToMPVProps[propName]];
        // eslint-disable-next-line no-console
        console.log('Unsupported prop requested', propName);
        return null;
    }
    function onError(error) {
        events.emit('error', error);
        if (error.critical) {
            command('unload');
        }
    }
    function onEnded() {
        events.emit('ended');
    }
    function isKnownEarlyEof() {
        var time = props['time-pos'];
        var duration = props.duration;
        return typeof time === 'number' &&
            isFinite(time) &&
            typeof duration === 'number' &&
            isFinite(duration) &&
            time + EOF_END_TOLERANCE < duration;
    }
    function onPropChanged(propName) {
        if (observedProps[propName]) {
            events.emit('propChanged', propName, getProp(propName));
        }
    }
    function observeProp(propName) {
        events.emit('propValue', propName, getProp(propName));
        observedProps[propName] = true;
    }
    function setProp(propName, propValue) {
        switch (propName) {
            case 'paused': {
                if (stream !== null) {
                    ipc.send('mpv-set-prop', ['pause', propValue]);
                }

                break;
            }
            case 'time': {
                if (stream !== null && propValue !== null && isFinite(propValue)) {
                    if (pendingAudioDelay !== null) applyPendingAudioDelay();
                    ipc.send('mpv-set-prop', ['time-pos', propValue/1000]);
                }

                break;
            }
            case 'playbackSpeed': {
                if (stream !== null && propValue !== null && isFinite(propValue)) {
                    ipc.send('mpv-set-prop', ['speed', propValue]);
                }
                break;
            }
            case 'videoScale': {
                if (stream !== null) {
                    switch (propValue) {
                        case 'cover':
                            ipc.send('mpv-set-prop', ['keepaspect', true]);
                            ipc.send('mpv-set-prop', ['panscan', 1.0]);
                            ipc.send('mpv-set-prop', ['sub-ass-force-margins', true]);
                            break;
                        case 'fill':
                            ipc.send('mpv-set-prop', ['keepaspect', false]);
                            ipc.send('mpv-set-prop', ['panscan', 0.0]);
                            ipc.send('mpv-set-prop', ['sub-ass-force-margins', false]);
                            break;
                        default:
                            ipc.send('mpv-set-prop', ['keepaspect', true]);
                            ipc.send('mpv-set-prop', ['panscan', 0.0]);
                            ipc.send('mpv-set-prop', ['sub-ass-force-margins', false]);
                            break;
                    }
                    props.videoScale = propValue;
                    onPropChanged('videoScale');
                }
                break;
            }
            case 'volume': {
                if (stream !== null && propValue !== null && isFinite(propValue)) {
                    props.mute = false;
                    ipc.send('mpv-set-prop', ['mute', 'no']);
                    ipc.send('mpv-set-prop', ['volume', propValue]);
                    onPropChanged('muted');
                    onPropChanged('volume');
                }
                break;
            }
            case 'muted': {
                if (stream !== null) {
                    ipc.send('mpv-set-prop', ['mute', propValue ? 'yes' : 'no']);
                    props.mute = propValue;
                    onPropChanged('muted');
                }
                break;
            }
            case 'selectedAudioTrackId': {
                if (stream !== null) {
                    var actualId = propValue.slice('EMBEDDED_'.length);
                    ipc.send('mpv-set-prop', ['aid', actualId]);
                }
                break;
            }
            case 'selectedSubtitlesTrackId': {
                if (stream !== null) {
                    if(propValue) {
                        var actualId = propValue.slice('EMBEDDED_'.length);
                        ipc.send('mpv-set-prop', ['sid', actualId]);
                        events.emit('subtitlesTrackLoaded', propValue);
                    } else {
                        // turn off subs
                        ipc.send('mpv-set-prop', ['sid', 'no']);
                        props.sid = null;
                    }
                }
                onPropChanged('selectedSubtitlesTrackId');
                break;
            }
            case 'subtitlesSize': {
                props.subtitlesSize = propValue;
                ipc.send('mpv-set-prop', [stremioToMPVProps[propName], props.assSubtitlesStylingActive ? 1 : propValue * SUBS_SCALE_FACTOR]);
                break;
            }
            case 'subtitlesDelay': {
                ipc.send('mpv-set-prop', [stremioToMPVProps[propName], propValue]);
                break;
            }
            case 'audioDelay': {
                if (typeof propValue === 'number' && isFinite(propValue)) {
                    clearPendingAudioDelay();
                    if (defaultAudioDelay === null) defaultAudioDelay = 0;
                    props['audio-delay'] = Math.round(propValue);
                    onPropChanged('audioDelay');
                    if (!props.loaded) {
                        ipc.send('mpv-set-prop', [stremioToMPVProps[propName], propValue / 1000]);
                        break;
                    }
                    var generation = loadGeneration;
                    pendingAudioDelay = propValue;
                    // mpv shifts the video clock on delay changes, a seek in place shifts the audio instead
                    audioDelayTimeout = setTimeout(function() {
                        if (generation !== loadGeneration) return;
                        applyPendingAudioDelay();
                        if (!props.seeking &&
                            typeof props.duration === 'number' && typeof props['time-pos'] === 'number' && isFinite(props['time-pos'])) {
                            ipc.send('mpv-set-prop', ['time-pos', props['time-pos'] / 1000]);
                        }
                    }, AUDIO_DELAY_APPLY_TIMEOUT);
                }
                break;
            }
            case 'subtitlesOffset': {
                props.subtitlesOffset = propValue;
                ipc.send('mpv-set-prop', [stremioToMPVProps[propName], props.assSubtitlesStylingActive ? 100 : 100 - propValue]);
                break;
            }
            case 'subtitlesTextColor':
            case 'subtitlesBackgroundColor':
            case 'subtitlesOutlineColor':
            {
                // MPV accepts color in #AARRGGBB
                var argb = propValue.replace(/^#(\w{6})(\w{2})$/, '#$2$1');
                ipc.send('mpv-set-prop', [stremioToMPVProps[propName], argb]);
                break;
            }
            case 'subtitlesBold': {
                if (typeof propValue === 'boolean') {
                    ipc.send('mpv-set-prop', [stremioToMPVProps[propName], propValue]);
                }

                break;
            }
            case 'mediaTitle': {
                props.mediaTitle = typeof propValue === 'string' && propValue.length > 0 ? propValue : null;
                ipc.send('mpv-set-prop', ['force-media-title', props.mediaTitle || '']);
                onPropChanged('mediaTitle');
                break;
            }
            default: {
                // eslint-disable-next-line no-console
                console.log('Unhandled setProp for', propName);
            }
        }
    }
    function command(commandName, commandArgs) {
        switch (commandName) {
            case 'load': {
                var pendingMediaTitle = props.mediaTitle || null;
                command('unload');
                if (commandArgs && commandArgs.stream && typeof commandArgs.stream.url === 'string') {
                    var generation = loadGeneration;
                    props.mediaTitle = pendingMediaTitle || (typeof commandArgs.mediaTitle === 'string' && commandArgs.mediaTitle.length > 0 ? commandArgs.mediaTitle : null);
                    waitForMPVVersion.then(function (mpvVersion) {
                        if (generation !== loadGeneration) return;
                        stream = commandArgs.stream;
                        onPropChanged('stream');

                        assSubtitlesStylingEnabled = commandArgs.assSubtitlesStyling === true;
                        var subAssOverride = assSubtitlesStylingEnabled ? 'no' : 'strip';
                        ipc.send('mpv-set-prop', ['sub-ass-override', subAssOverride]);

                        var gpuProcessing = !!commandArgs.gpuVideoProcessing &&
                            !!commandArgs.hardwareDecoding;

                        // Hardware decoding
                        var hwdecAuto = commandArgs.platform === 'windows' || commandArgs.platform === 'macos' ? 'auto' : 'auto-copy';
                        var hwdecValue = commandArgs.hardwareDecoding ? (gpuProcessing ? 'd3d11va' : hwdecAuto) : 'no';
                        ipc.send('mpv-set-prop', ['hwdec', hwdecValue]);

                        // GPU video processing
                        if (typeof commandArgs.gpuVideoProcessing === 'boolean') {
                            ipc.send('mpv-set-gpu-video-processing', gpuProcessing);
                        }

                        // Video output
                        var videoOutput = commandArgs.platform === 'windows' ? (commandArgs.videoMode === null ? 'gpu-next' : 'gpu') : 'libmpv';
                        ipc.send('mpv-set-prop', ['vo', videoOutput]);

                        // Audio passthrough: send these formats undecoded to the receiver (mpv decodes them if the output can't take them)
                        if (typeof commandArgs.audioPassthrough === 'boolean') {
                            ipc.send('mpv-set-prop', ['audio-spdif', commandArgs.audioPassthrough ? 'ac3,eac3,dts,dts-hd,truehd' : '']);
                        }

                        var separateWindow = options.mpvSeparateWindow ? 'yes' : 'no';
                        ipc.send('mpv-set-prop', ['osc', separateWindow]);
                        ipc.send('mpv-set-prop', ['input-default-bindings', separateWindow]);
                        ipc.send('mpv-set-prop', ['input-vo-keyboard', separateWindow]);

                        ipc.send('mpv-set-prop', ['force-media-title', props.mediaTitle || '']);

                        var startAt = Math.floor(parseInt(commandArgs.time, 10) / 1000) || 0;
                        if (startAt !== 0) {
                            if (versionGTE(mpvVersion, '0.39')) {
                                ipc.send('mpv-command', ['loadfile', stream.url, 'replace', '-1', 'start=+' + startAt]);
                            } else {
                                ipc.send('mpv-command', ['loadfile', stream.url, 'replace', 'start=+' + startAt]);
                            }
                        } else {
                            ipc.send('mpv-command', ['loadfile', stream.url]);
                        }
                        ipc.send('mpv-set-prop', ['sid', 'no']);
                        ipc.send('mpv-set-prop', ['pause', false]);
                        ipc.send('mpv-set-prop', ['speed', props.speed]);
                        if (props.aid) {
                            if (typeof props.aid === 'string' && props.aid.startsWith('EMBEDDED_')) {
                                ipc.send('mpv-set-prop', ['aid', props.aid.slice('EMBEDDED_'.length)]);
                            } else {
                                ipc.send('mpv-set-prop', ['aid', props.aid]);
                            }
                        }
                        ipc.send('mpv-set-prop', ['mute', 'no']);

                        onPropChanged('paused');
                        onPropChanged('time');
                        onPropChanged('duration');
                        onPropChanged('buffering');
                        onPropChanged('buffered');
                        onPropChanged('muted');
                        onPropChanged('subtitlesTracks');
                        onPropChanged('selectedSubtitlesTrackId');
                        onPropChanged('assSubtitlesStylingActive');
                    });
                } else {
                    onError(Object.assign({}, ERROR.UNSUPPORTED_STREAM, {
                        critical: true,
                        stream: commandArgs ? commandArgs.stream : null
                    }));
                }
                break;
            }
            case 'unload': {
                loadGeneration++;
                clearPendingAudioDelay();
                var wasASSSubtitlesStylingActive = props.assSubtitlesStylingActive === true;
                activeVideoReadyLoadId = null;
                stream = null;
                props = {
                    loaded: false,
                    pause: false,
                    seeking: false,
                    mute: false,
                    speed: 1,
                    subtitlesTracks: [],
                    audioTracks: [],
                    chapters: [],
                    seekable: false,
                    stableDuration: null,
                    buffering: false,
                    buffered: null,
                    aid: null,
                    sid: null,
                    videoScale: 'contain',
                    assSubtitlesStylingActive: false,
                };
                assSubtitlesStylingEnabled = false;
                avgDuration = 0;
                durationReady = false;
                ipc.send('mpv-command', ['stop']);
                if (typeof defaultAudioDelay === 'number') {
                    props['audio-delay'] = Math.round(defaultAudioDelay * 1000);
                    ipc.send('mpv-set-prop', ['audio-delay', defaultAudioDelay]);
                    onPropChanged('audioDelay');
                }
                ipc.send('mpv-set-prop', ['force-media-title', '']);
                ipc.send('mpv-set-prop', ['keepaspect', true]);
                ipc.send('mpv-set-prop', ['panscan', 0.0]);
                ipc.send('mpv-set-prop', ['sub-ass-force-margins', false]);
                onPropChanged('loaded');
                onPropChanged('stream');
                onPropChanged('paused');
                onPropChanged('time');
                onPropChanged('duration');
                onPropChanged('buffering');
                onPropChanged('buffered');
                onPropChanged('muted');
                onPropChanged('audioTracks');
                onPropChanged('subtitlesTracks');
                onPropChanged('selectedSubtitlesTrackId');
                onPropChanged('chapters');
                onPropChanged('videoScale');
                if (wasASSSubtitlesStylingActive) {
                    onPropChanged('assSubtitlesStylingActive');
                }
                setBackground(true);
                break;
            }
            case 'destroy': {
                command('unload');
                destroyed = true;
                events.removeAllListeners();
                break;
            }
        }
    }

    this.on = function (eventName, listener) {
        if (destroyed) {
            throw new Error('Video is destroyed');
        }

        events.on(eventName, listener);
    };
    this.dispatch = function (action) {
        if (destroyed) {
            throw new Error('Video is destroyed');
        }

        if (action) {
            action = deepFreeze(cloneDeep(action));
            switch (action.type) {
                case 'observeProp': {
                    observeProp(action.propName);
                    break;
                }
                case 'setProp': {
                    setProp(action.propName, action.propValue);
                    return;
                }
                case 'command': {
                    command(
                        action.commandName,
                        action.commandArgs
                    );
                    return;
                }
            }
        }
    };
}
ShellVideo.canPlayStream = function() {
    return Promise.resolve(true);
};

ShellVideo.manifest = {
    name: 'ShellVideo',
    external: false,
    props: Object.keys(stremioToMPVProps),
    commands: ['load', 'unload', 'destroy'],
    events: [
        'propValue',
        'propChanged',
        'ended',
        'error',
        'subtitlesTrackLoaded',
    ],
};

module.exports = ShellVideo;
