var EventEmitter = require('eventemitter3');
var cloneDeep = require('lodash.clonedeep');
var deepFreeze = require('deep-freeze');
var Color = require('color');
var ERROR = require('../error');
var binarySearchUpperBound = require('./binarySearchUpperBound');
var subtitlesParser = require('./subtitlesParser');
var subtitlesRenderer = require('./subtitlesRenderer');
var subtitlesConverter = require('./subtitlesConverter');
var subtitleTypes = require('./subtitleTypes');
var createASSRenderer = require('./assRenderer');
var createCanvasASSRenderer = require('./canvasASSRenderer');
var usesCanvasASS = require('./usesCanvasASS');

const PREVIEW_INTERVAL = 300000;
const NATIVE_ASS_TIMEOUT = 10000;
const MAX_TIME_JITTER = 500;
const LEGACY_SUBTITLES_ENCODINGS = [
    ['windows-1250', ['pol', 'cze', 'ces', 'slo', 'slk', 'hun', 'hrv', 'slv', 'rum', 'ron', 'bos', 'alb', 'sqi', 'pl', 'cs', 'sk', 'hu', 'hr', 'sl', 'ro', 'bs', 'sq']],
    ['windows-1251', ['rus', 'ukr', 'bul', 'srp', 'mac', 'mkd', 'bel', 'ru', 'uk', 'bg', 'sr', 'mk', 'be']],
    ['windows-1253', ['gre', 'ell', 'el']],
    ['windows-1254', ['tur', 'tr']],
    ['windows-1255', ['heb', 'he']],
    ['windows-1256', ['ara', 'per', 'fas', 'ar', 'fa']],
    ['windows-1257', ['est', 'lav', 'lit', 'et', 'lv', 'lt']],
    ['windows-1258', ['vie', 'vi']],
    ['windows-874', ['tha', 'th']],
    ['gb18030', ['chi', 'zho', 'zh']],
    ['shift_jis', ['jpn', 'ja']],
    ['euc-kr', ['kor', 'ko']],
];

function decodeSubtitles(buffer, lang) {
    var bytes = new Uint8Array(buffer);
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) {
        return new TextDecoder('utf-16le').decode(bytes);
    }
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) {
        return new TextDecoder('utf-16be').decode(bytes);
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (_error) {
        var legacyEncoding = LEGACY_SUBTITLES_ENCODINGS.find(function(entry) {
            return entry[1].includes(lang);
        });
        return new TextDecoder(legacyEncoding ? legacyEncoding[0] : 'windows-1252').decode(bytes);
    }
}

function getOriginalUrl(track) {
    return typeof track.fallbackUrl === 'string' ? track.fallbackUrl : track.url;
}

function withHTMLSubtitles(Video) {
    function VideoWithHTMLSubtitles(options) {
        options = options || {};

        var video = new Video(options);
        video.on('error', onVideoError);
        video.on('propValue', onVideoPropEvent.bind(null, 'propValue'));
        video.on('propChanged', onVideoPropEvent.bind(null, 'propChanged'));
        Video.manifest.events
            .filter(function(eventName) {
                return !['error', 'propValue', 'propChanged'].includes(eventName);
            })
            .forEach(function(eventName) {
                video.on(eventName, onOtherVideoEvent(eventName));
            });

        var containerElement = options.containerElement;
        if (!(containerElement instanceof HTMLElement)) {
            throw new Error('Container element required to be instance of HTMLElement');
        }

        var assRenderer = (usesCanvasASS() ? createCanvasASSRenderer : createASSRenderer)({
            containerElement: containerElement,
            onError: function(error, track) {
                if (track && track.id === selectedEmbeddedASSTrackId) {
                    fallbackFromEmbeddedASS(error, track);
                    return;
                }
                fallbackFromASS(error, track, selectedSubtitleText)
                    .catch(function(fallbackError) {
                        reportSubtitleError(fallbackError, track);
                    });
            }
        });

        var subtitlesElement = document.createElement('div');
        subtitlesElement.style.position = 'absolute';
        subtitlesElement.style.right = '0';
        subtitlesElement.style.bottom = '0';
        subtitlesElement.style.top = '0';
        subtitlesElement.style.pointerEvents = 'none';
        subtitlesElement.style.left = '0';
        subtitlesElement.style.zIndex = '1';
        subtitlesElement.style.textAlign = 'center';
        containerElement.style.position = 'relative';
        containerElement.style.zIndex = '0';
        containerElement.appendChild(subtitlesElement);

        var videoElement = containerElement.querySelector('video');
        var nativeTextTrack = null;
        var nativeASSCues = null;
        var syntheticNativeTextTracks = [];

        function createNativeTrack() {
            removeNativeTrack();
            var nativeCues = cuesByTime || nativeASSCues;
            if (nativeCues === null || selectedTrackId === null) return false;
            var selectedTrack = tracks.find(function(track) { return track.id === selectedTrackId; });
            if (!selectedTrack) return false;
            var delayMs = delay || 0;
            var label = selectedTrack.label || selectedTrack.lang;
            var language = selectedTrack.lang || '';
            nativeTextTrack = syntheticNativeTextTracks.find(function(track) {
                return track.label === label && track.language === language;
            }) || null;
            if (nativeTextTrack === null) {
                nativeTextTrack = videoElement.addTextTrack('subtitles', label, language);
                syntheticNativeTextTracks.push(nativeTextTrack);
            } else {
                nativeTextTrack.mode = 'hidden';
                Array.from(nativeTextTrack.cues || []).forEach(function(cue) {
                    nativeTextTrack.removeCue(cue);
                });
            }
            nativeCues.times.forEach(function(time) {
                nativeCues[time].forEach(function(cue) {
                    if (cue.startTime !== time) return;
                    var start = (cue.startTime + delayMs) / 1000;
                    var end = (cue.endTime + delayMs) / 1000;
                    if (start < 0) start = 0;
                    if (end <= start) return;
                    var vttCue = new VTTCue(start, end, cue.text);
                    if (cue.top) vttCue.line = 0;
                    nativeTextTrack.addCue(vttCue);
                });
            });
            nativeTextTrack.mode = 'showing';
            return true;
        }
        function removeNativeTrack() {
            if (nativeTextTrack !== null) {
                nativeTextTrack.mode = 'disabled';
                nativeTextTrack = null;
            }
        }
        function isNativeTextTrack(track) {
            return syntheticNativeTextTracks.includes(track);
        }
        function getEmbeddedTrackIndex(trackId) {
            if (typeof trackId !== 'string' || !trackId.startsWith('EMBEDDED_')) {
                return null;
            }
            var index = parseInt(trackId.replace('EMBEDDED_', ''), 10);
            return isNaN(index) ? null : index;
        }
        function isVideoOutsidePage() {
            return !!videoElement && (videoElement.webkitDisplayingFullscreen === true || document.pictureInPictureElement === videoElement);
        }
        function onVideoLeavePage() {
            subtitlesElement.style.display = 'none';
            if (usingASSRenderer && videoElement.webkitDisplayingFullscreen !== true) {
                return;
            }

            if (createNativeTrack() || !usingASSRenderer || selectedTrackId === null || selectedSubtitleText === null) {
                return;
            }

            var requestId = selectionRequestId;
            var text = selectedSubtitleText;
            Promise.resolve()
                .then(function() {
                    return subtitlesParser.parse(subtitlesConverter.convertASS(text));
                })
                .then(function(cues) {
                    if (requestId === selectionRequestId && usingASSRenderer && videoElement.webkitDisplayingFullscreen === true && nativeTextTrack === null) {
                        nativeASSCues = cues;
                        createNativeTrack();
                    }
                })
                .catch(function(error) {
                    console.warn('Failed to convert ASS subtitles for native playback', error);
                });
        }
        function onVideoReturnToPage() {
            removeNativeTrack();
            subtitlesElement.style.display = '';
        }
        if (videoElement) {
            videoElement.addEventListener('webkitbeginfullscreen', onVideoLeavePage);
            videoElement.addEventListener('webkitendfullscreen', onVideoReturnToPage);
            videoElement.addEventListener('enterpictureinpicture', onVideoLeavePage);
            videoElement.addEventListener('leavepictureinpicture', onVideoReturnToPage);
        }

        var videoState = {
            time: null,
            paused: false,
            buffering: false,
            lastSyncAt: null,
            minTime: -Infinity,
            playbackSpeed: 1
        };
        var rafId = null;
        var lastTimeIndex = null;
        var forceRender = false;
        var cuesByTime = null;
        var events = new EventEmitter();
        var destroyed = false;
        var tracks = [];
        var selectedTrackId = null;
        var delay = null;
        var size = 100;
        var subtitlesOffset = 0;
        var offset = 0;
        var offsetMinimum = 0;
        var textColor = 'rgb(255, 255, 255)';
        var backgroundColor = 'rgba(0, 0, 0, 0)';
        var outlineColor = 'rgb(34, 34, 34)';
        var bold = false;
        var opacity = 1;
        var preview = [];
        var assSubtitlesStylingEnabled = false;
        var assSubtitlesStylingActive = false;
        var videoAssSubtitlesStylingActive = false;
        var usingASSRenderer = false;
        var selectedSubtitleText = null;
        var selectionRequestId = 0;
        var embeddedASSSources = [];
        var videoSubtitleTracks = [];
        var videoSelectedSubtitlesTrackId = null;
        var selectedEmbeddedASSTrackId = null;
        var embeddedASSWindow = null;
        var embeddedSubtitlesOpacity = 1;
        var nativeAssSubtitlesSupported = options.shellTransport &&
            options.shellTransport.capabilities &&
            options.shellTransport.capabilities.nativeAssSubtitles === true;
        var nativeAssTrackId = null;
        var pendingNativeAss = null;
        var abandonedNativeAssTitles = [];
        var removingNativeAssTrackIds = [];

        var observedProps = {
            subtitlesOffset: false,
            subtitlesOffsetMinimum: false,
            extraSubtitlesTracks: false,
            selectedExtraSubtitlesTrackId: false,
            extraSubtitlesDelay: false,
            extraSubtitlesSize: false,
            extraSubtitlesOffset: false,
            extraSubtitlesTextColor: false,
            extraSubtitlesBackgroundColor: false,
            extraSubtitlesOutlineColor: false,
            extraSubtitlesBold: false,
            extraSubtitlesOpacity: false,
            extraSubtitlesPreview: false,
            assSubtitlesStylingActive: false,
        };

        function getEffectiveSubtitlesOffset(baseOffset) {
            return Math.max(baseOffset, offsetMinimum);
        }
        function applySubtitlesOffsetMinimum() {
            if (Video.manifest.props.includes('subtitlesOffset')) {
                video.dispatch({
                    type: 'setProp',
                    propName: 'subtitlesOffset',
                    propValue: getEffectiveSubtitlesOffset(subtitlesOffset),
                });
            }
            forceRender = true;
            renderSubtitles();
        }

        function getCurrentTime() {
            if (videoState.time === null || !isFinite(videoState.time)) {
                return null;
            }
            if (videoState.paused || videoState.buffering || videoState.lastSyncAt === null) {
                return videoState.time;
            }
            return Math.max(videoState.time + (Date.now() - videoState.lastSyncAt) * videoState.playbackSpeed, videoState.minTime);
        }
        function startRenderLoop() {
            if (rafId !== null) {
                return;
            }
            (function loop() {
                renderSubtitles();
                rafId = requestAnimationFrame(loop);
            })();
        }
        function stopRenderLoop() {
            if (rafId !== null) {
                cancelAnimationFrame(rafId);
                rafId = null;
            }
        }
        function createPositionedCuesElement(linePercentage) {
            var layer = document.createElement('div');
            layer.style.position = 'absolute';
            layer.style.top = '0';
            layer.style.right = '0';
            layer.style.bottom = '0';
            layer.style.left = '0';
            layer.style.display = 'flex';
            layer.style.flexDirection = 'column';

            var spacer = document.createElement('div');
            spacer.style.height = linePercentage + '%';
            layer.appendChild(spacer);

            var cuesElement = document.createElement('div');
            cuesElement.style.flexShrink = '0';
            cuesElement.style.display = 'flex';
            cuesElement.style.alignItems = 'flex-end';
            layer.appendChild(cuesElement);
            subtitlesElement.appendChild(layer);
            return cuesElement;
        }
        function renderSubtitles() {
            var time = getCurrentTime();

            if (usingASSRenderer) {
                if (time !== null) {
                    assRenderer.setTime(time);
                }
                return;
            }

            if (cuesByTime === null || time === null) {
                if (lastTimeIndex !== null) {
                    while (subtitlesElement.hasChildNodes()) {
                        subtitlesElement.removeChild(subtitlesElement.lastChild);
                    }
                    lastTimeIndex = null;
                }
                forceRender = false;
                return;
            }

            var timeIndex = binarySearchUpperBound(cuesByTime.times, time - delay);
            if (timeIndex === lastTimeIndex && !forceRender) {
                return;
            }
            lastTimeIndex = timeIndex;
            forceRender = false;

            while (subtitlesElement.hasChildNodes()) {
                subtitlesElement.removeChild(subtitlesElement.lastChild);
            }

            if (timeIndex === -1) {
                return;
            }

            subtitlesElement.style.bottom = getEffectiveSubtitlesOffset(offset) + '%';
            subtitlesElement.style.opacity = opacity;
            var topCuesElement = document.createElement('div');
            topCuesElement.style.position = 'absolute';
            topCuesElement.style.top = '3%';
            topCuesElement.style.right = '0';
            topCuesElement.style.left = '0';
            var bottomCuesElement = document.createElement('div');
            bottomCuesElement.style.position = 'absolute';
            bottomCuesElement.style.bottom = '0';
            bottomCuesElement.style.right = '0';
            bottomCuesElement.style.left = '0';
            subtitlesElement.appendChild(topCuesElement);
            subtitlesElement.appendChild(bottomCuesElement);
            var positionedCuesElements = new Map();
            subtitlesRenderer.render(cuesByTime, timeIndex).forEach(function(cueNode) {
                cueNode.style.display = 'inline-block';
                cueNode.style.padding = '0.2em';
                cueNode.style.whiteSpace = 'pre-wrap';
                var fontSizeMultiplier = window.screen720p ? 1.538 : 1;
                cueNode.style.fontSize = Math.floor((size / 25) * fontSizeMultiplier) + 'vmin';
                cueNode.style.color = textColor;
                cueNode.style.backgroundColor = backgroundColor;
                cueNode.style.fontWeight = bold ? 'bold' : 'normal';
                cueNode.style.textShadow = '-0.15rem -0.15rem 0.15rem ' + outlineColor + ', 0px -0.15rem 0.15rem ' + outlineColor + ', 0.15rem -0.15rem 0.15rem ' + outlineColor + ', -0.15rem 0px 0.15rem ' + outlineColor + ', 0.15rem 0px 0.15rem ' + outlineColor + ', -0.15rem 0.15rem 0.15rem ' + outlineColor + ', 0px 0.15rem 0.15rem ' + outlineColor + ', 0.15rem 0.15rem 0.15rem ' + outlineColor;
                var cuesElement = cueNode.subtitlesTop ? topCuesElement : bottomCuesElement;
                var position = cueNode.subtitlesLinePosition;
                if (position !== null) {
                    if (!positionedCuesElements.has(position.line)) {
                        positionedCuesElements.set(position.line, {
                            row: createPositionedCuesElement(position.line),
                            lanes: new Map()
                        });
                    }
                    var positionedCues = positionedCuesElements.get(position.line);
                    var align = position.align;
                    if (!positionedCues.lanes.has(align)) {
                        var lane = document.createElement('div');
                        lane.style.flex = '1';
                        lane.style.minWidth = '0';
                        lane.style.overflowWrap = 'break-word';
                        lane.style.textAlign = align === 'middle' ? 'center' : align;
                        lane.style.order = align === 'left' || align === 'start' ? '-1' :
                            align === 'right' || align === 'end' ? '1' : '0';
                        positionedCues.row.appendChild(lane);
                        positionedCues.lanes.set(align, lane);
                    }
                    cuesElement = positionedCues.lanes.get(align);
                    cueNode.style.boxSizing = 'border-box';
                    cueNode.style.maxWidth = '100%';
                }
                cuesElement.appendChild(cueNode);
                cuesElement.appendChild(document.createElement('br'));
            });
        }
        function setPreview() {
            if (cuesByTime === null || videoState.time === null || !isFinite(videoState.time)) {
                return;
            }

            const currentTime = videoState.time - delay;
            const startInterval = currentTime - PREVIEW_INTERVAL;
            const endInterval = currentTime + PREVIEW_INTERVAL;

            preview = cuesByTime.cues.filter((cue) => cue.startTime >= startInterval && cue.endTime <= endInterval).map(({ startTime, endTime, text }) => ({
                startTime,
                endTime,
                text,
                isCurrent: startTime <= currentTime && endTime >= currentTime
            }));
            onPropChanged('extraSubtitlesPreview');
        }
        function onVideoError(error) {
            events.emit('error', error);
            if (error.critical) {
                command('unload');
            }
        }
        function onVideoPropEvent(eventName, propName, propValue) {
            switch (propName) {
                case 'time': {
                    var extrapolatedTime = getCurrentTime();
                    var timeBehind = extrapolatedTime - propValue;
                    var isTimeJitter = !videoState.paused && !videoState.buffering && propValue !== null && extrapolatedTime !== null && timeBehind > 0 && timeBehind < MAX_TIME_JITTER;
                    videoState.minTime = isTimeJitter ? extrapolatedTime : -Infinity;
                    videoState.time = propValue;
                    videoState.lastSyncAt = Date.now();
                    if (usingASSRenderer) {
                        assRenderer.setTime(getCurrentTime(), true);
                    }
                    if (embeddedASSWindow) {
                        updateEmbeddedASSWindow(propValue);
                    }
                    setPreview();
                    break;
                }
                case 'assSubtitlesStylingActive': {
                    videoAssSubtitlesStylingActive = propValue === true;
                    break;
                }
                case 'subtitlesTracks': {
                    videoSubtitleTracks = Array.isArray(propValue) ? propValue : [];
                    updateNativeASSTrack(propValue);
                    break;
                }
                case 'selectedSubtitlesTrackId': {
                    videoSelectedSubtitlesTrackId = propValue;
                    break;
                }
                case 'paused': {
                    if (propValue && !videoState.paused && !videoState.buffering && videoState.lastSyncAt !== null && videoState.time !== null) {
                        videoState.time = getCurrentTime();
                        videoState.lastSyncAt = Date.now();
                    } else if (!propValue && videoState.paused) {
                        videoState.lastSyncAt = Date.now();
                    }
                    videoState.paused = propValue;
                    break;
                }
                case 'buffering': {
                    if (propValue && !videoState.buffering && !videoState.paused && videoState.lastSyncAt !== null && videoState.time !== null) {
                        videoState.time = getCurrentTime();
                        videoState.lastSyncAt = Date.now();
                    } else if (!propValue && videoState.buffering) {
                        videoState.lastSyncAt = Date.now();
                    }
                    videoState.buffering = propValue;
                    break;
                }
                case 'playbackSpeed': {
                    if (propValue !== null && isFinite(propValue)) {
                        if (!videoState.paused && !videoState.buffering && videoState.lastSyncAt !== null && videoState.time !== null) {
                            videoState.time = getCurrentTime();
                            videoState.lastSyncAt = Date.now();
                        }
                        videoState.playbackSpeed = propValue;
                    }
                    break;
                }
            }

            events.emit(eventName, propName, getProp(propName, propValue));

            if (propName === 'selectedSubtitlesTrackId' && propValue !== null && selectedTrackId !== null && nativeTextTrack === null && !isNativeASSSelection(propValue)) {
                setProp('selectedExtraSubtitlesTrackId', null);
            }
        }
        function onOtherVideoEvent(eventName) {
            return function() {
                events.emit.apply(events, [eventName].concat(Array.from(arguments)));
            };
        }
        function onPropChanged(propName) {
            if (observedProps[propName]) {
                events.emit('propChanged', propName, getProp(propName, null));
            }
        }
        function onError(error) {
            events.emit('error', error);
            if (error.critical) {
                command('unload');
                video.dispatch({ type: 'command', commandName: 'unload' });
            }
        }
        function setASSSubtitlesStylingActive(value) {
            value = value === true;
            if (assSubtitlesStylingActive !== value) {
                assSubtitlesStylingActive = value;
                onPropChanged('assSubtitlesStylingActive');
            }
        }
        function getNativeASSRawTrackId(trackId) {
            return typeof trackId === 'string' && trackId.startsWith('EMBEDDED_') ?
                trackId.slice('EMBEDDED_'.length) :
                null;
        }
        function removeNativeASSTrack(trackId) {
            var rawTrackId = getNativeASSRawTrackId(trackId);
            if (rawTrackId !== null) {
                if (!removingNativeAssTrackIds.includes(trackId)) {
                    removingNativeAssTrackIds.push(trackId);
                }
                options.shellTransport.send('mpv-command', ['sub-remove', rawTrackId]);
            }
        }
        function clearNativeASS() {
            if (pendingNativeAss !== null) {
                clearTimeout(pendingNativeAss.timeout);
                if (!abandonedNativeAssTitles.includes(pendingNativeAss.title)) {
                    abandonedNativeAssTitles.push(pendingNativeAss.title);
                }
                pendingNativeAss = null;
            }
            if (nativeAssTrackId !== null) {
                removeNativeASSTrack(nativeAssTrackId);
                nativeAssTrackId = null;
            }
        }
        function isNativeASSSelection(trackId) {
            return nativeAssTrackId === trackId || removingNativeAssTrackIds.includes(trackId);
        }
        function canDelegateNativeASS(track) {
            return nativeAssSubtitlesSupported &&
                !(Array.isArray(track.fonts) && track.fonts.length > 0) &&
                !(track.availableFonts && Object.keys(track.availableFonts).length > 0);
        }
        function getPublicSubtitleTrack(track) {
            var publicTrack = Object.assign({}, track);
            var source = getEmbeddedASSSource(track);
            if (source !== null && (assSubtitlesStylingEnabled || source.windowed !== true)) {
                publicTrack.ass = true;
            }
            delete publicTrack.nativeExternal;
            delete publicTrack.nativeExternalFilename;
            delete publicTrack.nativeExternalTitle;
            delete publicTrack._hlsSubtitlePlaylistURL;
            delete publicTrack._trackNumber;
            return publicTrack;
        }
        function getEmbeddedSubtitleId(track) {
            if (!track || typeof track._hlsSubtitlePlaylistURL !== 'string') {
                return null;
            }

            var match = track._hlsSubtitlePlaylistURL.match(/(?:^|\/)subtitle(\d+)\.m3u8(?:$|[?#])/i);
            return match === null ? null : match[1];
        }
        function getEmbeddedASSSource(track) {
            var virtualSource = track && embeddedASSSources.find(function(source) { return source.trackId === track.id; });
            if (virtualSource) return virtualSource;
            if (track && typeof track._trackNumber === 'number') {
                return embeddedASSSources.find(function(source) {
                    return source.trackId === 'EMBEDDED_ASS_' + track._trackNumber;
                }) || null;
            }
            var subtitleId = getEmbeddedSubtitleId(track);
            if (subtitleId === null) {
                return null;
            }

            return embeddedASSSources.find(function(source) {
                return String(source.id) === subtitleId;
            }) || null;
        }
        function canLoadEmbeddedASS(track, source) {
            return source !== null && (assSubtitlesStylingEnabled || (source.windowed === true && track.id === source.trackId));
        }
        function hasNativeTwin(subtitleTracks, source) {
            return subtitleTracks.some(function(track) {
                return typeof track._trackNumber === 'number' && 'EMBEDDED_ASS_' + track._trackNumber === source.trackId;
            });
        }
        function isManagedNativeASSTrack(track) {
            return track.id === nativeAssTrackId ||
                removingNativeAssTrackIds.includes(track.id) ||
                (pendingNativeAss !== null && track.nativeExternalTitle === pendingNativeAss.title) ||
                abandonedNativeAssTitles.includes(track.nativeExternalTitle);
        }
        function updateNativeASSTrack(subtitleTracks) {
            if (!Array.isArray(subtitleTracks)) {
                return;
            }

            removingNativeAssTrackIds = removingNativeAssTrackIds.filter(function(trackId) {
                return subtitleTracks.some(function(track) { return track.id === trackId; });
            });
            abandonedNativeAssTitles = abandonedNativeAssTitles.filter(function(title) {
                var abandonedTracks = subtitleTracks.filter(function(track) {
                    return track.nativeExternal && track.nativeExternalTitle === title;
                });
                abandonedTracks.forEach(function(track) {
                    removeNativeASSTrack(track.id);
                });
                return abandonedTracks.length === 0;
            });

            if (pendingNativeAss === null) {
                return;
            }
            var matchingTrack = subtitleTracks.slice().reverse().find(function(track) {
                return track.nativeExternal && track.nativeExternalTitle === pendingNativeAss.title;
            });
            if (!matchingTrack) {
                return;
            }

            var loadedTrack = pendingNativeAss.track;
            clearTimeout(pendingNativeAss.timeout);
            pendingNativeAss = null;
            nativeAssTrackId = matchingTrack.id;
            options.shellTransport.send('mpv-set-prop', ['sid', getNativeASSRawTrackId(nativeAssTrackId)]);
            video.dispatch({
                type: 'setProp',
                propName: 'subtitlesDelay',
                propValue: (delay || 0) / 1000,
            });
            events.emit('extraSubtitlesTrackLoaded', loadedTrack);
        }
        function updateTrackASS(track, isASS) {
            var trackIndex = tracks.findIndex(function(candidate) {
                return candidate.id === track.id;
            });
            if (trackIndex !== -1 && tracks[trackIndex].ass !== isASS) {
                tracks[trackIndex] = Object.assign({}, tracks[trackIndex], { ass: isASS });
                onPropChanged('extraSubtitlesTracks');
            }
        }
        function reportSubtitleError(error, track) {
            onError(Object.assign({}, ERROR.WITH_HTML_SUBTITLES.LOAD_FAILED, {
                error: error,
                track: track,
                critical: false
            }));
        }
        function getSubtitlesData(track, isFallback) {
            var url = isFallback ? track.fallbackUrl : track.url;

            if (!isFallback && typeof track.content === 'string') {
                return Promise.resolve(track.content);
            }
            if (typeof url === 'string') {
                return fetch(url)
                    .then(function(resp) {
                        if (resp.ok) {
                            return resp.arrayBuffer();
                        }

                        throw new Error(resp.status + ' (' + resp.statusText + ')');
                    })
                    .then(function(buffer) {
                        return decodeSubtitles(buffer, track.lang);
                    });
            }
            if (!isFallback && track.buffer instanceof ArrayBuffer) {
                try {
                    return Promise.resolve(decodeSubtitles(track.buffer, track.lang));
                } catch (error) {
                    return Promise.reject(error);
                }
            }

            return Promise.reject(new Error('No `url`, `content` or `buffer` field available for this track'));
        }
        function loadPlainSubtitles(track, text, isASS, currentRequestId) {
            usingASSRenderer = false;
            setASSSubtitlesStylingActive(false);
            subtitlesElement.style.display = isVideoOutsidePage() ? 'none' : '';

            return Promise.resolve()
                .then(function() {
                    return subtitlesConverter.convert(text, isASS ? 'ass' : null);
                })
                .then(function(convertedText) {
                    return subtitlesParser.parse(convertedText);
                })
                .then(function(result) {
                    if (currentRequestId !== selectionRequestId || selectedTrackId !== track.id) {
                        return null;
                    }

                    cuesByTime = result;
                    startRenderLoop();
                    setPreview();
                    if (isVideoOutsidePage() && nativeTextTrack === null) {
                        onVideoLeavePage();
                    }
                    events.emit('extraSubtitlesTrackLoaded', track);
                    return track;
                });
        }
        function fallbackFromASS(error, track, text, currentRequestId) {
            currentRequestId = currentRequestId || selectionRequestId;
            if (!track || currentRequestId !== selectionRequestId || selectedTrackId !== track.id) {
                return Promise.resolve(null);
            }

            reportSubtitleError(error, track);
            assRenderer.destroy();
            return typeof text === 'string' ?
                loadPlainSubtitles(track, text, true, currentRequestId) :
                Promise.resolve(null);
        }
        function clearEmbeddedASS() {
            if (selectedEmbeddedASSTrackId === null) {
                return;
            }

            if (embeddedASSWindow && embeddedASSWindow.controller) embeddedASSWindow.controller.abort();
            if (embeddedASSWindow && embeddedASSWindow.plain) cuesByTime = null;
            embeddedASSWindow = null;
            selectedEmbeddedASSTrackId = null;
            usingASSRenderer = false;
            setASSSubtitlesStylingActive(false);
            assRenderer.destroy();
            subtitlesElement.style.display = '';
            if (selectedTrackId === null) {
                stopRenderLoop();
            }
        }
        function fallbackFromEmbeddedASS(error, track, currentRequestId) {
            currentRequestId = currentRequestId || selectionRequestId;
            if (!track || currentRequestId !== selectionRequestId || selectedEmbeddedASSTrackId !== track.id) {
                return;
            }

            var trackId = selectedEmbeddedASSTrackId;
            reportSubtitleError(error, getPublicSubtitleTrack(track));
            clearEmbeddedASS();
            video.dispatch({
                type: 'setProp',
                propName: 'selectedSubtitlesTrackId',
                propValue: trackId,
            });
        }
        function loadEmbeddedASS(track, source, currentRequestId) {
            var assTrack = Object.assign({}, getPublicSubtitleTrack(track), {
                ass: true,
                codec: source.codec,
                fonts: Array.isArray(source.fonts) ? source.fonts : [],
                url: source.url,
            });

            if (!assSubtitlesStylingEnabled) {
                cuesByTime = null;
                usingASSRenderer = false;
                setASSSubtitlesStylingActive(false);
                subtitlesElement.style.display = '';
                lastTimeIndex = null;
                startRenderLoop();
                embeddedASSWindow = { track: assTrack, source: source, plain: true, ready: false, from: null, to: null, pending: null, controller: null };
                return updateEmbeddedASSWindow(getCurrentTime() || 0);
            }

            cuesByTime = null;
            usingASSRenderer = true;
            setASSSubtitlesStylingActive(false);
            subtitlesElement.style.display = 'none';
            while (subtitlesElement.hasChildNodes()) {
                subtitlesElement.removeChild(subtitlesElement.lastChild);
            }
            lastTimeIndex = null;
            assRenderer.setDelay(0);
            assRenderer.setOpacity(embeddedSubtitlesOpacity);
            startRenderLoop();

            if (source.windowed) {
                embeddedASSWindow = { track: assTrack, source: source, ready: false, from: null, to: null, pending: null, controller: null };
                return updateEmbeddedASSWindow(getCurrentTime() || 0);
            }

            return getSubtitlesData(assTrack, false)
                .then(function(text) {
                    if (currentRequestId !== selectionRequestId || selectedEmbeddedASSTrackId !== track.id) {
                        return null;
                    }

                    return assRenderer.load(assTrack, text);
                })
                .then(function(loadedTrack) {
                    if (currentRequestId !== selectionRequestId || selectedEmbeddedASSTrackId !== track.id) {
                        return null;
                    }
                    if (loadedTrack !== null) {
                        video.dispatch({
                            type: 'setProp',
                            propName: 'selectedSubtitlesTrackId',
                            propValue: null,
                        });
                        setASSSubtitlesStylingActive(true);
                    }
                    return loadedTrack;
                })
                .catch(function(error) {
                    fallbackFromEmbeddedASS(error, assTrack, currentRequestId);
                    return null;
                });
        }
        function updateEmbeddedASSWindow(time) {
            var windowState = embeddedASSWindow;
            if (!windowState || time === null) return;
            time = Math.max(0, time);
            if (windowState.pending && time >= windowState.pending.from && time < windowState.pending.to) return;
            if (!windowState.pending && windowState.from !== null && time >= windowState.from && time < windowState.to - 15000) return;
            if (windowState.controller) windowState.controller.abort();
            var request = { from: Math.floor(time / 30000) * 30000 };
            request.to = request.from + 60000;
            windowState.pending = request;
            var sourceURL = new URL(windowState.source.url);
            sourceURL.searchParams.set('from', request.from);
            sourceURL.searchParams.set('to', request.to);
            windowState.controller = typeof AbortController === 'function' ? new AbortController() : null;
            return fetch(sourceURL.toString(), windowState.controller ? { signal: windowState.controller.signal } : {})
                .then(function(response) {
                    if (!response.ok) throw new Error('Embedded ASS extraction failed (' + response.status + ')');
                    return response.text();
                })
                .then(function(text) {
                    if (embeddedASSWindow !== windowState || windowState.pending !== request) return null;
                    if (windowState.plain) {
                        return Promise.resolve()
                            .then(function() {
                                return subtitlesParser.parse(subtitlesConverter.convert(text, 'ass'));
                            })
                            .catch(function() {
                                return null;
                            })
                            .then(function(result) {
                                if (embeddedASSWindow !== windowState || windowState.pending !== request) return null;
                                cuesByTime = result;
                                forceRender = true;
                                return windowState.track;
                            });
                    }
                    if (windowState.ready) {
                        assRenderer.setTrack(text);
                        return windowState.track;
                    }
                    return assRenderer.load(windowState.track, text);
                })
                .then(function(track) {
                    if (!track || embeddedASSWindow !== windowState || windowState.pending !== request) return;
                    windowState.ready = true;
                    windowState.from = request.from;
                    windowState.to = request.to;
                    windowState.pending = null;
                    windowState.controller = null;
                    if (!windowState.plain) setASSSubtitlesStylingActive(true);
                    events.emit('subtitlesTrackLoaded', getPublicSubtitleTrack(track));
                    updateEmbeddedASSWindow(getCurrentTime());
                })
                .catch(function(error) {
                    if (embeddedASSWindow === windowState && windowState.pending === request) {
                        fallbackFromEmbeddedASS(error, windowState.track);
                    }
                });
        }
        function loadASSSubtitles(track, text, currentRequestId) {
            cuesByTime = null;
            usingASSRenderer = true;
            subtitlesElement.style.display = 'none';
            while (subtitlesElement.hasChildNodes()) {
                subtitlesElement.removeChild(subtitlesElement.lastChild);
            }
            lastTimeIndex = null;
            assRenderer.setDelay(delay);
            assRenderer.setOpacity(opacity);
            startRenderLoop();
            if (isVideoOutsidePage()) {
                onVideoLeavePage();
            }

            return assRenderer.load(track, text)
                .then(function(loadedTrack) {
                    if (currentRequestId !== selectionRequestId || selectedTrackId !== track.id) {
                        return null;
                    }
                    if (loadedTrack !== null) {
                        setASSSubtitlesStylingActive(true);
                        events.emit('extraSubtitlesTrackLoaded', track);
                    }
                    return loadedTrack;
                })
                .catch(function(error) {
                    return fallbackFromASS(error, track, text, currentRequestId);
                });
        }
        function loadWebSubtitles(track, text, isASS, currentRequestId) {
            return isASS && assSubtitlesStylingEnabled ?
                loadASSSubtitles(track, text, currentRequestId) :
                loadPlainSubtitles(track, text, isASS, currentRequestId);
        }
        function delegateNativeASS(track, url, text, currentRequestId) {
            var title = '__stremio_external_ass_' + currentRequestId;
            var pending = {
                track: track,
                title: title,
                timeout: null,
            };
            pending.timeout = setTimeout(function() {
                if (pendingNativeAss !== pending ||
                    currentRequestId !== selectionRequestId ||
                    selectedTrackId !== track.id) {
                    return;
                }

                pendingNativeAss = null;
                abandonedNativeAssTitles.push(title);
                if (typeof text === 'string') {
                    loadWebSubtitles(track, text, true, currentRequestId);
                } else {
                    loadSelectedTrack(track, subtitleTypes.shouldUseASSFallback(track, assSubtitlesStylingEnabled), currentRequestId, true);
                }
            }, NATIVE_ASS_TIMEOUT);
            pendingNativeAss = pending;
            options.shellTransport.send('mpv-command', [
                'sub-add',
                url,
                'auto',
                title,
                track.lang,
            ]);
        }
        function loadSelectedTrack(track, isFallback, currentRequestId, forceWeb) {
            return getSubtitlesData(track, isFallback)
                .then(function(text) {
                    if (currentRequestId !== selectionRequestId || selectedTrackId !== track.id) {
                        return null;
                    }

                    selectedSubtitleText = text;
                    var sourceURL = isFallback ? track.fallbackUrl : track.url;
                    var isASS = subtitleTypes.isASSSubtitleSource(track, text, isFallback);
                    updateTrackASS(track, isASS);
                    if (!forceWeb && canDelegateNativeASS(track) && isASS && typeof sourceURL === 'string') {
                        delegateNativeASS(track, sourceURL, text, currentRequestId);
                        return null;
                    }
                    return loadWebSubtitles(track, text, isASS, currentRequestId);
                })
                .catch(function(error) {
                    if (currentRequestId !== selectionRequestId || selectedTrackId !== track.id) {
                        return null;
                    }
                    if (!isFallback && typeof track.fallbackUrl === 'string') {
                        return loadSelectedTrack(track, true, currentRequestId, forceWeb);
                    }

                    reportSubtitleError(error, track);
                    return null;
                });
        }
        function getProp(propName, videoPropValue) {
            switch (propName) {
                case 'subtitlesOffset': {
                    if (destroyed) {
                        return null;
                    }

                    return subtitlesOffset;
                }
                case 'subtitlesOffsetMinimum': {
                    if (destroyed) {
                        return null;
                    }

                    return offsetMinimum;
                }
                case 'extraSubtitlesTracks': {
                    if (destroyed) {
                        return [];
                    }

                    return tracks.slice();
                }
                case 'selectedExtraSubtitlesTrackId': {
                    if (destroyed) {
                        return null;
                    }

                    return selectedTrackId;
                }
                case 'extraSubtitlesDelay': {
                    if (destroyed) {
                        return null;
                    }

                    return delay;
                }
                case 'extraSubtitlesSize': {
                    if (destroyed) {
                        return null;
                    }

                    return size;
                }
                case 'extraSubtitlesOffset': {
                    if (destroyed) {
                        return null;
                    }

                    return offset;
                }
                case 'extraSubtitlesTextColor': {
                    if (destroyed) {
                        return null;
                    }

                    return textColor;
                }
                case 'extraSubtitlesBackgroundColor': {
                    if (destroyed) {
                        return null;
                    }

                    return backgroundColor;
                }
                case 'extraSubtitlesOutlineColor': {
                    if (destroyed) {
                        return null;
                    }

                    return outlineColor;
                }
                case 'extraSubtitlesBold': {
                    if (destroyed) {
                        return null;
                    }

                    return bold;
                }
                case 'extraSubtitlesOpacity': {
                    if (destroyed) {
                        return null;
                    }

                    return opacity;
                }
                case 'extraSubtitlesPreview': {
                    if (destroyed) {
                        return [];
                    }
                    return preview;
                }
                case 'assSubtitlesStylingActive': {
                    if (destroyed) {
                        return false;
                    }
                    return assSubtitlesStylingActive || videoAssSubtitlesStylingActive;
                }
                case 'subtitlesTracks': {
                    var subtitleTracks = Array.isArray(videoPropValue) ? videoPropValue : videoSubtitleTracks;
                    if (embeddedASSSources.length > 0) {
                        var nativeTracks = subtitleTracks;
                        subtitleTracks = subtitleTracks.concat(embeddedASSSources.filter(function(source) {
                            return source.trackId && (assSubtitlesStylingEnabled || !hasNativeTwin(nativeTracks, source));
                        }).map(function(source) {
                            return { id: source.trackId, lang: source.lang, label: source.label, origin: 'EMBEDDED', embedded: true,
                                mode: selectedEmbeddedASSTrackId === source.trackId ? 'showing' : 'disabled' };
                        }));
                    }
                    if (Array.isArray(subtitleTracks)) {
                        return subtitleTracks.filter(function(track) {
                            if (isManagedNativeASSTrack(track)) {
                                return false;
                            }
                            if (assSubtitlesStylingEnabled && typeof track._trackNumber === 'number' && getEmbeddedASSSource(track) !== null) {
                                return false;
                            }
                            if (!videoElement || !videoElement.textTracks) {
                                return true;
                            }
                            var index = getEmbeddedTrackIndex(track.id);
                            return index === null || !isNativeTextTrack(videoElement.textTracks[index]);
                        }).map(getPublicSubtitleTrack);
                    }

                    return videoPropValue;
                }
                case 'selectedSubtitlesTrackId': {
                    if (selectedEmbeddedASSTrackId !== null) {
                        return selectedEmbeddedASSTrackId;
                    }
                    if (isNativeASSSelection(videoPropValue)) {
                        return null;
                    }
                    if (typeof videoPropValue === 'string' && videoElement && videoElement.textTracks) {
                        var index = getEmbeddedTrackIndex(videoPropValue);
                        return index !== null && isNativeTextTrack(videoElement.textTracks[index]) ? null : videoPropValue;
                    }

                    return videoPropValue;
                }
                default: {
                    return videoPropValue;
                }
            }
        }
        function observeProp(propName) {
            switch (propName) {
                case 'subtitlesTracks':
                case 'selectedSubtitlesTrackId': {
                    observedProps[propName] = true;
                    return false;
                }
                case 'subtitlesOffset':
                case 'subtitlesOffsetMinimum':
                case 'extraSubtitlesTracks':
                case 'selectedExtraSubtitlesTrackId':
                case 'extraSubtitlesDelay':
                case 'extraSubtitlesSize':
                case 'extraSubtitlesOffset':
                case 'extraSubtitlesTextColor':
                case 'extraSubtitlesBackgroundColor':
                case 'extraSubtitlesOutlineColor':
                case 'extraSubtitlesBold':
                case 'extraSubtitlesOpacity':
                case 'extraSubtitlesPreview': {
                    events.emit('propValue', propName, getProp(propName, null));
                    observedProps[propName] = true;
                    return true;
                }
                case 'assSubtitlesStylingActive': {
                    observedProps[propName] = true;
                    if (Video.manifest.props.includes(propName)) {
                        video.dispatch({ type: 'observeProp', propName: propName });
                    } else {
                        events.emit('propValue', propName, getProp(propName, null));
                    }
                    return true;
                }
                default: {
                    return false;
                }
            }
        }
        function setProp(propName, propValue) {
            switch (propName) {
                case 'subtitlesOffset': {
                    if (propValue !== null && isFinite(propValue)) {
                        subtitlesOffset = Math.max(0, Math.min(100, parseInt(propValue, 10)));
                        applySubtitlesOffsetMinimum();
                        onPropChanged('subtitlesOffset');
                    }

                    return true;
                }
                case 'subtitlesOffsetMinimum': {
                    if (propValue !== null && isFinite(propValue)) {
                        var nextOffsetMinimum = Math.max(0, Math.min(100, parseInt(propValue, 10)));
                        if (nextOffsetMinimum !== offsetMinimum) {
                            offsetMinimum = nextOffsetMinimum;
                            applySubtitlesOffsetMinimum();
                            onPropChanged('subtitlesOffsetMinimum');
                        }
                    }

                    return true;
                }
                case 'selectedSubtitlesTrackId': {
                    var selectedVideoTrack = videoSubtitleTracks.find(function(track) {
                        return track.id === propValue;
                    }) || getProp('subtitlesTracks', videoSubtitleTracks).find(function(track) {
                        return track.id === propValue;
                    });
                    var embeddedASSSource = getEmbeddedASSSource(selectedVideoTrack);
                    if (selectedVideoTrack && canLoadEmbeddedASS(selectedVideoTrack, embeddedASSSource)) {
                        if (embeddedASSSource.trackId && embeddedASSSource.trackId !== propValue) {
                            return setProp('selectedSubtitlesTrackId', embeddedASSSource.trackId);
                        }
                        if (selectedEmbeddedASSTrackId === propValue) {
                            return true;
                        }
                        if (selectedTrackId !== null) {
                            setProp('selectedExtraSubtitlesTrackId', null);
                        }
                        var embeddedRequestId = ++selectionRequestId;
                        clearEmbeddedASS();
                        selectedEmbeddedASSTrackId = propValue;
                        video.dispatch({
                            type: 'setProp',
                            propName: 'selectedSubtitlesTrackId',
                            propValue: embeddedASSSource.trackId ? null : propValue,
                        });
                        loadEmbeddedASS(selectedVideoTrack, embeddedASSSource, embeddedRequestId);
                        return true;
                    }
                    if (selectedEmbeddedASSTrackId !== null) {
                        selectionRequestId = selectionRequestId + 1;
                        clearEmbeddedASS();
                    }

                    return false;
                }
                case 'selectedExtraSubtitlesTrackId': {
                    if (propValue === null && selectedTrackId === null && selectedEmbeddedASSTrackId !== null) {
                        return true;
                    }
                    if (propValue !== null && selectedTrackId === propValue) {
                        return true;
                    }
                    if (propValue !== null && selectedEmbeddedASSTrackId !== null) {
                        selectionRequestId = selectionRequestId + 1;
                        clearEmbeddedASS();
                    }
                    clearNativeASS();
                    if (propValue !== null) {
                        video.dispatch({
                            type: 'setProp',
                            propName: 'selectedSubtitlesTrackId',
                            propValue: null,
                        });
                    }
                    var currentRequestId = ++selectionRequestId;
                    removeNativeTrack();
                    nativeASSCues = null;
                    cuesByTime = null;
                    selectedTrackId = null;
                    selectedSubtitleText = null;
                    delay = null;
                    usingASSRenderer = false;
                    setASSSubtitlesStylingActive(false);
                    assRenderer.destroy();
                    subtitlesElement.style.display = '';
                    preview = [];
                    onPropChanged('extraSubtitlesPreview');
                    var selectedTrack = tracks.find(function(track) {
                        return track.id === propValue;
                    });
                    if (!selectedTrack) {
                        stopRenderLoop();
                    }
                    if (selectedTrack) {
                        selectedTrackId = selectedTrack.id;
                        delay = 0;
                        var isFallback = subtitleTypes.shouldUseASSFallback(selectedTrack, assSubtitlesStylingEnabled || canDelegateNativeASS(selectedTrack));
                        var sourceURL = isFallback ? selectedTrack.fallbackUrl : selectedTrack.url;
                        var selectedSourceIsASS = subtitleTypes.isASSSubtitleTrack(Object.assign({}, selectedTrack, {
                            url: sourceURL,
                            fallbackUrl: null,
                        }));
                        if (canDelegateNativeASS(selectedTrack) && selectedSourceIsASS && typeof sourceURL === 'string') {
                            delegateNativeASS(selectedTrack, sourceURL, null, currentRequestId);
                        } else {
                            loadSelectedTrack(selectedTrack, isFallback, currentRequestId, false);
                        }
                    }
                    renderSubtitles();
                    onPropChanged('selectedExtraSubtitlesTrackId');
                    onPropChanged('extraSubtitlesDelay');
                    return true;
                }
                case 'extraSubtitlesDelay': {
                    if (selectedTrackId !== null && propValue !== null && isFinite(propValue)) {
                        delay = parseInt(propValue, 10);
                        assRenderer.setDelay(delay);
                        if (nativeAssTrackId !== null || pendingNativeAss !== null) {
                            video.dispatch({
                                type: 'setProp',
                                propName: 'subtitlesDelay',
                                propValue: delay / 1000,
                            });
                        }
                        if (nativeTextTrack !== null) {
                            createNativeTrack();
                        }
                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesDelay');
                    }

                    return true;
                }
                case 'extraSubtitlesSize': {
                    if (propValue !== null && isFinite(propValue)) {
                        size = Math.max(0, parseInt(propValue, 10));
                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesSize');
                    }

                    return true;
                }
                case 'extraSubtitlesOffset': {
                    if (propValue !== null && isFinite(propValue)) {
                        offset = Math.max(0, Math.min(100, parseInt(propValue, 10)));
                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesOffset');
                    }

                    return true;
                }
                case 'extraSubtitlesTextColor': {
                    if (typeof propValue === 'string') {
                        try {
                            textColor = Color(propValue).rgb().string();
                        } catch (error) {
                            // eslint-disable-next-line no-console
                            console.error('withHTMLSubtitles', error);
                        }

                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesTextColor');
                    }

                    return true;
                }
                case 'extraSubtitlesBackgroundColor': {
                    if (typeof propValue === 'string') {
                        try {
                            backgroundColor = Color(propValue).rgb().string();
                        } catch (error) {
                            // eslint-disable-next-line no-console
                            console.error('withHTMLSubtitles', error);
                        }

                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesBackgroundColor');
                    }

                    return true;
                }
                case 'extraSubtitlesOutlineColor': {
                    if (typeof propValue === 'string') {
                        try {
                            outlineColor = Color(propValue).rgb().string();
                        } catch (error) {
                            // eslint-disable-next-line no-console
                            console.error('withHTMLSubtitles', error);
                        }

                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesOutlineColor');
                    }

                    return true;
                }
                case 'extraSubtitlesBold': {
                    if (typeof propValue === 'boolean') {
                        bold = propValue;
                        forceRender = true;
                        renderSubtitles();
                        onPropChanged('extraSubtitlesBold');
                    }

                    return true;
                }
                case 'extraSubtitlesOpacity': {
                    if (typeof propValue === 'number') {
                        try {
                            opacity = Math.min(Math.max(propValue / 100, 0), 1);
                        } catch (error) {
                            // eslint-disable-next-line no-console
                            console.error('withHTMLSubtitles', error);
                        }

                        forceRender = true;
                        renderSubtitles();
                        assRenderer.setOpacity(opacity);
                        onPropChanged('extraSubtitlesOpacity');
                    }

                    return true;
                }
                case 'subtitlesOpacity': {
                    if (typeof propValue === 'number') {
                        embeddedSubtitlesOpacity = Math.min(Math.max(propValue / 100, 0), 1);
                        if (selectedEmbeddedASSTrackId !== null) {
                            assRenderer.setOpacity(embeddedSubtitlesOpacity);
                        }
                    }

                    return false;
                }
                default: {
                    return false;
                }
            }
        }
        function command(commandName, commandArgs) {
            switch (commandName) {
                case 'addEmbeddedASSSources': {
                    if (commandArgs && Array.isArray(commandArgs.sources)) {
                        embeddedASSSources = embeddedASSSources.concat(commandArgs.sources);
                        if (assSubtitlesStylingEnabled && embeddedASSSources.length > 0) {
                            assRenderer.preload();
                        }
                        onPropChanged('subtitlesTracks');
                        var selectedNativeTrack = videoSubtitleTracks.find(function(track) {
                            return track.id === videoSelectedSubtitlesTrackId;
                        });
                        if (assSubtitlesStylingEnabled && selectedEmbeddedASSTrackId === null && getEmbeddedASSSource(selectedNativeTrack) !== null) {
                            setProp('selectedSubtitlesTrackId', selectedNativeTrack.id);
                        }
                    }
                    return true;
                }
                case 'addEmbeddedASSFonts': {
                    if (commandArgs && Array.isArray(commandArgs.fonts)) {
                        embeddedASSSources = embeddedASSSources.map(function(source) {
                            return source.windowed ? Object.assign({}, source, { fonts: commandArgs.fonts }) : source;
                        });
                        if (embeddedASSWindow !== null && !embeddedASSWindow.plain) {
                            assRenderer.addFonts(commandArgs.fonts);
                        }
                    }
                    return true;
                }
                case 'addExtraSubtitlesTracks': {
                    if (commandArgs && Array.isArray(commandArgs.tracks)) {
                        var seenIds = new Set();
                        var seenUrls = new Set();
                        tracks = tracks
                            .concat(commandArgs.tracks.map(function(track) {
                                return Object.assign({}, track, {
                                    ass: subtitleTypes.isASSSubtitleTrack(track),
                                });
                            }))
                            .filter(function(track) {
                                var originalUrl = getOriginalUrl(track);
                                var duplicate = seenIds.has(track.id) || (typeof track.url === 'string' && seenUrls.has(originalUrl));
                                // Even a filtered track can be the first match for a later ID or URL.
                                seenIds.add(track.id);
                                seenUrls.add(originalUrl);

                                return !duplicate &&
                                    typeof track.id === 'string' &&
                                    typeof track.lang === 'string' &&
                                    typeof track.label === 'string' &&
                                    typeof track.origin === 'string' &&
                                    !track.embedded;
                            });
                        onPropChanged('extraSubtitlesTracks');
                        if (assSubtitlesStylingEnabled && tracks.some(function(track) { return track.ass; })) {
                            assRenderer.preload();
                        }
                    }

                    return true;
                }
                case 'addLocalSubtitles': {
                    if (commandArgs && typeof commandArgs.filename === 'string' && commandArgs.buffer instanceof ArrayBuffer) {
                        var id = 'LOCAL_' + tracks
                            .filter(function(track) { return track.local; })
                            .length;

                        var track = {
                            id: id,
                            url: null,
                            buffer: commandArgs.buffer,
                            filename: commandArgs.filename,
                            lang: 'local',
                            label: commandArgs.filename,
                            origin: 'LOCAL',
                            local: true,
                            embedded: false,
                            ass: subtitleTypes.isASSSubtitleTrack({ filename: commandArgs.filename }),
                        };

                        tracks.push(track);

                        onPropChanged('extraSubtitlesTracks');
                        events.emit('extraSubtitlesTrackAdded', track);
                    }

                    return true;
                }
                case 'load': {
                    command('unload');
                    assSubtitlesStylingEnabled = commandArgs.assSubtitlesStyling === true;
                    embeddedASSSources = commandArgs.stream && Array.isArray(commandArgs.stream._embeddedASSSources) ?
                        commandArgs.stream._embeddedASSSources
                        :
                        [];
                    if (commandArgs.stream && Array.isArray(commandArgs.stream.subtitles)) {
                        command('addExtraSubtitlesTracks', {
                            tracks: commandArgs.stream.subtitles.map(function(track) {
                                return Object.assign({}, track, {
                                    label: typeof track.label === 'string' ? track.label : track.lang,
                                    origin: 'EXCLUSIVE',
                                    exclusive: true,
                                    embedded: false
                                });
                            })
                        });
                    }

                    return false;
                }
                case 'unload': {
                    selectionRequestId = selectionRequestId + 1;
                    clearNativeASS();
                    abandonedNativeAssTitles = [];
                    removingNativeAssTrackIds = [];
                    removeNativeTrack();
                    nativeASSCues = null;
                    stopRenderLoop();
                    lastTimeIndex = null;
                    cuesByTime = null;
                    tracks = [];
                    selectedTrackId = null;
                    selectedSubtitleText = null;
                    embeddedASSSources = [];
                    videoSubtitleTracks = [];
                    videoSelectedSubtitlesTrackId = null;
                    selectedEmbeddedASSTrackId = null;
                    embeddedSubtitlesOpacity = 1;
                    delay = null;
                    usingASSRenderer = false;
                    setASSSubtitlesStylingActive(false);
                    assRenderer.destroy();
                    subtitlesElement.style.display = '';
                    preview = [];
                    renderSubtitles();
                    onPropChanged('extraSubtitlesTracks');
                    onPropChanged('selectedExtraSubtitlesTrackId');
                    onPropChanged('extraSubtitlesDelay');
                    onPropChanged('extraSubtitlesPreview');
                    return false;
                }
                case 'destroy': {
                    command('unload');
                    destroyed = true;
                    if (videoElement) {
                        videoElement.removeEventListener('webkitbeginfullscreen', onVideoLeavePage);
                        videoElement.removeEventListener('webkitendfullscreen', onVideoReturnToPage);
                        videoElement.removeEventListener('enterpictureinpicture', onVideoLeavePage);
                        videoElement.removeEventListener('leavepictureinpicture', onVideoReturnToPage);
                    }
                    onPropChanged('subtitlesOffset');
                    onPropChanged('subtitlesOffsetMinimum');
                    onPropChanged('extraSubtitlesSize');
                    onPropChanged('extraSubtitlesOffset');
                    onPropChanged('extraSubtitlesTextColor');
                    onPropChanged('extraSubtitlesBackgroundColor');
                    onPropChanged('extraSubtitlesOutlineColor');
                    onPropChanged('extraSubtitlesBold');
                    onPropChanged('extraSubtitlesOpacity');
                    onPropChanged('extraSubtitlesPreview');
                    onPropChanged('assSubtitlesStylingActive');
                    video.dispatch({ type: 'command', commandName: 'destroy' });
                    events.removeAllListeners();
                    containerElement.removeChild(subtitlesElement);
                    return true;
                }
                default: {
                    return false;
                }
            }
        }

        this.on = function(eventName, listener) {
            if (destroyed) {
                throw new Error('Video is destroyed');
            }

            events.on(eventName, listener);
        };
        this.dispatch = function(action) {
            if (destroyed) {
                throw new Error('Video is destroyed');
            }

            if (action) {
                action = deepFreeze(cloneDeep(action));
                switch (action.type) {
                    case 'observeProp': {
                        if (observeProp(action.propName)) {
                            return;
                        }

                        break;
                    }
                    case 'setProp': {
                        if (setProp(action.propName, action.propValue)) {
                            return;
                        }

                        break;
                    }
                    case 'command': {
                        if (command(action.commandName, action.commandArgs)) {
                            return;
                        }

                        break;
                    }
                }
            }

            video.dispatch(action);
        };
    }

    VideoWithHTMLSubtitles.canPlayStream = function(stream) {
        return Video.canPlayStream(stream);
    };

    VideoWithHTMLSubtitles.manifest = {
        name: Video.manifest.name + 'WithHTMLSubtitles',
        external: Video.manifest.external,
        props: Video.manifest.props.concat(['subtitlesOffsetMinimum', 'extraSubtitlesTracks', 'selectedExtraSubtitlesTrackId', 'extraSubtitlesDelay', 'extraSubtitlesSize', 'extraSubtitlesOffset', 'extraSubtitlesTextColor', 'extraSubtitlesBackgroundColor', 'extraSubtitlesOutlineColor', 'extraSubtitlesBold', 'extraSubtitlesOpacity', 'extraSubtitlesPreview', 'assSubtitlesStylingActive'])
            .filter(function(value, index, array) { return array.indexOf(value) === index; }),
        commands: Video.manifest.commands.concat(['load', 'unload', 'destroy', 'addExtraSubtitlesTracks', 'addLocalSubtitles', 'addEmbeddedASSSources', 'addEmbeddedASSFonts'])
            .filter(function(value, index, array) { return array.indexOf(value) === index; }),
        events: Video.manifest.events.concat(['propValue', 'propChanged', 'error', 'extraSubtitlesTrackLoaded', 'extraSubtitlesTrackAdded'])
            .filter(function(value, index, array) { return array.indexOf(value) === index; })
    };

    return VideoWithHTMLSubtitles;
}

module.exports = withHTMLSubtitles;
