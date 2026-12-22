var EventEmitter = require('eventemitter3');
var url = require('url');
var hat = require('hat');
var cloneDeep = require('lodash.clonedeep');
var deepFreeze = require('deep-freeze');
var mediaCapabilities = require('../mediaCapabilities');
var convertStream = require('./convertStream');
var buildProxyUrl = require('./buildProxyUrl');
var subtitleTypes = require('../withHTMLSubtitles/subtitleTypes');
var usesCanvasASS = require('../withHTMLSubtitles/usesCanvasASS');
var fetchVideoParams = require('./fetchVideoParams');
var isPlayerLoaded = require('./isPlayerLoaded');
var supportsTranscoding = require('../supportsTranscoding');
var ERROR = require('../error');

var FONT_EXTENSION_PATTERN = /\.(?:otc|otf|ttc|ttf|woff2?)(?:$|[?#])/i;
var FONT_MIME_TYPES = [
    'application/font-sfnt',
    'application/font-woff',
    'application/vnd.ms-fontobject',
    'application/x-font-opentype',
    'application/x-font-ttf',
    'application/x-truetype-font',
    'font/collection',
    'font/otf',
    'font/sfnt',
    'font/ttf',
    'font/woff',
    'font/woff2'
];

function withStreamingServer(Video) {
    var isHTMLVideo = Video.manifest.name.indexOf('HTMLVideo') === 0;

    function prepareSubtitleTrack(track, streamingServerURL) {
        return Object.assign({}, track, {
            fallbackUrl: track.url,
            url: typeof track.url === 'string' ?
                (subtitleTypes.isASSSubtitleTrack(track) ?
                    buildProxyUrl(streamingServerURL, track.url, {}, {}) :
                    url.resolve(streamingServerURL, '/subtitles.vtt?' + new URLSearchParams([['from', track.url]]).toString())) :
                track.url
        });
    }
    function fetchStreamProbe(stream, options) {
        var queryParams = new URLSearchParams([['mediaURL', stream.url]]);

        return fetch(url.resolve(options.streamingServerURL, '/hlsv2/probe?' + queryParams.toString()), { signal: options.signal })
            .then(function(resp) {
                if (!resp.ok) {
                    throw new Error(resp.status + ' (' + resp.statusText + ')');
                }

                return resp.json();
            });
    }
    function canPlayProbe(probe, options) {
        var isFormatSupported = options.formats.some(function(format) {
            return probe.format.name.indexOf(format) !== -1;
        });

        var areStreamsSupported = probe.streams.every(function(stream) {
            if (stream.track === 'audio') {
                return stream.channels <= options.maxAudioChannels &&
                    options.audioCodecs.indexOf(stream.codec) !== -1;
            } else if (stream.track === 'video') {
                return options.videoCodecs.indexOf(stream.codec) !== -1 &&
                    (stream.codec !== 'hevc' || mediaCapabilities.canPlayHev1);
            }

            return true;
        });
        var hasEmbeddedSubtitles = probe.streams.some(function(stream) {
            return stream.track === 'subtitle';
        });

        // HTML5 video doesn't support multiple audio tracks, so we can't switch languages
        var supportedAudioTracks = probe.streams.filter(function(stream) {
            return stream.track === 'audio' && options.audioCodecs.indexOf(stream.codec) !== -1;
        });

        return isFormatSupported && areStreamsSupported && !hasEmbeddedSubtitles && supportedAudioTracks.length < 2;
    }
    function getPlayability(stream, options) {
        return supportsTranscoding()
            .then(function(supported) {
                if (!supported) {
                    return Promise.resolve(Video.canPlayStream(stream))
                        .then(function(canPlay) {
                            return { canPlay: canPlay, probe: null };
                        });
                }

                return fetchStreamProbe(stream, options)
                    .then(function(probe) {
                        return { canPlay: canPlayProbe(probe, options), probe: probe, probeAttempted: true };
                    })
                    .catch(function(error) {
                        if (options.signal && options.signal.aborted) {
                            throw error;
                        }
                        // This uses content-type header in HTMLVideo which is unreliable.
                        // Probe can also fail due to CORS.
                        return Promise.resolve(Video.canPlayStream(stream))
                            .then(function(canPlay) {
                                return { canPlay: canPlay, probe: null, probeAttempted: true };
                            });
                    });
            });
    }
    function isFontAttachment(stream) {
        var mimeType = typeof stream.mimeType === 'string' ? stream.mimeType.split(';')[0].trim().toLowerCase() : null;

        return stream.track === 'attachment' && (
            FONT_MIME_TYPES.includes(mimeType) ||
            (typeof stream.filename === 'string' && FONT_EXTENSION_PATTERN.test(stream.filename))
        );
    }
    function getEmbeddedASSSources(probe, streamingServerURL, id, queryParams) {
        if (!probe || !Array.isArray(probe.streams)) {
            return [];
        }

        var query = queryParams.toString();
        var fonts = probe.streams
            .filter(isFontAttachment)
            .map(function(stream) {
                return url.resolve(streamingServerURL, '/hlsv2/' + id + '/source/attachment/' + stream.id + '?' + query);
            });

        return probe.streams
            .filter(function(stream) {
                return stream.track === 'subtitle' && ['ass', 'ssa'].includes(String(stream.codec).toLowerCase());
            })
            .map(function(stream) {
                return {
                    id: stream.id,
                    codec: stream.codec,
                    url: url.resolve(streamingServerURL, '/hlsv2/' + id + '/source/subtitle/' + stream.id + '.ass?' + query),
                    fonts: fonts
                };
            });
    }

    function VideoWithStreamingServer(options) {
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

        var self = this;
        var loadArgs = null;
        var pendingPlayback = null;
        var probeController = null;
        var embeddedASSDiscovery = null;
        var loaded = false;
        var actionsQueue = [];
        var videoParams = null;
        var playbackInfo = null;
        var preparedEmbeddedSubtitleSignature = null;
        var preparedVideoFpsMilli = null;
        var events = new EventEmitter();
        var destroyed = false;
        var observedProps = {
            stream: false,
            videoParams: false,
            playbackInfo: false
        };

        function flushActionsQueue() {
            while (actionsQueue.length > 0) {
                var action = actionsQueue.shift();
                self.dispatch.call(self, action);
            }
        }
        function onVideoError(error) {
            events.emit('error', error);
            if (error.critical) {
                command('unload');
            }
        }
        function onVideoPropEvent(eventName, propName, propValue) {
            events.emit(eventName, propName, getProp(propName, propValue));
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
        function getProp(propName, videoPropValue) {
            switch (propName) {
                case 'stream': {
                    return loadArgs !== null ? loadArgs.stream : null;
                }
                case 'videoParams': {
                    return videoParams;
                }
                case 'paused':
                case 'time': {
                    return pendingPlayback ? pendingPlayback[propName] : videoPropValue;
                }
                case 'playbackInfo': {
                    return playbackInfo;
                }
                default: {
                    return videoPropValue;
                }
            }
        }
        function observeProp(propName) {
            switch (propName) {
                case 'stream':
                case 'videoParams':
                case 'playbackInfo': {
                    events.emit('propValue', propName, getProp(propName, null));
                    observedProps[propName] = true;
                    return true;
                }
                case 'paused':
                case 'time': {
                    observedProps[propName] = true;
                    return false;
                }
                default: {
                    return false;
                }
            }
        }
        function command(commandName, commandArgs) {
            switch (commandName) {
                case 'load': {
                    if (commandArgs && commandArgs.stream && typeof commandArgs.streamingServerURL === 'string') {
                        command('unload');
                        video.dispatch({ type: 'command', commandName: 'unload' });
                        loadArgs = commandArgs;
                        if (isHTMLVideo) {
                            pendingPlayback = {
                                paused: commandArgs.autoplay === false,
                                time: commandArgs.time !== null && isFinite(commandArgs.time) ? parseInt(commandArgs.time, 10) : 0
                            };
                            onPropChanged('paused');
                            onPropChanged('time');
                        }
                        probeController = typeof AbortController === 'function' ? new AbortController() : null;
                        var signal = probeController ? probeController.signal : undefined;
                        onPropChanged('stream');
                        convertStream(commandArgs.streamingServerURL, commandArgs.stream, commandArgs.seriesInfo, commandArgs.streamingServerSettings)
                            .then(function(result) {
                                if (commandArgs !== loadArgs) {
                                    return null;
                                }
                                var mediaURL = result.url;
                                var infoHash = result.infoHash;
                                var fileIdx = result.fileIdx;
                                var formats = Array.isArray(commandArgs.formats) ?
                                    commandArgs.formats
                                    :
                                    mediaCapabilities.formats;
                                var videoCodecs = Array.isArray(commandArgs.videoCodecs) ?
                                    commandArgs.videoCodecs
                                    :
                                    mediaCapabilities.videoCodecs;
                                var audioCodecs = Array.isArray(commandArgs.audioCodecs) ?
                                    commandArgs.audioCodecs
                                    :
                                    mediaCapabilities.audioCodecs;
                                var maxAudioChannels = commandArgs.maxAudioChannels !== null && isFinite(commandArgs.maxAudioChannels) ?
                                    commandArgs.maxAudioChannels
                                    :
                                    mediaCapabilities.maxAudioChannels;
                                var canPlayStreamOptions = Object.assign({}, commandArgs, {
                                    formats: formats,
                                    videoCodecs: videoCodecs,
                                    audioCodecs: audioCodecs,
                                    maxAudioChannels: maxAudioChannels,
                                    signal: signal
                                });
                                return (commandArgs.forceTranscoding ? Promise.resolve({ canPlay: false, probe: null }) : getPlayability({ url: mediaURL }, canPlayStreamOptions))
                                    .catch(function(error) {
                                        if (signal && signal.aborted) {
                                            throw error;
                                        }
                                        console.warn('Media probe error', error);
                                        return { canPlay: false, probe: null, probeAttempted: true };
                                    })
                                    .then(function(playability) {
                                        var subtitles = Array.isArray(commandArgs.stream.subtitles) ?
                                            commandArgs.stream.subtitles.map(function(track) {
                                                return prepareSubtitleTrack(track, commandArgs.streamingServerURL);
                                            })
                                            :
                                            [];

                                        if (playability.canPlay) {
                                            return {
                                                mediaURL: mediaURL,
                                                infoHash: infoHash,
                                                fileIdx: fileIdx,
                                                probe: playability.probe,
                                                stream: {
                                                    url: mediaURL,
                                                    subtitles: subtitles
                                                }
                                            };
                                        }

                                        var id = hat();
                                        var queryParams = new URLSearchParams([['mediaURL', mediaURL]]);
                                        if (commandArgs.forceTranscoding) {
                                            queryParams.set('forceTranscoding', '1');
                                        }

                                        videoCodecs.forEach(function(videoCodec) {
                                            queryParams.append('videoCodecs', videoCodec);
                                        });

                                        audioCodecs.forEach(function(audioCodec) {
                                            queryParams.append('audioCodecs', audioCodec);
                                        });

                                        queryParams.set('maxAudioChannels', maxAudioChannels);

                                        var probePromise = playability.probeAttempted ?
                                            Promise.resolve(playability.probe)
                                            :
                                            fetchStreamProbe({ url: mediaURL }, canPlayStreamOptions).catch(function() { return null; });

                                        return probePromise.then(function(probe) {
                                            return {
                                                mediaURL: mediaURL,
                                                infoHash: infoHash,
                                                fileIdx: fileIdx,
                                                probe: probe,
                                                stream: {
                                                    url: url.resolve(commandArgs.streamingServerURL, '/hlsv2/' + id + '/master.m3u8?' + queryParams.toString()),
                                                    subtitles: subtitles,
                                                    _embeddedASSSources: getEmbeddedASSSources(probe, commandArgs.streamingServerURL, id, queryParams),
                                                    behaviorHints: {
                                                        headers: {
                                                            'content-type': 'application/vnd.apple.mpegurl'
                                                        }
                                                    }
                                                }
                                            };
                                        });
                                    });
                            })
                            .then(function(result) {
                                if (commandArgs !== loadArgs) {
                                    return;
                                }

                                var playbackOptions = pendingPlayback ? { autoplay: !pendingPlayback.paused, time: pendingPlayback.time } : {};
                                pendingPlayback = null;
                                playbackInfo = {
                                    converted: result.stream.url !== result.mediaURL,
                                    container: result.probe ? result.probe.format.name : null,
                                    tracks: result.probe ? result.probe.streams.filter(function(stream) { return ['video', 'audio'].includes(stream.track); }) : []
                                };
                                onPropChanged('playbackInfo');
                                video.dispatch({
                                    type: 'command',
                                    commandName: 'load',
                                    commandArgs: Object.assign({}, commandArgs, playbackOptions, {
                                        stream: result.stream
                                    })
                                });
                                loaded = true;
                                flushActionsQueue();

                                if (['Tizen', 'webOS'].includes(commandArgs.platform) && result.stream.url === result.mediaURL) {
                                    var sourceQuery = new URLSearchParams([['mediaURL', result.mediaURL]]).toString();
                                    var sourceBase = url.resolve(commandArgs.streamingServerURL, '/embedded-ass');
                                    embeddedASSDiscovery = typeof AbortController === 'function' ? new AbortController() : null;
                                    var fetchOptions = embeddedASSDiscovery ? { signal: embeddedASSDiscovery.signal } : {};
                                    var getFontURL = function(font) {
                                        return sourceBase + '/font/' + font.id + '?' + sourceQuery;
                                    };
                                    fetch(sourceBase + '?' + sourceQuery + (usesCanvasASS() ? '&deferFonts=1' : ''), fetchOptions)
                                        .then(function(response) {
                                            if (!response.ok) throw new Error('Embedded ASS discovery unavailable');
                                            return response.json();
                                        })
                                        .then(function(metadata) {
                                            if (commandArgs !== loadArgs || !Array.isArray(metadata.tracks)) return;
                                            var fonts = (metadata.fonts || []).map(getFontURL);
                                            video.dispatch({ type: 'command', commandName: 'addEmbeddedASSSources', commandArgs: {
                                                sources: metadata.tracks.map(function(track) {
                                                    return { trackId: 'EMBEDDED_ASS_' + track.number, codec: track.codec,
                                                        lang: track.lang, label: track.label, fonts: fonts, windowed: true,
                                                        url: sourceBase + '/' + track.number + '.ass?' + sourceQuery };
                                                })
                                            } });
                                            if (metadata.fonts !== null || metadata.tracks.length === 0) return;
                                            return fetch(sourceBase + '/fonts?' + sourceQuery, fetchOptions)
                                                .then(function(response) {
                                                    if (!response.ok) throw new Error('Embedded ASS fonts unavailable');
                                                    return response.json();
                                                })
                                                .then(function(deferredFonts) {
                                                    if (commandArgs !== loadArgs || !Array.isArray(deferredFonts)) return;
                                                    video.dispatch({ type: 'command', commandName: 'addEmbeddedASSFonts', commandArgs: {
                                                        fonts: deferredFonts.map(getFontURL)
                                                    } });
                                                });
                                        }).catch(function() {});
                                }

                                fetchVideoParams.fetchEmbeddedSubtitleSignature(
                                    commandArgs.streamingServerURL,
                                    result.mediaURL,
                                    result.probe
                                ).then(function(response) {
                                    if (commandArgs !== loadArgs || response === null) {
                                        return;
                                    }
                                    if (typeof response.signature === 'string') {
                                        preparedEmbeddedSubtitleSignature = response.signature;
                                    }
                                    if (response.videoFpsMilli !== null) {
                                        preparedVideoFpsMilli = response.videoFpsMilli;
                                    }
                                    if (videoParams !== null) {
                                        var nextVideoParams = videoParams;
                                        if (preparedEmbeddedSubtitleSignature !== null && nextVideoParams.embeddedSubtitleSignature !== preparedEmbeddedSubtitleSignature) {
                                            nextVideoParams = Object.assign({}, nextVideoParams, {
                                                embeddedSubtitleSignature: preparedEmbeddedSubtitleSignature
                                            });
                                        }
                                        if (preparedVideoFpsMilli !== null && nextVideoParams.fpsMilli === null) {
                                            nextVideoParams = Object.assign({}, nextVideoParams, {
                                                fpsMilli: preparedVideoFpsMilli
                                            });
                                        }
                                        if (nextVideoParams !== videoParams) {
                                            videoParams = nextVideoParams;
                                            onPropChanged('videoParams');
                                        }
                                    }
                                }).catch(function() {});

                                isPlayerLoaded(video, Video.manifest.props)
                                    .then(function() {
                                        return fetchVideoParams(commandArgs.streamingServerURL, result.mediaURL, result.infoHash, result.fileIdx, commandArgs.stream.behaviorHints, result.probe);
                                    })
                                    .then(function(result) {
                                        if (commandArgs !== loadArgs) {
                                            return;
                                        }

                                        videoParams = Object.assign({}, result, {
                                            embeddedSubtitleSignature: preparedEmbeddedSubtitleSignature,
                                            fpsMilli: result.fpsMilli !== null ? result.fpsMilli : preparedVideoFpsMilli
                                        });
                                        onPropChanged('videoParams');
                                    })
                                    .catch(function(error) {
                                        if (commandArgs !== loadArgs) {
                                            return;
                                        }

                                        // eslint-disable-next-line no-console
                                        console.error(error);
                                        videoParams = { hash: null, size: null, filename: null, fpsMilli: null, durationMs: null, embeddedSubtitleSignature: null };
                                        onPropChanged('videoParams');
                                    });
                            })
                            .catch(function(error) {
                                if (commandArgs !== loadArgs) {
                                    return;
                                }

                                onError(Object.assign({}, ERROR.WITH_STREAMING_SERVER.CONVERT_FAILED, {
                                    error: error,
                                    critical: true,
                                    stream: commandArgs.stream,
                                    streamingServerURL: commandArgs.streamingServerURL
                                }));
                            });
                    } else {
                        onError(Object.assign({}, ERROR.UNSUPPORTED_STREAM, {
                            critical: true,
                            stream: commandArgs ? commandArgs.stream : null,
                            streamingServerURL: commandArgs && typeof commandArgs.streamingServerURL === 'string' ? commandArgs.streamingServerURL : null
                        }));
                    }

                    return true;
                }
                case 'addExtraSubtitlesTracks': {
                    if (loadArgs && commandArgs && Array.isArray(commandArgs.tracks)) {
                        if (loaded) {
                            video.dispatch({
                                type: 'command',
                                commandName: 'addExtraSubtitlesTracks',
                                commandArgs: Object.assign({}, commandArgs, {
                                    tracks: commandArgs.tracks.map(function(track) {
                                        return prepareSubtitleTrack(track, loadArgs.streamingServerURL);
                                    })
                                })
                            });
                        } else {
                            actionsQueue.push({
                                type: 'command',
                                commandName: 'addExtraSubtitlesTracks',
                                commandArgs: commandArgs
                            });
                        }
                    }

                    return true;
                }
                case 'unload': {
                    if (probeController) probeController.abort();
                    probeController = null;
                    if (embeddedASSDiscovery) embeddedASSDiscovery.abort();
                    embeddedASSDiscovery = null;
                    loadArgs = null;
                    pendingPlayback = null;
                    loaded = false;
                    actionsQueue = [];
                    videoParams = null;
                    playbackInfo = null;
                    preparedEmbeddedSubtitleSignature = null;
                    preparedVideoFpsMilli = null;
                    onPropChanged('stream');
                    onPropChanged('videoParams');
                    onPropChanged('playbackInfo');
                    return false;
                }
                case 'destroy': {
                    command('unload');
                    destroyed = true;
                    video.dispatch({ type: 'command', commandName: 'destroy' });
                    events.removeAllListeners();
                    return true;
                }
                default: {
                    if (!loaded) {
                        actionsQueue.push({
                            type: 'command',
                            commandName: commandName,
                            commandArgs: commandArgs
                        });

                        return true;
                    }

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
                    case 'command': {
                        if (command(action.commandName, action.commandArgs)) {
                            return;
                        }

                        break;
                    }
                    case 'setProp': {
                        if (pendingPlayback && action.propName === 'paused' && typeof action.propValue === 'boolean') {
                            pendingPlayback.paused = action.propValue;
                            onPropChanged('paused');
                            return;
                        }
                        if (pendingPlayback && action.propName === 'time' && Number.isFinite(action.propValue) && action.propValue >= 0) {
                            pendingPlayback.time = action.propValue;
                            onPropChanged('time');
                            return;
                        }

                        break;
                    }
                }
            }

            video.dispatch(action);
        };
    }

    VideoWithStreamingServer.canPlayStream = function(stream, options) {
        return getPlayability(stream, options)
            .then(function(result) { return result.canPlay; });
    };

    VideoWithStreamingServer.manifest = {
        name: Video.manifest.name + 'WithStreamingServer',
        external: Video.manifest.external,
        props: Video.manifest.props.concat(['stream', 'videoParams', 'playbackInfo'])
            .filter(function(value, index, array) { return array.indexOf(value) === index; }),
        commands: Video.manifest.commands.concat(['load', 'unload', 'destroy', 'addExtraSubtitlesTracks'])
            .filter(function(value, index, array) { return array.indexOf(value) === index; }),
        events: Video.manifest.events.concat(['propValue', 'propChanged', 'error'])
            .filter(function(value, index, array) { return array.indexOf(value) === index; })
    };

    return VideoWithStreamingServer;
}

module.exports = withStreamingServer;
