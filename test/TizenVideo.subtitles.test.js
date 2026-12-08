const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');
const captured = require('./fixtures/tizen-tracks.json');

const adapterPath = path.join(__dirname, '../src/TizenVideo/TizenVideo.js');
const adapterRequire = createRequire(adapterPath);

class Element {
    constructor() {
        this.style = {};
        this.children = [];
    }
    appendChild(child) { this.children.push(child); }
    hasChildNodes() { return this.children.length > 0; }
    removeChild(child) { this.children.splice(this.children.indexOf(child), 1); }
}

async function playerFor(source, native, version = '6.5', options = {}) {
    const selected = [];
    const requests = [];
    let state = 'NONE';
    let pendingPrepare;
    let invalidNativeReads = 0;
    const avplay = {
        setListener() {},
        open() { state = 'IDLE'; },
        stop() { state = 'IDLE'; },
        setDisplayRect() {},
        setDisplayMethod() {},
        seekTo() {},
        prepareAsync(success) {
            if (options.deferPrepare) pendingPrepare = success;
            else { state = 'READY'; success(); }
        },
        play() { state = 'PLAYING'; },
        getState() { return state; },
        getTotalTrackInfo() {
            if (!['READY', 'PLAYING', 'PAUSED'].includes(state)) {
                invalidNativeReads++;
                return [];
            }
            return native.map((track) => ({
                type: track.type, index: track.index, extra_info: JSON.stringify(track.extra)
            }));
        },
        getCurrentStreamInfo() { return selected; },
        setSelectTrack(type, index) { selected.splice(0, selected.length, { type, index }); }
    };
    const tracksModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/tracksData.js'), 'utf8'), {
        module: tracksModule,
        fetch: async (url) => {
            const index = requests.push(url) - 1;
            return { json: async () => options.metadata ? options.metadata(index) : source };
        },
        console
    });
    const adapterModule = { exports: {} };
    vm.runInNewContext(fs.readFileSync(adapterPath, 'utf8'), {
        module: adapterModule,
        require: (name) => name === '../tracksData' ? tracksModule.exports : adapterRequire(name),
        HTMLElement: Element,
        document: { createElement: () => new Element() },
        window: { webapis: { avplay }, innerWidth: 1920, innerHeight: 1080 },
        navigator: { userAgent: `Samsung Tizen ${version}` },
        console,
        setTimeout,
        clearTimeout
    });
    const player = new adapterModule.exports({ containerElement: new Element() });
    async function load(url = 'https://example.invalid/fixture.mkv') {
        player.dispatch({
            type: 'command', commandName: 'load',
            commandArgs: { stream: { url }, streamingServerURL: options.serverURL }
        });
        await new Promise(setImmediate);
    }
    if (options.observeBeforeLoad) player.dispatch({ type: 'observeProp', propName: 'subtitlesTracks' });
    await load();
    return {
        load,
        async finishPrepare() {
            state = 'READY';
            pendingPrepare();
            await new Promise(setImmediate);
        },
        invalidNativeReads: () => invalidNativeReads,
        requests,
        read(propName) {
            let result;
            player.on('propValue', (name, value) => {
                if (name === propName) result = JSON.parse(JSON.stringify(value));
            });
            player.dispatch({ type: 'observeProp', propName });
            return result;
        },
        select(id) { player.dispatch({ type: 'setProp', propName: 'selectedSubtitlesTrackId', propValue: id }); },
        selected
    };
}

const video = { type: 'VIDEO', index: 0, extra: { fourCC: 'video/x-h264' } };
const text = (index, extra = {}) => ({ type: 'TEXT', index, extra: { fourCC: 'text/plain', ...extra } });

test('restores all captured subtitle languages including four previously Unknown tracks and both Portuguese variants', async () => {
    const player = await playerFor(captured.source, captured.native);
    const tracks = player.read('subtitlesTracks');
    assert.deepEqual(tracks.map((track) => track.lang), [
        'en-US', 'en-US', 'spa', 'spa', 'fre', 'ita', 'ita',
        'rus', 'rus', 'por', 'por', 'alb', 'ara', 'bul'
    ]);
    assert.deepEqual(tracks.slice(0, 4).map((track) => [
        track.id, track._trackNumber, track.label
    ]), [
        ['EMBEDDED_9', 14, 'BTM'],
        ['EMBEDDED_10', 15, 'BTM SDH'],
        ['EMBEDDED_11', 17, 'BTM LA'],
        ['EMBEDDED_12', 19, 'BTM ES']
    ]);
    const brazil = tracks.find((track) => track.label === 'BTM BR');
    const portugal = tracks.find((track) => track.label === 'BTM PT');
    assert.equal(brazil?.lang, 'por');
    assert.equal(brazil.id, 'EMBEDDED_18');
    assert.equal(brazil._trackNumber, 28);
    assert.equal(portugal?.lang, 'por');
    assert.equal(portugal.id, 'EMBEDDED_19');
    assert.equal(portugal._trackNumber, 29);
    assert.equal(tracks.length, 14);
    player.select(brazil.id);
    assert.deepEqual(player.selected, [{ type: 'TEXT', index: 18 }]);
    assert.equal(player.read('selectedSubtitlesTrackId'), brazil.id);
});

test('matches complete subtitle lists in container order rather than sorting source track numbers', async () => {
    const source = [
        { id: 9, type: 'video', codec: 'AVC' },
        { id: 100, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-PT', label: 'Portugal' },
        { id: 42, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-BR', label: 'Brazil' }
    ];
    const player = await playerFor(source, [text(4), video, text(2)], '9.0');
    const tracks = player.read('subtitlesTracks');
    assert.equal(tracks.find((track) => track.label === 'Portugal')?.id, 'EMBEDDED_2');
    assert.equal(tracks.find((track) => track.label === 'Brazil')?._trackNumber, 42);
});

test('excludes omitted bitmap metadata without adding a subtitle the native player cannot select', async () => {
    const source = [
        { id: 1, type: 'video', codec: 'AVC' },
        { id: 2, type: 'text', codec: 'HDMV/PGS', lang: 'en', label: 'Image subtitles' },
        { id: 3, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-BR', label: 'Brazil' }
    ];
    const player = await playerFor(source, [video, text(1)], '9.0');
    const tracks = player.read('subtitlesTracks');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].label, 'Brazil');
    assert.equal(tracks[0]._trackNumber, 3);
});

test('retains the native language when supported subtitle omissions make the mapping ambiguous', async () => {
    const source = [
        { id: 1, type: 'video', codec: 'AVC' },
        { id: 2, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-BR', label: 'Brazil' },
        { id: 3, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-PT', label: 'Portugal' }
    ];
    const player = await playerFor(source, [video, text(1, { track_lang: 'fra' })]);
    const tracks = player.read('subtitlesTracks');
    assert.equal(tracks[0].lang, 'fra');
    assert.equal(tracks[0].label, null);
    assert.equal(tracks[0]._trackNumber, null);
});

test('does not apply the measured Tizen 6.5 descriptor limit to an unverified Tizen version', async () => {
    const player = await playerFor(captured.source, captured.native, '9.0');
    assert.equal(player.read('subtitlesTracks').every((track) => track._trackNumber === null), true);
});

test('rejects a truncated-list match when the audio descriptor counts do not reconcile', async () => {
    const native = captured.native.filter((track) => track.type !== 'AUDIO' || track.index !== 8);
    const player = await playerFor(captured.source, native);
    assert.equal(player.read('subtitlesTracks').every((track) => track._trackNumber === null), true);
});

test('rejects the truncated-list fallback for an unknown native subtitle codec', async () => {
    const native = JSON.parse(JSON.stringify(captured.native));
    native.find((track) => track.type === 'TEXT').extra.fourCC = 'unknown-codec';
    const player = await playerFor(captured.source, native);
    assert.equal(player.read('subtitlesTracks').every((track) => track._trackNumber === null), true);
});

test('does not read native tracks before asynchronous preparation when metadata arrives first', async () => {
    const source = [{ id: 2, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-BR', label: 'Brazil' }];
    const player = await playerFor(source, [video, text(1)], '6.5', {
        deferPrepare: true,
        observeBeforeLoad: true
    });
    assert.equal(player.invalidNativeReads(), 0);
    await player.finishPrepare();
    assert.equal(player.read('subtitlesTracks')[0].label, 'Brazil');
});

test('refreshes source metadata and ignores a late response from the previous movie', async () => {
    let finishOld;
    const old = new Promise((resolve) => { finishOld = resolve; });
    const oldSource = [{ id: 2, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-BR', label: 'Old source' }];
    const currentSource = [{ id: 2, type: 'text', codec: 'TEXT/UTF8', lang: 'pt-PT', label: 'Current source' }];
    const player = await playerFor(oldSource, [video, text(1)], '6.5', {
        metadata: (index) => index === 0 ? old : currentSource
    });
    await player.load('https://example.invalid/current.mkv');
    finishOld(oldSource);
    await new Promise(setImmediate);
    assert.equal(player.read('subtitlesTracks')[0].label, 'Current source');
    assert.equal(player.read('subtitlesTracks')[0].lang, 'pt-PT');
});

test('retrieves metadata from the configured streaming server instead of a hardcoded loopback address', async () => {
    const source = [{ id: 2, type: 'text', codec: 'TEXT/UTF8', lang: 'por', label: 'Brazil' }];
    const player = await playerFor(source, [video, text(1)], '6.5', {
        serverURL: 'http://192.0.2.10:11470/'
    });
    assert.equal(player.requests[0],
        'http://192.0.2.10:11470/tracks/' + encodeURIComponent('https://example.invalid/fixture.mkv'));
    assert.equal(player.read('subtitlesTracks')[0].label, 'Brazil');
});
