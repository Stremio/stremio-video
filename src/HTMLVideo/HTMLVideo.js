var EventEmitter = require('eventemitter3');
var Hls = require('hls.js');
var cloneDeep = require('lodash.clonedeep');
var deepFreeze = require('deep-freeze');
var Color = require('color');
var ERROR = require('../error');
var getContentType = require('./getContentType');
var HLS_CONFIG = require('./hlsConfig');
var HLS_SEEK_RETRY_DELAYS = [400, 800, 1600, 2000];

function HTMLVideo(options) {
    options = options || {};

    var containerElement = options.containerElement;
    if (!(containerElement instanceof HTMLElement)) {
        throw new Error('Container element required to be instance of HTMLElement');
    }

    var styleElement = document.createElement('style');
    containerElement.appendChild(styleElement);
    styleElement.textContent = 'video:not(.picture-in-picture)::cue { font-size: 4vmin; font-weight: normal; color: rgb(255, 255, 255); background-color: rgba(0, 0, 0, 0); text-shadow: -0.15rem -0.15rem 0.15rem rgb(34, 34, 34), 0px -0.15rem 0.15rem rgb(34, 34, 34), 0.15rem -0.15rem 0.15rem rgb(34, 34, 34), -0.15rem 0px 0.15rem rgb(34, 34, 34), 0.15rem 0px 0.15rem rgb(34, 34, 34), -0.15rem 0.15rem 0.15rem rgb(34, 34, 34), 0px 0.15rem 0.15rem rgb(34, 34, 34), 0.15rem 0.15rem 0.15rem rgb(34, 34, 34); }';
    function getCueStyle() {
        return styleElement.sheet.cssRules[0].style;
    }
    function setCueStyle(name, value) {
        var rule = styleElement.sheet.cssRules[0];
        rule.style[name] = value;
        styleElement.textContent = rule.cssText;
    }
    var videoElement = document.createElement('video');
    videoElement.style.width = '100%';
    videoElement.style.height = '100%';
    videoElement.style.backgroundColor = 'black';
    videoElement.style.objectFit = 'contain';
    videoElement.controls = false;
    videoElement.playsInline = true;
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
        onPropChanged('live');
    };
    videoElement.ondurationchange = function() {
        onPropChanged('duration');
        onPropChanged('live');
    };
    videoElement.onprogress = function() {
        onPropChanged('buffered');
        onPropChanged('live');
    };
    videoElement.onwaiting = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onseeking = function() {
        onPropChanged('time');
        onPropChanged('seeking');
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onseeked = function() {
        hlsSeekRetryIndex = null;
        onPropChanged('time');
        onPropChanged('seeking');
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onstalled = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onplaying = function() {
        onPropChanged('time');
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.oncanplay = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.oncanplaythrough = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onloadedmetadata = function() {
        onPropChanged('loaded');
        onPropChanged('paused');
        onPropChanged('pictureInPicturePossible');
    };
    videoElement.onloadeddata = function() {
        onPropChanged('buffering');
        onPropChanged('buffered');
    };
    videoElement.onresize = function() {
        onPropChanged('pictureInPicturePossible');
    };
    videoElement.onenterpictureinpicture = function() {
        videoElement.classList.add('picture-in-picture');
        onPropChanged('pictureInPictureActive');
    };
    videoElement.onleavepictureinpicture = function() {
        videoElement.classList.remove('picture-in-picture');
        onPropChanged('pictureInPictureActive');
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
    containerElement.appendChild(videoElement);

    function onFullscreenChanged() {
        onPropChanged('fullscreen');
    }
    videoElement.addEventListener('webkitbeginfullscreen', onFullscreenChanged);
    videoElement.addEventListener('webkitendfullscreen', onFullscreenChanged);
    videoElement.addEventListener('fullscreenchange', onFullscreenChanged);

    var hls = null;
    var hlsSeekTimer = null;
    var hlsSeekRetryIndex = null;
    var liveDetails = null;
    var events = new EventEmitter();
    var destroyed = false;
    var stream = null;
    var sourcePending = false;
    var subtitlesOffset = 0;
    var subtitlesOpacity = 1;
    var confirmedAudioTrackId = null;
    var pendingAudioTrackId = null;
    var observedProps = {
        stream: false,
        loaded: false,
        paused: false,
        seeking: false,
        time: false,
        duration: false,
        live: false,
        buffering: false,
        buffered: false,
        subtitlesTracks: false,
        selectedSubtitlesTrackId: false,
        subtitlesOffset: false,
        subtitlesSize: false,
        subtitlesTextColor: false,
        subtitlesBackgroundColor: false,
        subtitlesOutlineColor: false,
        subtitlesBold: false,
        audioTracks: false,
        selectedAudioTrackId: false,
        pendingAudioTrackId: false,
        volume: false,
        muted: false,
        playbackSpeed: false,
        videoScale: false,
        fullscreen: false,
        pictureInPicturePossible: false,
        pictureInPictureActive: false
    };

    function scheduleHlsSeek(delay) {
        var activeHls = hls;
        clearTimeout(hlsSeekTimer);
        hlsSeekTimer = setTimeout(function() {
            hlsSeekTimer = null;
            if (hls === activeHls) activeHls.startLoad(videoElement.currentTime);
        }, delay);
    }

    function updateHlsSeek() {
        if (hls === null || liveDetails === null || liveDetails.live) return;
        var time = videoElement.currentTime;
        var ranges = videoElement.buffered;
        var buffered = Array.from({ length: ranges.length }).some(function(_range, index) {
            return ranges.start(index) <= time && time < ranges.end(index);
        });
        hlsSeekRetryIndex = buffered ? null : 0;
        if (hlsSeekTimer === null) {
            if (buffered) return;
            // The bundled HLS controller can keep downloading an obsolete fragment on backward seeks.
            hls.stopLoad();
        }
        scheduleHlsSeek(buffered ? 0 : 90);
    }

    function getProp(propName) {
        switch (propName) {
            case 'stream': {
                return stream;
            }
            case 'loaded': {
                if (stream === null) {
                    return null;
                }

                return videoElement.readyState >= videoElement.HAVE_METADATA;
            }
            case 'paused': {
                if (stream === null) {
                    return null;
                }

                return sourcePending ? !videoElement.autoplay : !!videoElement.paused;
            }
            case 'seeking': {
                return stream !== null && videoElement.seeking;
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
            case 'live': {
                if (stream === null || (hls !== null ? !liveDetails || !liveDetails.live : videoElement.duration !== Infinity)) {
                    return null;
                }

                // All values use milliseconds. The end is a safe live playback target,
                // rather than the changing media duration or the last segment's end.
                var targetDuration = liveDetails ? liveDetails.targetduration : 3;
                var range = videoElement.seekable.length - 1;
                var start = range >= 0 ? videoElement.seekable.start(range) : null;
                var end = range >= 0 ? videoElement.seekable.end(range) : null;
                if (start !== null && liveDetails && liveDetails.fragments.length > 0) {
                    start = Math.max(start, liveDetails.fragments[0].start);
                }
                var target = hls !== null ? hls.liveSyncPosition : end !== null ? end - targetDuration : null;
                return Object.freeze({
                    start: start !== null ? Math.floor(start * 1000) : null,
                    end: target !== null && isFinite(target) && end !== null ? Math.floor(Math.max(start, Math.min(end, target)) * 1000) : null,
                    tolerance: Math.max(1000, Math.floor(2 * targetDuration * 1000))
                });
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

                if (hls !== null && Array.isArray(hls.subtitleTracks)) {
                    return hls.subtitleTracks.map(function(track, index) {
                        return Object.freeze({
                            id: 'EMBEDDED_' + String(index),
                            lang: typeof track.lang === 'string' && track.lang.length > 0 ? track.lang : '',
                            label: typeof track.name === 'string' && track.name.length > 0 ? track.name : null,
                            origin: 'EMBEDDED',
                            embedded: true,
                            _hlsSubtitlePlaylistURL: typeof track.url === 'string' ? track.url : null
                        });
                    });
                }

                return Array.from(videoElement.textTracks)
                    .map(function(track, index) {
                        return Object.freeze({
                            id: 'EMBEDDED_' + String(index),
                            lang: track.language,
                            label: track.label || null,
                            origin: 'EMBEDDED',
                            embedded: true
                        });
                    });
            }
            case 'selectedSubtitlesTrackId': {
                if (stream === null) {
                    return null;
                }

                if (hls !== null) {
                    return hls.subtitleTrack >= 0 ? 'EMBEDDED_' + String(hls.subtitleTrack) : null;
                }

                return Array.from(videoElement.textTracks)
                    .reduce(function(result, track, index) {
                        if (result === null && track.mode === 'showing') {
                            return 'EMBEDDED_' + String(index);
                        }

                        return result;
                    }, null);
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

                return parseInt(getCueStyle().fontSize, 10) * 25;
            }
            case 'subtitlesTextColor': {
                if (destroyed) {
                    return null;
                }

                return getCueStyle().color;
            }
            case 'subtitlesBackgroundColor': {
                if (destroyed) {
                    return null;
                }

                return getCueStyle().backgroundColor;
            }
            case 'subtitlesOutlineColor': {
                if (destroyed) {
                    return null;
                }

                return getCueStyle().textShadow.slice(0, getCueStyle().textShadow.indexOf(')') + 1);
            }
            case 'subtitlesBold': {
                if (destroyed) {
                    return null;
                }

                return getCueStyle().fontWeight === 'bold';
            }
            case 'subtitlesOpacity': {
                if (destroyed) {
                    return null;
                }

                return Math.round(subtitlesOpacity * 100);
            }
            case 'audioTracks': {
                if (hls === null || !Array.isArray(hls.allAudioTracks)) {
                    return [];
                }

                return hls.allAudioTracks
                    .map(function(track, index) {
                        return Object.freeze({
                            id: 'EMBEDDED_' + String(index),
                            lang: typeof track.lang === 'string' && track.lang.length > 0 ?
                                track.lang
                                :
                                typeof track.name === 'string' && track.name.length > 0 ?
                                    track.name
                                    :
                                    String(index),
                            label: typeof track.name === 'string' && track.name.length > 0 ?
                                track.name
                                :
                                typeof track.lang === 'string' && track.lang.length > 0 ?
                                    track.lang
                                    :
                                    String(index),
                            origin: 'EMBEDDED',
                            embedded: true
                        });
                    });
            }
            case 'selectedAudioTrackId': {
                if (confirmedAudioTrackId !== null) {
                    return confirmedAudioTrackId;
                }

                if (hls === null || hls.audioTrack === -1) {
                    return null;
                }

                var currentGroupTrack = hls.audioTracks[hls.audioTrack];
                if (!currentGroupTrack) {
                    return null;
                }

                var allTracksIndex = hls.allAudioTracks.indexOf(currentGroupTrack);
                if (allTracksIndex === -1) {
                    return null;
                }

                return 'EMBEDDED_' + String(allTracksIndex);
            }
            case 'pendingAudioTrackId': {
                return pendingAudioTrackId;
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
                if (destroyed || videoElement.playbackRate === null || !isFinite(videoElement.playbackRate)) {
                    return null;
                }

                return videoElement.playbackRate;
            }
            case 'videoScale': {
                return videoElement.style.objectFit || 'contain';
            }
            case 'fullscreen': {
                if (stream === null) {
                    return null;
                }
                return videoElement.webkitDisplayingFullscreen === true || document.fullscreenElement === videoElement;
            }
            case 'pictureInPicturePossible': {
                if (stream === null) {
                    return null;
                }
                return document.pictureInPictureEnabled === true && !videoElement.disablePictureInPicture &&
                    videoElement.readyState >= videoElement.HAVE_METADATA && videoElement.videoWidth > 0;
            }
            case 'pictureInPictureActive': {
                if (stream === null) {
                    return null;
                }
                return document.pictureInPictureElement === videoElement;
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
        switch (videoElement.error.code) {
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
    function onError(error) {
        events.emit('error', error);
        if (error.critical) {
            command('unload');
        }
    }
    function onEnded() {
        events.emit('ended');
    }
    function confirmAudioTrack() {
        confirmedAudioTrackId = pendingAudioTrackId;
        pendingAudioTrackId = null;
        onPropChanged('selectedAudioTrackId');
        onPropChanged('pendingAudioTrackId');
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
    function setProp(propName, propValue) {
        switch (propName) {
            case 'paused': {
                if (stream !== null) {
                    if (sourcePending) {
                        videoElement.autoplay = !propValue;
                    } else if (propValue) {
                        videoElement.pause();
                    } else {
                        videoElement.play().catch(function() {
                            onPropChanged('paused');
                        });
                    }
                    onPropChanged('paused');
                }

                break;
            }
            case 'time': {
                if (stream !== null && propValue !== null && isFinite(propValue)) {
                    var previousTime = videoElement.currentTime;
                    videoElement.currentTime = parseInt(propValue, 10) / 1000;
                    if (videoElement.currentTime !== previousTime) updateHlsSeek();
                    onPropChanged('time');
                    onPropChanged('seeking');
                }

                break;
            }
            case 'selectedSubtitlesTrackId': {
                if (stream !== null) {
                    if (hls !== null) {
                        var selectedIndex = getProp('subtitlesTracks').findIndex(function(track) {
                            return track.id === propValue;
                        });
                        hls.subtitleTrack = selectedIndex;
                    } else {
                        Array.from(videoElement.textTracks)
                            .forEach(function(track, index) {
                                track.mode = 'EMBEDDED_' + String(index) === propValue ? 'showing' : 'disabled';
                            });
                    }
                    var selecterdSubtitlesTrack = getProp('subtitlesTracks')
                        .find(function(track) {
                            return track.id === propValue;
                        });
                    onPropChanged('selectedSubtitlesTrackId');
                    if (selecterdSubtitlesTrack) {
                        events.emit('subtitlesTrackLoaded', selecterdSubtitlesTrack);
                    }
                }

                break;
            }
            case 'subtitlesOffset': {
                if (propValue !== null && isFinite(propValue)) {
                    subtitlesOffset = Math.max(0, Math.min(100, parseInt(propValue, 10)));
                    onCueChange();
                    onPropChanged('subtitlesOffset');
                }

                break;
            }
            case 'subtitlesSize': {
                if (propValue !== null && isFinite(propValue)) {
                    setCueStyle('fontSize', Math.floor(Math.max(0, parseInt(propValue, 10)) / 25) + 'vmin');
                    onPropChanged('subtitlesSize');
                }

                break;
            }
            case 'subtitlesTextColor': {
                if (typeof propValue === 'string') {
                    try {
                        setCueStyle('color', Color(propValue).rgb().string());
                    } catch (error) {
                        // eslint-disable-next-line no-console
                        console.error('HTMLVideo', error);
                    }

                    onPropChanged('subtitlesTextColor');
                }

                break;
            }
            case 'subtitlesBackgroundColor': {
                if (typeof propValue === 'string') {
                    try {
                        setCueStyle('backgroundColor', Color(propValue).rgb().string());
                    } catch (error) {
                        // eslint-disable-next-line no-console
                        console.error('HTMLVideo', error);
                    }

                    onPropChanged('subtitlesBackgroundColor');
                }

                break;
            }
            case 'subtitlesOutlineColor': {
                if (typeof propValue === 'string') {
                    try {
                        var outlineColor = Color(propValue).rgb().string();
                        setCueStyle('textShadow', '-0.15rem -0.15rem 0.15rem ' + outlineColor + ', 0px -0.15rem 0.15rem ' + outlineColor + ', 0.15rem -0.15rem 0.15rem ' + outlineColor + ', -0.15rem 0px 0.15rem ' + outlineColor + ', 0.15rem 0px 0.15rem ' + outlineColor + ', -0.15rem 0.15rem 0.15rem ' + outlineColor + ', 0px 0.15rem 0.15rem ' + outlineColor + ', 0.15rem 0.15rem 0.15rem ' + outlineColor);
                    } catch (error) {
                        // eslint-disable-next-line no-console
                        console.error('HTMLVideo', error);
                    }

                    onPropChanged('subtitlesOutlineColor');
                }

                break;
            }
            case 'subtitlesBold': {
                if (typeof propValue === 'boolean') {
                    setCueStyle('fontWeight', propValue ? 'bold' : 'normal');
                    onPropChanged('subtitlesBold');
                }

                break;
            }
            case 'subtitlesOpacity': {
                if (typeof propValue === 'number') {
                    try {
                        subtitlesOpacity = Math.min(Math.max(propValue / 100, 0), 1);
                        setCueStyle('opacity', subtitlesOpacity + '');
                    } catch (error) {
                        // eslint-disable-next-line no-console
                        console.error('VVideo with HTML Subtitles', error);
                    }

                    onPropChanged('subtitlesOpacity');
                }

                break;
            }
            case 'selectedAudioTrackId': {
                if (hls !== null) {
                    var selectedAudioTrack = getProp('audioTracks')
                        .find(function(track) {
                            return track.id === propValue;
                        });
                    if (selectedAudioTrack) {
                        var trackIndex = parseInt(selectedAudioTrack.id.split('_').pop(), 10);
                        var allTracks = hls.allAudioTracks;
                        if (trackIndex >= 0 && trackIndex < allTracks.length) {
                            hls.setAudioOption(allTracks[trackIndex]);
                        }
                        onPropChanged('selectedAudioTrackId');
                        events.emit('audioTrackLoaded', selectedAudioTrack);
                    }
                }

                break;
            }
            case 'volume': {
                if (propValue !== null && isFinite(propValue)) {
                    videoElement.muted = false;
                    videoElement.volume = Math.max(0, Math.min(100, parseInt(propValue, 10))) / 100;
                    onPropChanged('muted');
                    onPropChanged('volume');
                }

                break;
            }
            case 'muted': {
                videoElement.muted = !!propValue;
                onPropChanged('muted');
                break;
            }
            case 'playbackSpeed': {
                if (propValue !== null && isFinite(propValue)) {
                    videoElement.playbackRate = parseFloat(propValue);
                    onPropChanged('playbackSpeed');
                }

                break;
            }
            case 'videoScale': {
                var validValues = ['contain', 'cover', 'fill'];
                if (validValues.indexOf(propValue) !== -1) {
                    videoElement.style.objectFit = propValue;
                    onPropChanged('videoScale');
                }

                break;
            }
            case 'fullscreen': {
                if (stream === null) break;
                if (propValue) {
                    if (typeof videoElement.webkitEnterFullscreen === 'function') {
                        videoElement.webkitEnterFullscreen();
                    } else if (typeof videoElement.requestFullscreen === 'function') {
                        videoElement.requestFullscreen();
                    }
                } else {
                    if (typeof videoElement.webkitExitFullscreen === 'function' && videoElement.webkitDisplayingFullscreen) {
                        videoElement.webkitExitFullscreen();
                    } else if (document.fullscreenElement === videoElement) {
                        document.exitFullscreen();
                    }
                }
                break;
            }
            case 'pictureInPictureActive': {
                if (propValue && getProp('pictureInPicturePossible') && !getProp('pictureInPictureActive')) {
                    videoElement.requestPictureInPicture().catch(pictureInPictureError);
                } else if (!propValue && document.pictureInPictureElement === videoElement) {
                    document.exitPictureInPicture().catch(pictureInPictureError);
                }
                break;
            }
        }
    }
    function pictureInPictureError(error) {
        events.emit('error', Object.assign({}, ERROR.HTML_VIDEO.PICTURE_IN_PICTURE_FAILED, {
            critical: false,
            error: error
        }));
    }
    function command(commandName, commandArgs) {
        switch (commandName) {
            case 'load': {
                command('unload');
                if (commandArgs && commandArgs.stream && typeof commandArgs.stream.url === 'string') {
                    stream = commandArgs.stream;
                    sourcePending = true;
                    videoElement.autoplay = typeof commandArgs.autoplay === 'boolean' ? commandArgs.autoplay : true;
                    videoElement.currentTime = commandArgs.time !== null && isFinite(commandArgs.time) ? parseInt(commandArgs.time, 10) / 1000 : 0;
                    onPropChanged('stream');
                    onPropChanged('loaded');
                    onPropChanged('paused');
                    onPropChanged('seeking');
                    onPropChanged('time');
                    onPropChanged('duration');
                    onPropChanged('buffering');
                    onPropChanged('buffered');
                    onPropChanged('subtitlesTracks');
                    onPropChanged('selectedSubtitlesTrackId');
                    onPropChanged('audioTracks');
                    onPropChanged('selectedAudioTrackId');
                    onPropChanged('fullscreen');
                    onPropChanged('pictureInPicturePossible');
                    onPropChanged('pictureInPictureActive');
                    getContentType(stream)
                        .then(function(contentType) {
                            if (stream !== commandArgs.stream) {
                                return;
                            }

                            sourcePending = false;
                            if (contentType === 'application/vnd.apple.mpegurl' && Hls.isSupported()) {
                                var startTime = videoElement.currentTime;
                                hls = new Hls(Object.assign({}, HLS_CONFIG, { startPosition: startTime || -1 }));
                                var activeHls = hls;
                                if (startTime > 0) {
                                    videoElement.addEventListener('loadedmetadata', function() {
                                        if (hls === activeHls && videoElement.currentTime === 0) {
                                            videoElement.currentTime = startTime;
                                        }
                                    }, { once: true });
                                }
                                hls.on(Hls.Events.LEVEL_UPDATED, function(_event, data) {
                                    if (hls !== activeHls) return;
                                    liveDetails = data.details;
                                    onPropChanged('live');
                                });
                                hls.on(Hls.Events.ERROR, function(_event, data) {
                                    if (!data.fatal || hls !== activeHls) {
                                        return;
                                    }

                                    var error = ERROR.UNKNOWN_ERROR;
                                    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                                        var status = data.response && data.response.code;
                                        var transientFragmentError = data.details === Hls.ErrorDetails.FRAG_LOAD_TIMEOUT ||
                                            (data.details === Hls.ErrorDetails.FRAG_LOAD_ERROR && (status === 0 || status >= 500));
                                        if (transientFragmentError) {
                                            if (hlsSeekTimer !== null) return;
                                            if (hlsSeekRetryIndex !== null && hlsSeekRetryIndex < HLS_SEEK_RETRY_DELAYS.length) {
                                                scheduleHlsSeek(HLS_SEEK_RETRY_DELAYS[hlsSeekRetryIndex]);
                                                hlsSeekRetryIndex++;
                                                return;
                                            }
                                        }
                                        error = ERROR.HTML_VIDEO.MEDIA_ERR_NETWORK;
                                    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                                        error = ERROR.HTML_VIDEO.MEDIA_ERR_DECODE;
                                    }
                                    onError(Object.assign({}, error, {
                                        critical: true,
                                        error: data
                                    }));
                                });
                                hls.on(Hls.Events.MANIFEST_PARSED, function(_event, data) {
                                    [data.audioTracks, data.subtitleTracks].forEach(function(tracks) {
                                        var names = {};
                                        tracks.forEach(function(track) {
                                            var name = track.name;
                                            var lang = (track.lang || '').toLowerCase();
                                            var key = track.groupId + '/' + name.toLowerCase();
                                            for (var number = 2; names[key] && (!lang || names[key].includes('') || names[key].includes(lang)); number++) {
                                                track.name = name + ' (' + number + ')';
                                                key = track.groupId + '/' + track.name.toLowerCase();
                                            }
                                            names[key] = (names[key] || []).concat(lang);
                                        });
                                    });
                                });
                                hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, function() {
                                    onPropChanged('audioTracks');
                                    onPropChanged('selectedAudioTrackId');
                                });
                                hls.on(Hls.Events.AUDIO_TRACK_SWITCHING, function(_event, track) {
                                    pendingAudioTrackId = 'EMBEDDED_' + String(hls.allAudioTracks.indexOf(hls.audioTracks[track.id]));
                                    onPropChanged('pendingAudioTrackId');
                                    if (!track.url) {
                                        confirmAudioTrack();
                                    }
                                });
                                hls.on(Hls.Events.FRAG_BUFFERED, function(_event, data) {
                                    if (pendingAudioTrackId !== null && data.frag.type === 'audio' && data.frag.level === hls.audioTrack) {
                                        confirmAudioTrack();
                                    }
                                });
                                hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, function() {
                                    onPropChanged('audioTracks');
                                    onPropChanged('selectedAudioTrackId');
                                });
                                hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, function() {
                                    onPropChanged('subtitlesTracks');
                                    onPropChanged('selectedSubtitlesTrackId');
                                });
                                hls.on(Hls.Events.SUBTITLE_TRACKS_CLEARED, function() {
                                    onPropChanged('subtitlesTracks');
                                    onPropChanged('selectedSubtitlesTrackId');
                                });
                                hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, function() {
                                    onPropChanged('selectedSubtitlesTrackId');
                                });
                                hls.on(Hls.Events.MANIFEST_LOADING, function() {
                                    hls.subtitleTrack = -1;
                                });
                                hls.loadSource(stream.url);
                                hls.attachMedia(videoElement);
                            } else {
                                videoElement.src = stream.url;
                            }
                        })
                        .catch(function() {
                            if (stream !== commandArgs.stream) {
                                return;
                            }

                            sourcePending = false;
                            videoElement.src = stream.url;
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
                setProp('pictureInPictureActive', false);
                stream = null;
                sourcePending = false;
                liveDetails = null;
                clearTimeout(hlsSeekTimer);
                hlsSeekTimer = null;
                hlsSeekRetryIndex = null;
                confirmedAudioTrackId = null;
                pendingAudioTrackId = null;
                Array.from(videoElement.textTracks).forEach(function(track) {
                    track.oncuechange = null;
                });
                if (hls !== null) {
                    hls.destroy();
                    hls = null;
                }
                videoElement.removeAttribute('src');
                videoElement.load();
                videoElement.currentTime = 0;
                videoElement.style.objectFit = 'contain';
                onPropChanged('stream');
                onPropChanged('loaded');
                onPropChanged('paused');
                onPropChanged('seeking');
                onPropChanged('time');
                onPropChanged('duration');
                onPropChanged('live');
                onPropChanged('buffering');
                onPropChanged('buffered');
                onPropChanged('subtitlesTracks');
                onPropChanged('selectedSubtitlesTrackId');
                onPropChanged('audioTracks');
                onPropChanged('selectedAudioTrackId');
                onPropChanged('pendingAudioTrackId');
                onPropChanged('videoScale');
                onPropChanged('fullscreen');
                onPropChanged('pictureInPicturePossible');
                onPropChanged('pictureInPictureActive');
                break;
            }
            case 'destroy': {
                command('unload');
                destroyed = true;
                onPropChanged('subtitlesOffset');
                onPropChanged('subtitlesSize');
                onPropChanged('subtitlesTextColor');
                onPropChanged('subtitlesBackgroundColor');
                onPropChanged('subtitlesOutlineColor');
                onPropChanged('subtitlesBold');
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
                videoElement.onprogress = null;
                videoElement.onwaiting = null;
                videoElement.onseeking = null;
                videoElement.onseeked = null;
                videoElement.onstalled = null;
                videoElement.onplaying = null;
                videoElement.oncanplay = null;
                videoElement.oncanplaythrough = null;
                videoElement.onloadeddata = null;
                videoElement.onresize = null;
                videoElement.onenterpictureinpicture = null;
                videoElement.onleavepictureinpicture = null;
                videoElement.onvolumechange = null;
                videoElement.onratechange = null;
                videoElement.textTracks.onchange = null;
                videoElement.removeEventListener('webkitbeginfullscreen', onFullscreenChanged);
                videoElement.removeEventListener('webkitendfullscreen', onFullscreenChanged);
                videoElement.removeEventListener('fullscreenchange', onFullscreenChanged);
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

HTMLVideo.canPlayStream = function(stream) {
    if (!stream || (stream.behaviorHints && stream.behaviorHints.notWebReady)) {
        return Promise.resolve(false);
    }

    return getContentType(stream)
        .then(function(contentType) {
            var video = document.createElement('video');
            return !!video.canPlayType(contentType) || (contentType === 'application/vnd.apple.mpegurl' && Hls.isSupported());
        })
        .catch(function() {
            return false;
        });
};

HTMLVideo.manifest = {
    name: 'HTMLVideo',
    external: false,
    props: ['stream', 'loaded', 'paused', 'seeking', 'time', 'duration', 'live', 'buffering', 'buffered', 'audioTracks', 'selectedAudioTrackId', 'pendingAudioTrackId', 'subtitlesTracks', 'selectedSubtitlesTrackId', 'subtitlesOffset', 'subtitlesSize', 'subtitlesTextColor', 'subtitlesBackgroundColor', 'subtitlesOutlineColor', 'subtitlesBold', 'subtitlesOpacity', 'volume', 'muted', 'playbackSpeed', 'videoScale', 'fullscreen', 'pictureInPicturePossible', 'pictureInPictureActive'],
    commands: ['load', 'unload', 'destroy'],
    events: ['propValue', 'propChanged', 'ended', 'error', 'subtitlesTrackLoaded', 'audioTrackLoaded']
};

module.exports = HTMLVideo;
