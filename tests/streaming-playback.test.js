var assert = require('node:assert/strict');
var EventEmitter = require('node:events');
var test = require('node:test');

var mediaURL = 'https://media.example/file.mkv';
var serverURL = 'https://stream.example/';
var probe = {
    format: { name: 'matroska,webm' },
    streams: [
        { track: 'video', codec: 'h264' },
        { track: 'audio', codec: 'aac', channels: 2 }
    ]
};

function makePlayer(t) {
    var originalFetch = globalThis.fetch;
    globalThis.window = { navigator: { userAgent: '' } };
    globalThis.document = { createElement: function() { return {}; } };
    t.after(function() {
        delete globalThis.window;
        delete globalThis.document;
        globalThis.fetch = originalFetch;
    });

    var actions = [];
    function Video() {
        var events = new EventEmitter();
        this.on = events.on.bind(events);
        this.dispatch = function(action) { actions.push(action); };
    }
    Video.manifest = { name: 'HTMLVideo', props: ['loaded'], events: [], commands: [] };
    Video.canPlayStream = function() { return Promise.resolve(false); };
    var Wrapped = require('../src/withStreamingServer')(Video);
    var player = new Wrapped();
    t.after(function() { player.dispatch({ type: 'command', commandName: 'destroy' }); });
    return { player: player, actions: actions };
}

function load(player, stream) {
    player.dispatch({
        type: 'command',
        commandName: 'load',
        commandArgs: {
            stream: stream,
            streamingServerURL: serverURL,
            formats: ['matroska,webm'],
            videoCodecs: ['h264'],
            audioCodecs: ['aac'],
            maxAudioChannels: 2
        }
    });
}

function nextTurn() {
    return new Promise(function(resolve) { setImmediate(resolve); });
}

test('a compatibility load forwards pause and seek requested while the probe is pending', async function(t) {
    var fixture = makePlayer(t);
    var controls = [];
    fixture.player.on('propChanged', function(name, value) {
        if (name === 'paused' || name === 'time') controls.push([name, value]);
    });
    fixture.player.dispatch({ type: 'observeProp', propName: 'paused' });
    fixture.player.dispatch({ type: 'observeProp', propName: 'time' });
    var finishProbe;
    globalThis.fetch = function() {
        return new Promise(function(resolve) { finishProbe = resolve; });
    };

    load(fixture.player, { url: mediaURL, behaviorHints: { notWebReady: true } });
    await nextTurn();
    fixture.player.dispatch({ type: 'setProp', propName: 'paused', propValue: true });
    fixture.player.dispatch({ type: 'setProp', propName: 'time', propValue: 45000 });
    assert.equal(fixture.actions.some(function(action) { return action.type === 'setProp'; }), false);
    assert.deepEqual(controls.slice(-2), [['paused', true], ['time', 45000]]);
    finishProbe(new Response(JSON.stringify(probe)));
    await nextTurn();

    var loadIndex = fixture.actions.findIndex(function(action) { return action.commandName === 'load'; });
    var commandArgs = fixture.actions[loadIndex].commandArgs;
    var result = commandArgs.stream;
    assert.match(result.url, /^https:\/\/stream\.example\/hlsv2\/.+\/master\.m3u8\?/);
    assert.equal(result.behaviorHints.proxyHeaders.response['content-type'], 'application/vnd.apple.mpegurl');
    assert.equal(commandArgs.autoplay, false);
    assert.equal(commandArgs.time, 45000);
});

test('a failed probe is used once and a superseded probe is cancelled', async function(t) {
    var fixture = makePlayer(t);
    var requests = [];
    globalThis.fetch = function(target, options) {
        if (!target.includes('/hlsv2/probe')) {
            return Promise.resolve(new Response(null, { status: 404 }));
        }
        requests.push({ target: target, signal: options.signal });
        if (requests.length === 1) {
            return new Promise(function(resolve, reject) {
                options.signal.addEventListener('abort', function() { reject(options.signal.reason); });
            });
        }
        return Promise.resolve(new Response(null, { status: 503 }));
    };

    load(fixture.player, { url: mediaURL });
    await nextTurn();
    load(fixture.player, { url: 'https://media.example/other.mkv' });
    await nextTurn();

    assert.equal(requests.length, 2);
    assert.equal(requests[0].signal.aborted, true);
    assert.equal(requests[1].signal.aborted, false);
    var loads = fixture.actions.filter(function(action) { return action.commandName === 'load'; });
    assert.equal(loads.length, 1);
    assert.equal(new URL(loads[0].commandArgs.stream.url).searchParams.get('mediaURL'), 'https://media.example/other.mkv');
});

test('same-name HLS renditions get unique names within their group', function() {
    var makeRenditionNamesUnique = require('../src/HTMLVideo/makeRenditionNamesUnique');
    var tracks = [
        { groupId: 'subtitles', name: 'Spanish', attrs: { NAME: 'Spanish' }, url: 'subtitle0.m3u8' },
        { groupId: 'subtitles', name: 'spanish', attrs: { NAME: 'spanish' }, url: 'subtitle1.m3u8' },
        { groupId: 'subtitles', name: 'Spanish (2)', attrs: { NAME: 'Spanish (2)' }, url: 'subtitle2.m3u8' },
        { groupId: 'alternate', name: 'Spanish', attrs: { NAME: 'Spanish' }, url: 'subtitle3.m3u8' }
    ];
    makeRenditionNamesUnique(tracks);
    assert.deepEqual(tracks.map(function(track) { return track.name; }), ['Spanish', 'spanish (3)', 'Spanish (2)', 'Spanish']);
    assert.equal(tracks[1].attrs.NAME, 'spanish (3)');
    assert.equal(tracks[1].url, 'subtitle1.m3u8');
});
