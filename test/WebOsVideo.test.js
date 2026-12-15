const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const WebOsVideo = require('../src/WebOsVideo');

const HLS_TYPE = 'application/vnd.apple.mpegurl';
const LIVE_URL = 'https://live.example/channel/7?token=a%2Fb&x=1';

class FakeElement {
    constructor(tagName) {
        this.tagName = tagName;
        this.style = {};
        this.children = [];
        this.sheet = { insertRule() {} };
        this.textTracks = [];
    }
    appendChild(child) {
        this.children.push(child);

        return child;
    }
    removeChild(child) {
        this.children.splice(this.children.indexOf(child), 1);

        return child;
    }
    removeAttribute(name) {
        delete this[name];
    }
    load() {}
    play() {}
}

before(() => {
    globalThis.HTMLElement = FakeElement;
    globalThis.document = { createElement: (tagName) => new FakeElement(tagName) };
});

after(() => {
    delete globalThis.HTMLElement;
    delete globalThis.document;
});

const settle = () => new Promise(setImmediate);

const headResponse = (contentType) => new Response(null, { headers: { 'Content-Type': contentType } });

function createPlayer(t) {
    const container = new FakeElement('div');
    const player = new WebOsVideo({ containerElement: container });

    if (t) {
        t.after(() => player.dispatch({ type: 'command', commandName: 'destroy' }));
    }

    return {
        player,
        video: container.children.find((element) => element.tagName === 'video'),
        load: (url) => player.dispatch({ type: 'command', commandName: 'load', commandArgs: { stream: { url }, autoplay: true } })
    };
}

function sources(video) {
    return video.children.map(({ type, src }) => ({ type, src }));
}

test('extensionless HLS gets a typed source, other URLs keep src without HEAD', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => headResponse('application/vnd.apple.mpegurl; charset=utf-8'));
    const { video, load } = createPlayer(t);

    load(LIVE_URL);
    await settle();
    assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [url, init.method]), [[LIVE_URL, 'HEAD']]);
    assert.equal(video.src, undefined);
    assert.deepEqual(sources(video), [{ type: HLS_TYPE, src: LIVE_URL }]);

    for (const url of ['https://cdn.example/movie.mp4', 'https://live.example/channel/7.m3u8']) {
        load(url);
        await settle();
        assert.equal(video.src, url);
        assert.deepEqual(sources(video), []);
    }

    assert.equal(fetch.mock.callCount(), 1);
});

test('HEAD failure or non-HLS content type keeps direct playback', async (t) => {
    let reply;
    t.mock.method(globalThis, 'fetch', () => reply());
    const { video, load } = createPlayer(t);

    for (reply of [
        () => Promise.reject(new TypeError('fetch failed')),
        async () => new Response(null, { status: 405 }),
        async () => new Response(null, { status: 404 }),
        async () => headResponse('video/mp4')
    ]) {
        load(LIVE_URL);
        await settle();
        assert.equal(video.src, LIVE_URL);
        assert.deepEqual(sources(video), []);
    }
});

test('stale HEAD reply does not replace the active stream', async (t) => {
    const replies = [];
    t.mock.method(globalThis, 'fetch', () => new Promise((resolve) => replies.push(resolve)));
    const { video, load } = createPlayer(t);
    const nextUrl = 'https://live.example/channel/8';

    load(LIVE_URL);
    load(nextUrl);
    replies[0](headResponse(HLS_TYPE));
    await settle();
    assert.equal(video.src, undefined);
    assert.deepEqual(sources(video), []);

    replies[1](headResponse(HLS_TYPE));
    await settle();
    assert.deepEqual(sources(video), [{ type: HLS_TYPE, src: nextUrl }]);
});

test('a stream change listener can replace a load without starting a duplicate request', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => headResponse(HLS_TYPE));
    const { player, video, load } = createPlayer(t);
    const nextUrl = 'https://live.example/channel/8';
    player.dispatch({ type: 'observeProp', propName: 'stream' });
    player.on('propChanged', (name, value) => {
        if (name === 'stream' && value?.url === LIVE_URL) {
            load(nextUrl);
        }
    });

    load(LIVE_URL);
    await settle();
    assert.deepEqual(fetch.mock.calls.map((call) => call.arguments[0]), [nextUrl]);
    assert.deepEqual(sources(video), [{ type: HLS_TYPE, src: nextUrl }]);
});

test('a listener cannot restart playback during destroy', async (t) => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => headResponse(HLS_TYPE));
    const { player, video, load } = createPlayer();
    load('https://cdn.example/movie.mp4');
    player.dispatch({ type: 'observeProp', propName: 'stream' });
    player.on('propChanged', (name, value) => {
        if (name === 'stream' && value === null) {
            load(LIVE_URL);
        }
    });

    player.dispatch({ type: 'command', commandName: 'destroy' });
    await settle();
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(video.src, undefined);
    assert.deepEqual(sources(video), []);
});
