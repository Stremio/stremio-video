var EventEmitter = require('eventemitter3');
var cloneDeep = require('lodash.clonedeep');
var deepFreeze = require('deep-freeze');
var ERROR = require('../error');
var getTracksData = require('../tracksData');
var getContentType = require('../HTMLVideo/getContentType');

var HLS_SOURCE_TYPE = 'application/vnd.apple.mpegurl';
var HLS_CONTENT_TYPES = [HLS_SOURCE_TYPE, 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];

// Cold live manifests can take several seconds before their first response.
var SOURCE_TYPE_TIMEOUT = 20000;

function isHlsContentType(contentType) {
    return typeof contentType === 'string' &&
        HLS_CONTENT_TYPES.indexOf(contentType.split(';')[0].trim().toLowerCase()) !== -1;
}

// webOS only treats a URL as HLS from its path suffix or an explicit source type,
// so extensionless HTTP(S) URLs need their content type before playback starts.
// Torrent and streaming server URLs are skipped, except for its header proxy.
function needsSourceType(stream, streamingServerURL) {
    if (typeof stream.infoHash === 'string') {
        return false;
    }

    try {
        var streamURL = new URL(stream.url);

        if (streamURL.protocol !== 'http:' && streamURL.protocol !== 'https:') {
            return false;
        }

        if (streamURL.pathname.split('/').pop().indexOf('.') !== -1) {
            return false;
        }

        return typeof streamingServerURL !== 'string' ||
            new URL(streamingServerURL).origin !== streamURL.origin ||
            streamURL.pathname.indexOf('/proxy/') === 0;
    } catch (_error) {
        return false;
    }
}

function luna(params, call, fail, method) {
    if (call) params.onSuccess = call || function() {};

    params.onFailure = function (result) {
        // eslint-disable-next-line no-console
        console.log('WebOS', (params.method || method) + ' [fail][' + result.errorCode + '] ' + result.errorText );

        // eslint-disable-next-line no-console
        console.log('fail result', JSON.stringify(result));

        if (fail) fail();
    };

    window.webOS.service.request(method || 'luna://com.webos.media', params);
}

var webOsColors = ['none', 'black', 'white', 'yellow', 'red', 'green', 'blue'];
var stremioColors = {
    // rgba
    'rgba(0, 0, 0, 0)': 'none',
    'rgba(0, 0, 0, 255)': 'black',
    'rgba(255, 255, 255, 255)': 'white',
    'rgba(255, 255, 0, 255)': 'yellow',
    'rgba(255, 0, 0, 255)': 'red',
    'rgba(0, 255, 0, 255)': 'green',
    'rgba(0, 0, 255, 255)': 'blue',
    // rgba case 2
    'rgba(0, 0, 0, 1)': 'black',
    'rgba(255, 255, 255, 1)': 'white',
    'rgba(255, 255, 0, 1)': 'yellow',
    'rgba(255, 0, 0, 1)': 'red',
    'rgba(0, 255, 0, 1)': 'green',
    'rgba(0, 0, 255, 1)': 'blue',
    // rgb
    'rgb(0, 0, 0)': 'black',
    'rgb(255, 255, 255)': 'white',
    'rgb(255, 255, 0)': 'yellow',
    'rgb(255, 0, 0)': 'red',
    'rgb(0, 255, 0)': 'green',
    'rgb(0, 0, 255)': 'blue',
    // 8-digit hex
    '#000000FF': 'black',
    '#FFFFFFFF': 'white',
    '#FFFF00FF': 'yellow',
    '#FF0000FF': 'red',
    '#00FF00FF': 'green',
    '#0000FFFF': 'blue',
    // 6-digit hex
    '#000000': 'black',
    '#FFFFFF': 'white',
    '#FFFF00': 'yellow',
    '#FF0000': 'red',
    '#00FF00': 'green',
    '#0000FF': 'blue'
};

function stremioSubOffsets(offset) {
    if (offset <= 0) {
        return -3;
    } else if (offset <= 5) {
        return -2;
    } else if (offset <= 10) {
        return 0;
    } else if (offset <= 15) {
        return 2;
    } else if (offset <= 20) {
        return 4;
    }
    return false;
}

function stremioSubSizes(size) {
    if (size <= 25) {
        return 0;
    } else if (size <= 100) {
        return 1;
    } else if (size <= 125) {
        return 2;
    } else if (size <= 150) {
        return 3;
    } else if (size <= 200) {
        return 4;
    }
    return false;
}

var device = {
    unsupportedAudio: ['DTS', 'TRUEHD'],
    unsupportedSubs: ['HDMV/PGS', 'VOBSUB']
};

var fetchedDeviceInfo = false;

function retrieveDeviceInfo() {
    if (fetchedDeviceInfo) {
        return;
    }
    window.webOS.service.request('luna://com.webos.service.config', {
        method: 'getConfigs',
        parameters: {
            'configNames': [
                'tv.model.edidType'
            ]
        },
        onSuccess: function (result) {
            if (((result || {}).configs || {})['tv.model.edidType']) {
                fetchedDeviceInfo = true;
                var edidType = result.configs['tv.model.edidType'].toLowerCase();
                if (edidType.includes('dts')) {
                    device.unsupportedAudio = device.unsupportedAudio.filter(function(e) {
                        return e !== 'DTS';
                    });
                }
                if (edidType.includes('truehd')) {
                    device.unsupportedAudio = device.unsupportedAudio.filter(function(e) {
                        return e !== 'TRUEHD';
                    });
                }
            }
        },
        onFailure: function (err) {
            // eslint-disable-next-line no-console
            console.log('could not get deviceInfo', err);
        }
    });
}

function WebOsVideo(options) {

    options = options || {};

    var containerElement = options.containerElement;
    if (!(containerElement instanceof HTMLElement)) {
        throw new Error('Container element required to be instance of HTMLElement');
    }

    var isLoaded = null;

    var subSize = 75;

    var disabledSubs = true;

    var pendingSubtitlesEnabled = null;

    var pendingSubtitlesTrack = null;

    var subtitlesTrackTimer = null;

    var pendingAudioTrack = null;

    var sourceStarted = false;

    var startSeekPending = false;

    var mediaIdTimer = null;

    var activeMediaId = null;

    var previousMediaId = null;

    var sourceStartupPending = false;

    var sourceTypeRequest = null;

    var sourceElement = null;

    var currentSubTrack = false;

    var currentAudioTrack = false;

    var textTracks = [];

    var audioTracks = [];

    var _count_message = 0;

    var subStyles = {
        color: 'white',
        font_size: 1,
        bg_color: 'none',
        position: -1,
        bg_opacity: 0,
        char_opacity: 255
    };

    var getUsableMediaId = function () {
        var mediaId = String(videoElement.mediaId || '').trim();
        return mediaId && mediaId !== '<invalid mediaId>' ? mediaId : null;
    };

    var getActiveMediaId = function () {
        var mediaId = getUsableMediaId();
        return mediaId && mediaId === activeMediaId ? mediaId : null;
    };

    var applyPendingSubtitlesToggle = function (onSuccess, onFailure) {
        if (pendingSubtitlesEnabled === null) return;

        var mediaId = getActiveMediaId();
        if (!mediaId) return;

        var enabled = pendingSubtitlesEnabled;
        pendingSubtitlesEnabled = null;
        luna({
            method: 'setSubtitleEnable',
            parameters: {
                'mediaId': mediaId,
                'enable': enabled
            }
        }, onSuccess, onFailure);
    };

    var toggleSubtitles = function (status, onSuccess, onFailure) {
        disabledSubs = !status;
        pendingSubtitlesEnabled = status;
        applyPendingSubtitlesToggle(onSuccess, onFailure);
    };

    var clearMediaIdTimer = function () {
        if (mediaIdTimer !== null) {
            clearInterval(mediaIdTimer);
            mediaIdTimer = null;
        }
    };

    var finishSourceStartup = function () {
        if (!sourceStartupPending) return;
        sourceStartupPending = false;
        retrieveExtendedTracks(stream);
        retrieveDeviceInfo();
        try {
            videoElement.play();
        } catch (_error) {}
    };

    var waitForMediaId = function () {
        var attempts = 0;
        clearMediaIdTimer();
        mediaIdTimer = setInterval(function () {
            var mediaId = getUsableMediaId();
            if (!mediaId) {
                previousMediaId = null;
            } else if (mediaId !== previousMediaId) {
                activeMediaId = mediaId;
                clearMediaIdTimer();
                finishSourceStartup();
                applyPendingSubtitlesToggle();
                applyPendingSubtitlesTrack();
                applyPendingAudioTrack();
                return;
            }
            attempts++;
            if (attempts > 4) {
                finishSourceStartup();
            }
        }, 300);
    };

    var styleElement = document.createElement('style');
    containerElement.appendChild(styleElement);
    styleElement.sheet.insertRule('video::cue { font-size: 4vmin; color: rgb(255, 255, 255); background-color: rgba(0, 0, 0, 0); text-shadow: rgb(34, 34, 34) 1px 1px 0.1em; }');
    var videoElement = document.createElement('video');
    videoElement.style.width = '100%';
    videoElement.style.height = '100%';
    videoElement.style.backgroundColor = 'black';
    // videoElement.crossOrigin = 'anonymous';
    videoElement.controls = false;
    videoElement.onerror = function() {
        onVideoError();
    };
    videoElement.onended = function() {
        onEnded();
    };
    videoElement.onpause = function() {
        onPropChanged('paused');
    };
    videoElement.onplay = function() {
        onPropChanged('paused');
    };
    videoElement.ontimeupdate = function() {
        onPropChanged('time');
        onPropChanged('buffered');
    };
    videoElement.ondurationchange = function() {
        onPropChanged('duration');
    };
    videoElement.onwaiting = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onseeking = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onseeked = function() {
        startSeekPending = false;
        applyPendingSubtitlesTrack();
        applyPendingAudioTrack();
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onstalled = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onplaying = function() {
        sourceStarted = true;
        applyPendingSubtitlesTrack();
        applyPendingAudioTrack();
        onPropChanged('buffering');
        onPropChanged('buffered');
        if (!isLoaded) {
            isLoaded = true;
            onPropChanged('loaded');
        }
    };
    videoElement.oncanplay = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.canplaythrough = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onloadeddata = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onloadedmetadata = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
        if (startTime) {
            startSeekPending = true;
            setProp('time', startTime);
        }
    };
    videoElement.onvolumechange = function() {
        onPropChanged('volume');
        onPropChanged('muted');
    };
    videoElement.onratechange = function() {
        onPropChanged('playbackSpeed');
    };
    videoElement.textTracks.onchange = function() {
        onPropChanged('subtitlesTracks');
        onPropChanged('selectedSubtitlesTrackId');
        onCueChange();
        Array.from(videoElement.textTracks).forEach(function(track) {
            track.oncuechange = onCueChange;
        });
    };
    if (videoElement.audioTracks) {
        videoElement.audioTracks.addEventListener('addtrack', updateNativeAudioTracks);
    }
    containerElement.appendChild(videoElement);

    var lastSubColor = null;
    var lastSubBgColor = null;
    var lastPlaybackSpeed = 1;

    var events = new EventEmitter();
    var destroying = false;
    var destroyed = false;
    var stream = null;
    var startTime = null;
    var subtitlesOffset = 0;
    var subtitlesOpacity = 100;
    var observedProps = {
        stream: false,
        loaded: false,
        paused: false,
        time: false,
        duration: false,
        buffering: false,
        buffered: false,
        subtitlesTracks: false,
        selectedSubtitlesTrackId: false,
        subtitlesOffset: false,
        subtitlesSize: false,
        subtitlesTextColor: false,
        subtitlesBackgroundColor: false,
        subtitlesOpacity: false,
        audioTracks: false,
        selectedAudioTrackId: false,
        volume: false,
        muted: false,
        playbackSpeed: false
    };

    var gotTraktData = false;
    var tracksData = { audio: [], subs: [] };

    function resetTrackState() {
        gotTraktData = false;
        tracksData = { audio: [], subs: [] };
        textTracks = [];
        audioTracks = [];
        currentSubTrack = false;
        currentAudioTrack = false;
        disabledSubs = true;
    }

    function embeddedTrack(index, lang, label) {
        return {
            id: 'EMBEDDED_' + index,
            lang: lang || 'eng',
            label: label || null,
            origin: 'EMBEDDED',
            embedded: true,
            nativeIndex: index,
            mode: 'disabled'
        };
    }

    function embeddedTracks(tracks, unsupported) {
        return tracks.filter(function(track) {
            return !unsupported.includes(track.codec || '');
        }).map(function(track, index) {
            return Object.assign(embeddedTrack(index, track.lang, track.label), { _trackNumber: track.id });
        });
    }

    function markShowing(tracks, id) {
        return tracks.map(function(track) {
            track.mode = track.id === id ? 'showing' : 'disabled';
            return track;
        });
    }

    function updateNativeAudioTracks() {
        var nativeTracks = Array.from(videoElement.audioTracks);
        if (stream === null || nativeTracks.length === audioTracks.length) {
            return;
        }
        var enabledIndex = nativeTracks.findIndex(function(track) {
            return track.enabled;
        });
        currentAudioTrack = 'EMBEDDED_' + Math.max(0, enabledIndex);
        audioTracks = markShowing(nativeTracks.map(function(track, index) {
            return embeddedTrack(index, track.language, track.label);
        }), currentAudioTrack);
        onPropChanged('audioTracks');
        onPropChanged('selectedAudioTrackId');
        applyPendingAudioTrack();
    }

    function retrieveExtendedTracks(activeStream) {
        if (!gotTraktData && activeStream !== null) {
            gotTraktData = true;
            getTracksData(activeStream.url, function(resp) {
                if (stream !== activeStream) {
                    return;
                }
                if (resp) {
                    tracksData = resp;
                }
                textTracks = embeddedTracks(tracksData.subs, device.unsupportedSubs);
                if (textTracks.length) {
                    currentSubTrack = textTracks[0].id;
                    textTracks = markShowing(textTracks, currentSubTrack);
                    onPropChanged('subtitlesTracks');
                    onPropChanged('selectedSubtitlesTrackId');
                }
                if (!videoElement.audioTracks) {
                    audioTracks = embeddedTracks(tracksData.audio, device.unsupportedAudio);
                    if (audioTracks.length) {
                        currentAudioTrack = audioTracks[0].id;
                        audioTracks = markShowing(audioTracks, currentAudioTrack);
                        onPropChanged('audioTracks');
                        onPropChanged('selectedAudioTrackId');
                    }
                }
                applyPendingSubtitlesTrack();
                applyPendingAudioTrack();
            });
        }
    }

    function getProp(propName) {
        switch (propName) {
            case 'stream': {
                return stream;
            }
            case 'loaded': {
                return isLoaded;
            }
            case 'paused': {
                if (stream === null) {
                    return null;
                }

                return !!videoElement.paused;
            }
            case 'time': {
                if (stream === null || videoElement.currentTime === null || !isFinite(videoElement.currentTime)) {
                    return null;
                }

                return Math.floor(videoElement.currentTime * 1000);
            }
            case 'duration': {
                if (stream === null || videoElement.duration === null || !isFinite(videoElement.duration)) {
                    return null;
                }

                return Math.floor(videoElement.duration * 1000);
            }
            case 'buffering': {
                if (stream === null) {
                    return null;
                }

                return videoElement.readyState < videoElement.HAVE_FUTURE_DATA;
            }
            case 'buffered': {
                if (stream === null) {
                    return null;
                }

                var time = videoElement.currentTime !== null && isFinite(videoElement.currentTime) ? videoElement.currentTime : 0;
                for (var i = 0; i < videoElement.buffered.length; i++) {
                    if (videoElement.buffered.start(i) <= time && time <= videoElement.buffered.end(i)) {
                        return Math.floor(videoElement.buffered.end(i) * 1000);
                    }
                }

                return Math.floor(time * 1000);
            }
            case 'subtitlesTracks': {
                if (stream === null) {
                    return [];
                }

                return textTracks;
            }
            case 'selectedSubtitlesTrackId': {
                if (stream === null || disabledSubs) {
                    return null;
                }

                return currentSubTrack;
            }
            case 'subtitlesOffset': {
                if (destroyed) {
                    return null;
                }

                return subtitlesOffset;
            }
            case 'subtitlesSize': {
                if (destroyed) {
                    return null;
                }

                return subSize;
            }
            case 'subtitlesTextColor': {
                if (destroyed) {
                    return null;
                }

                return lastSubColor || 'rgb(255, 255, 255)';
            }
            case 'subtitlesBackgroundColor': {
                if (destroyed) {
                    return null;
                }

                return lastSubBgColor || 'rgba(0, 0, 0, 0)';
            }
            case 'subtitlesOpacity': {
                if (destroyed) {
                    return null;
                }

                return subtitlesOpacity || 100;
            }
            case 'audioTracks': {
                return audioTracks;
            }
            case 'selectedAudioTrackId': {
                return currentAudioTrack;
            }
            case 'volume': {
                if (destroyed || videoElement.volume === null || !isFinite(videoElement.volume)) {
                    return null;
                }

                return Math.floor(videoElement.volume * 100);
            }
            case 'muted': {
                if (destroyed) {
                    return null;
                }

                return !!videoElement.muted;
            }
            case 'playbackSpeed': {
                if (destroyed || lastPlaybackSpeed === null || !isFinite(lastPlaybackSpeed)) {
                    return null;
                }

                return lastPlaybackSpeed;
            }
            default: {
                return null;
            }
        }
    }
    function onCueChange() {
        Array.from(videoElement.textTracks).forEach(function(track) {
            Array.from(track.cues || []).forEach(function(cue) {
                cue.snapToLines = false;
                cue.line = 100 - subtitlesOffset;
            });
        });
    }
    function onVideoError() {
        if (destroyed) {
            return;
        }

        var error;
        switch ((videoElement.error || {}).code) {
            case 1: {
                error = ERROR.HTML_VIDEO.MEDIA_ERR_ABORTED;
                break;
            }
            case 2: {
                error = ERROR.HTML_VIDEO.MEDIA_ERR_NETWORK;
                break;
            }
            case 3: {
                error = ERROR.HTML_VIDEO.MEDIA_ERR_DECODE;
                break;
            }
            case 4: {
                error = ERROR.HTML_VIDEO.MEDIA_ERR_SRC_NOT_SUPPORTED;
                break;
            }
            default: {
                error = ERROR.UNKNOWN_ERROR;
            }
        }
        onError(Object.assign({}, error, {
            critical: true,
            error: videoElement.error
        }));
    }

    function onSourceError() {
        if (destroyed) {
            return;
        }

        onError(Object.assign({}, ERROR.HTML_VIDEO.MEDIA_ERR_SRC_NOT_SUPPORTED, {
            critical: true,
            error: videoElement.error
        }));
    }

    function attachSource(type) {
        if (type === null) {
            videoElement.src = stream.url;
        } else {
            // Source element errors do not reach the video element.
            sourceElement = document.createElement('source');
            sourceElement.onerror = onSourceError;
            sourceElement.type = type;
            sourceElement.src = stream.url;
            videoElement.appendChild(sourceElement);
        }

        waitForMediaId();
    }

    function cancelSourceTypeRequest() {
        if (sourceTypeRequest === null) {
            return;
        }

        clearTimeout(sourceTypeRequest.timer);

        if (sourceTypeRequest.controller !== null) {
            sourceTypeRequest.controller.abort();
        }

        sourceTypeRequest = null;
    }

    function resolveSourceType(activeStream) {
        var request = {
            controller: typeof AbortController === 'function' ? new AbortController() : null,
            timer: null
        };

        var settle = function(contentType) {
            if (sourceTypeRequest !== request) {
                return;
            }

            clearTimeout(request.timer);
            sourceTypeRequest = null;
            attachSource(isHlsContentType(contentType) ? HLS_SOURCE_TYPE : null);
        };

        sourceTypeRequest = request;
        request.timer = setTimeout(function() {
            cancelSourceTypeRequest();
            attachSource(null);
        }, SOURCE_TYPE_TIMEOUT);
        new Promise(function(resolve) {
            resolve(getContentType(activeStream, request.controller !== null ? request.controller.signal : undefined));
        }).then(settle, function() {
            settle(null);
        });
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
    function onPropChanged(propName) {
        if (observedProps[propName]) {
            events.emit('propChanged', propName, getProp(propName));
        }
    }
    function observeProp(propName) {
        if (observedProps.hasOwnProperty(propName)) {
            events.emit('propValue', propName, getProp(propName));
            observedProps[propName] = true;
        }
    }
    function clearPendingSubtitlesTrack() {
        pendingSubtitlesTrack = null;
        if (subtitlesTrackTimer !== null) {
            clearTimeout(subtitlesTrackTimer);
            subtitlesTrackTimer = null;
        }
    }

    function failPendingSubtitlesTrack() {
        clearPendingSubtitlesTrack();
        toggleSubtitles(false);
        onPropChanged('selectedSubtitlesTrackId');
    }

    function applySubtitleStyles(mediaId) {
        subStyles.bg_opacity = subStyles.bg_color === 'none' ? 0 : 255;
        [
            'setSubtitleCharacterColor',
            'setSubtitleBackgroundColor',
            'setSubtitlePosition',
            'setSubtitleFontSize',
            'setSubtitleBackgroundOpacity',
            'setSubtitleCharacterOpacity'
        ].forEach(function(key) {
            luna({
                method: key,
                parameters: {
                    mediaId: mediaId,
                    charColor: subStyles.color,
                    bgColor: subStyles.bg_color === 'none' ? 'black' : subStyles.bg_color,
                    position: subStyles.position,
                    fontSize: subStyles.font_size,
                    bgOpacity: subStyles.bg_opacity,
                    charOpacity: subStyles.char_opacity
                }
            });
        });
    }

    function applyPendingSubtitlesTrack() {
        var selection = pendingSubtitlesTrack;
        if (selection === null || selection.sent) {
            return;
        }
        var selectedSubtitlesTrack = textTracks.find(function(track) {
            return track.id === selection.id;
        });
        var mediaId = getActiveMediaId();
        if (!selectedSubtitlesTrack || !mediaId || !sourceStarted || startSeekPending) {
            return;
        }
        selection.sent = true;
        toggleSubtitles(true, function() {
            if (pendingSubtitlesTrack !== selection) {
                return;
            }
            applySubtitleStyles(mediaId);
            subtitlesTrackTimer = setTimeout(function() {
                subtitlesTrackTimer = null;
                luna({
                    method: 'selectTrack',
                    parameters: {
                        'type': 'text',
                        'mediaId': mediaId,
                        'index': selectedSubtitlesTrack.nativeIndex
                    }
                }, function() {
                    if (pendingSubtitlesTrack !== selection) {
                        return;
                    }
                    pendingSubtitlesTrack = null;
                    currentSubTrack = selection.id;
                    textTracks = markShowing(textTracks, currentSubTrack);
                    events.emit('subtitlesTrackLoaded', selectedSubtitlesTrack);
                    onPropChanged('selectedSubtitlesTrackId');
                }, function() {
                    if (pendingSubtitlesTrack === selection) {
                        failPendingSubtitlesTrack();
                    }
                });
            }, 500);
        }, function() {
            if (pendingSubtitlesTrack === selection) {
                failPendingSubtitlesTrack();
            }
        });
    }

    function applyPendingAudioTrack() {
        var selection = pendingAudioTrack;
        if (selection === null || selection.sent) {
            return;
        }
        var selectedAudioTrack = audioTracks.find(function(track) {
            return track.id === selection.id;
        });
        var mediaId = getActiveMediaId();
        if (!selectedAudioTrack || !mediaId || !sourceStarted || startSeekPending) {
            return;
        }
        selection.sent = true;
        luna({
            method: 'selectTrack',
            parameters: {
                'type': 'audio',
                'mediaId': mediaId,
                'index': selectedAudioTrack.nativeIndex
            }
        }, function() {
            if (pendingAudioTrack !== selection) {
                return;
            }
            pendingAudioTrack = null;
            currentAudioTrack = selection.id;
            audioTracks = markShowing(audioTracks, currentAudioTrack);
            events.emit('audioTrackLoaded', selectedAudioTrack);
            onPropChanged('selectedAudioTrackId');
        }, function() {
            if (pendingAudioTrack === selection) {
                pendingAudioTrack = null;
                onPropChanged('selectedAudioTrackId');
            }
        });
    }

    function setProp(propName, propValue) {
        switch (propName) {
            case 'paused': {
                if (stream !== null) {
                    propValue ? videoElement.pause() : videoElement.play();
                }

                break;
            }
            case 'time': {
                if (stream !== null && videoElement.readyState >= videoElement.HAVE_METADATA && propValue !== null && isFinite(propValue)) {
                    try {
                        videoElement.currentTime = parseInt(propValue, 10) / 1000;
                        onPropChanged('time');
                    } catch(_e) {
                        startSeekPending = false;
                        // console.log('webos video change time error');
                        // console.error(e);
                    }
                }

                break;
            }
            case 'selectedSubtitlesTrackId': {
                clearPendingSubtitlesTrack();
                if ((propValue || '').indexOf('EMBEDDED_') === 0) {
                    if (stream !== null) {
                        pendingSubtitlesTrack = { id: propValue, sent: false };
                        applyPendingSubtitlesTrack();
                    }
                } else {
                    currentSubTrack = null;
                    onPropChanged('selectedSubtitlesTrackId');
                    toggleSubtitles(false);
                }

                break;
            }
            case 'subtitlesOffset': {
                if (propValue !== null && isFinite(propValue)) {
                    subtitlesOffset = propValue;
                    var nextOffset = stremioSubOffsets(Math.max(0, Math.min(100, parseInt(subtitlesOffset, 10))));
                    if (nextOffset === false) { // use default
                        nextOffset = -2;
                    }
                    subStyles.position = nextOffset;
                    if (videoElement.mediaId) {
                        luna({
                            method: 'setSubtitlePosition',
                            parameters: {
                                'mediaId': videoElement.mediaId,
                                'position': nextOffset,
                            }
                        });
                    }

                    onPropChanged('subtitlesOffset');
                }

                break;
            }
            case 'subtitlesSize': {
                if (propValue !== null && isFinite(propValue)) {
                    subSize = propValue;
                    var nextSubSize = stremioSubSizes(Math.max(0, parseInt(subSize, 10)));
                    if (nextSubSize === false) { // use default
                        nextSubSize = 1;
                    }
                    subStyles.font_size = nextSubSize;
                    if (videoElement.mediaId) {
                        luna({
                            method: 'setSubtitleFontSize',
                            parameters: {
                                'mediaId': videoElement.mediaId,
                                'fontSize': nextSubSize,
                            }
                        });
                    }

                    onPropChanged('subtitlesSize');
                }

                break;
            }
            case 'subtitlesTextColor': {
                if (typeof propValue === 'string') {
                    // we use setSubtitleCharacterColor instead of setSubtitleColor
                    // because it has the same color options as the sub background
                    var nextColor = 'white';
                    if (stremioColors[propValue] && webOsColors.indexOf(stremioColors[propValue]) > -1) {
                        nextColor = stremioColors[propValue];
                    }
                    subStyles.color = nextColor;
                    if (videoElement.mediaId) {
                        luna({
                            method: 'setSubtitleCharacterColor',
                            parameters: {
                                'mediaId': videoElement.mediaId,
                                'charColor': nextColor,
                            }
                        });
                    }
                    lastSubColor = propValue;
                    onPropChanged('subtitlesTextColor');
                }

                break;
            }
            case 'subtitlesBackgroundColor': {
                if (typeof propValue === 'string') {
                    if (stremioColors[propValue] && webOsColors.indexOf(stremioColors[propValue]) > -1) {
                        subStyles.bg_color = stremioColors[propValue];
                        if (videoElement.mediaId) {
                            luna({
                                method: 'setSubtitleBackgroundColor',
                                parameters: {
                                    'mediaId': videoElement.mediaId,
                                    'bgColor': stremioColors[propValue] === 'none' ? 'black' : stremioColors[propValue],
                                }
                            });
                            if (stremioColors[propValue] === 'none') {
                                luna({
                                    method: 'setSubtitleBackgroundOpacity',
                                    parameters: {
                                        'mediaId': videoElement.mediaId,
                                        'bgOpacity': 0,
                                    }
                                });
                            } else {
                                luna({
                                    method: 'setSubtitleBackgroundOpacity',
                                    parameters: {
                                        'mediaId': videoElement.mediaId,
                                        'bgOpacity': 255,
                                    }
                                });
                            }
                        }
                    }
                    lastSubBgColor = propValue;
                    onPropChanged('subtitlesBackgroundColor');
                }

                break;
            }
            case 'subtitlesOpacity': {
                if (typeof propValue === 'number') {
                    var nextSubOpacity = Math.floor(propValue / 100 * 255);
                    subStyles.char_opacity = nextSubOpacity;
                    if (videoElement.mediaId) {
                        luna({
                            method: 'setSubtitleCharacterOpacity',
                            parameters: {
                                'mediaId': videoElement.mediaId,
                                'charOpacity': nextSubOpacity,
                            }
                        });
                    }

                    subtitlesOpacity = propValue;
                    onPropChanged('subtitlesOpacity');
                }

                break;
            }
            case 'selectedAudioTrackId': {
                pendingAudioTrack = null;
                if ((propValue || '').indexOf('EMBEDDED_') === 0 && stream !== null) {
                    pendingAudioTrack = { id: propValue, sent: false };
                    applyPendingAudioTrack();
                }

                break;
            }
            case 'volume': {
                if (propValue !== null && isFinite(propValue)) {
                    videoElement.muted = false;
                    videoElement.volume = Math.max(0, Math.min(100, parseInt(propValue, 10))) / 100;
                }

                break;
            }
            case 'muted': {
                videoElement.muted = !!propValue;
                break;
            }
            case 'playbackSpeed': {
                if (propValue !== null && isFinite(propValue)) {
                    lastPlaybackSpeed = parseFloat(propValue);
                    if (videoElement.mediaId) {
                        luna({
                            method: 'setPlayRate',
                            parameters: {
                                'mediaId': videoElement.mediaId,
                                'playRate': lastPlaybackSpeed,
                                'audioOutput': true,
                            }
                        });
                    }
                    onPropChanged('playbackSpeed');
                }

                break;
            }
        }
    }
    function command(commandName, commandArgs) {
        switch (commandName) {
            case 'load': {
                if (commandArgs && commandArgs.stream && typeof commandArgs.stream.url === 'string') {
                    if (stream !== null) {
                        command('unload');

                        if (stream !== null || destroyed) {
                            return;
                        }
                    }

                    previousMediaId = getUsableMediaId();
                    sourceStartupPending = true;
                    stream = commandArgs.stream;
                    startTime = commandArgs.time;

                    videoElement.autoplay = typeof commandArgs.autoplay === 'boolean' ? commandArgs.autoplay : true;
                    onPropChanged('stream');

                    onPropChanged('loaded');
                    onPropChanged('paused');
                    onPropChanged('time');
                    onPropChanged('duration');
                    onPropChanged('buffering');
                    onPropChanged('buffered');
                    onPropChanged('subtitlesTracks');
                    onPropChanged('selectedSubtitlesTrackId');
                    onPropChanged('audioTracks');
                    onPropChanged('selectedAudioTrackId');

                    // A synchronous property listener can load a different stream or unload this one.
                    if (stream !== commandArgs.stream) {
                        return;
                    }

                    if (needsSourceType(stream, commandArgs.streamingServerURL)) {
                        resolveSourceType(stream);
                    } else {
                        attachSource(null);
                    }
                } else {
                    onError(Object.assign({}, ERROR.UNSUPPORTED_STREAM, {
                        critical: true,
                        stream: commandArgs ? commandArgs.stream : null
                    }));
                }
                break;
            }
            case 'unload': {
                clearMediaIdTimer();
                activeMediaId = null;
                sourceStartupPending = false;
                clearPendingSubtitlesTrack();
                pendingAudioTrack = null;
                sourceStarted = false;
                startSeekPending = false;
                pendingSubtitlesEnabled = null;
                stream = null;
                startTime = null;
                resetTrackState();
                Array.from(videoElement.textTracks).forEach(function(track) {
                    track.oncuechange = null;
                });
                cancelSourceTypeRequest();

                if (sourceElement !== null) {
                    sourceElement.onerror = null;
                    videoElement.removeChild(sourceElement);
                    sourceElement = null;
                }

                videoElement.removeAttribute('src');
                videoElement.load();
                // not sure about this:
                // try {
                //     videoElement.currentTime = 0;
                // } catch(e) {
                //     console.log('webos video unload error');
                //     console.error(e);
                // }
                onPropChanged('stream');
                onPropChanged('paused');
                onPropChanged('time');
                onPropChanged('duration');
                onPropChanged('buffering');
                onPropChanged('buffered');
                onPropChanged('subtitlesTracks');
                onPropChanged('selectedSubtitlesTrackId');
                onPropChanged('audioTracks');
                onPropChanged('selectedAudioTrackId');
                // not sure about this:
                // unload(function() {});
                break;
            }
            case 'destroy': {
                destroying = true;
                command('unload');
                destroyed = true;
                onPropChanged('subtitlesOffset');
                onPropChanged('subtitlesSize');
                onPropChanged('subtitlesTextColor');
                onPropChanged('subtitlesBackgroundColor');
                onPropChanged('subtitlesOpacity');
                onPropChanged('volume');
                onPropChanged('muted');
                onPropChanged('playbackSpeed');
                events.removeAllListeners();
                videoElement.onerror = null;
                videoElement.onended = null;
                videoElement.onpause = null;
                videoElement.onplay = null;
                videoElement.ontimeupdate = null;
                videoElement.ondurationchange = null;
                videoElement.onwaiting = null;
                videoElement.onseeking = null;
                videoElement.onseeked = null;
                videoElement.onstalled = null;
                videoElement.onplaying = null;
                videoElement.oncanplay = null;
                videoElement.canplaythrough = null;
                videoElement.onloadeddata = null;
                videoElement.onloadedmetadata = null;
                videoElement.onvolumechange = null;
                videoElement.onratechange = null;
                if (videoElement.audioTracks) {
                    videoElement.audioTracks.removeEventListener('addtrack', updateNativeAudioTracks);
                }
                videoElement.textTracks.onchange = null;
                containerElement.removeChild(videoElement);
                containerElement.removeChild(styleElement);
                break;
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

        // Unload notifications must not start another stream during teardown.
        if (destroying) {
            return;
        }

        if (action) {
            action = deepFreeze(cloneDeep(action));
            switch (action.type) {
                case 'observeProp': {
                    observeProp(action.propName);
                    return;
                }
                case 'setProp': {
                    setProp(action.propName, action.propValue);
                    return;
                }
                case 'command': {
                    command(action.commandName, action.commandArgs);
                    return;
                }
            }
        }

        throw new Error('Invalid action dispatched: ' + JSON.stringify(action));
    };
}

WebOsVideo.canPlayStream = function() { // function(stream)
    return Promise.resolve(true);
};

WebOsVideo.manifest = {
    name: 'WebOsVideo',
    external: false,
    props: ['stream', 'loaded', 'paused', 'time', 'duration', 'buffering', 'buffered', 'audioTracks', 'selectedAudioTrackId', 'subtitlesTracks', 'selectedSubtitlesTrackId', 'subtitlesOffset', 'subtitlesSize', 'subtitlesTextColor', 'subtitlesBackgroundColor', 'subtitlesOpacity', 'volume', 'muted', 'playbackSpeed'],
    commands: ['load', 'unload', 'destroy'],
    events: ['propValue', 'propChanged', 'ended', 'error', 'subtitlesTrackLoaded', 'audioTrackLoaded']
};

module.exports = WebOsVideo;
