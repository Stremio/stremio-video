// Per-type matching follows Stremio/stremio-video#203. The guarded 32-entry
// fallback is separately verified on Tizen 6.5; native selection IDs never change.
var BITMAP_CODECS = ['hdmv/pgs', 'hdmv_pgs_subtitle', 'pgs', 'dvd_subtitle', 'dvb_subtitle', 'vobsub', 'xsub'];
var TEXT_CODECS = ['text/plain', 'text/utf8', 'utf8', 'srt', 'subrip', 'text/ass', 'text/ssa', 'text/x-ass', 'text/x-ssa', 'ass', 'ssa'];
var MATROSKA_TEXT_CODECS = ['text/utf8', 'text/ass', 'text/ssa'];
var AUDIO_CODECS = {
    aac: 'aac', aacl: 'aac', ac3: 'ac3', 'a-ac3': 'ac3', 'ac-3': 'ac3', 'audio/x-ac3': 'ac3',
    eac3: 'eac3', 'ec-3': 'eac3', 'audio/x-eac3': 'eac3',
    dts: 'dts', truehd: 'truehd', mp3: 'mp3', mp2: 'mp2', opus: 'opus', vorbis: 'vorbis', flac: 'flac'
};

function codec(value) {
    return typeof value === 'string' ? value.trim().toLowerCase().replace(/^[avs]_/, '') : '';
}

function nativeCodec(track) {
    if (!track.extra_info) return '';
    try {
        var extra = JSON.parse(track.extra_info);
        return codec(extra && extra.fourCC);
    } catch (_error) {
        console.warn('TizenVideo: invalid native track metadata');
        return '';
    }
}

function audioCodec(value) {
    var key = codec(value);
    return Object.prototype.hasOwnProperty.call(AUDIO_CODECS, key) ? AUDIO_CODECS[key] : null;
}

function bitmap(track) {
    return BITMAP_CODECS.includes(codec(track.codec));
}

function matches(native, source) {
    if (native.length !== source.length) return false;
    return native.every(function(track, index) {
        var sourceCodec = codec(source[index].codec);
        if (TEXT_CODECS.includes(track.codec)) return TEXT_CODECS.includes(sourceCodec);
        if (BITMAP_CODECS.includes(track.codec)) return BITMAP_CODECS.includes(sourceCodec);
        return true;
    });
}

function mapInOrder(native, source) {
    var result = Object.create(null);
    native.forEach(function(track, index) {
        result[track.index] = source[index];
    });
    return result;
}

function mapTextTracks(nativeTracks, tracksData, tizenVersion) {
    var native = nativeTracks.filter(function(track) { return track.type === 'TEXT'; })
        .map(function(track) { return { index: track.index, codec: nativeCodec(track) }; })
        .sort(function(a, b) { return a.index - b.index; });
    var source = tracksData.subs;
    if (!native.length || !source.length) return Object.create(null);

    if (matches(native, source)) return mapInOrder(native, source);
    var text = source.filter(function(track) { return !bitmap(track); });
    if (matches(native, text)) return mapInOrder(native, text);

    var all = tracksData.all;
    if (tizenVersion !== 6.5 || !Array.isArray(all) || all.length <= 32 ||
        !native.every(function(track) { return TEXT_CODECS.includes(track.codec); })) {
        return Object.create(null);
    }
    var prefix = all.slice(0, 32);
    if (prefix.some(function(track) {
        return !track || !['video', 'audio', 'text'].includes(track.type);
    })) return Object.create(null);

    var videoCount = prefix.filter(function(track) { return track.type === 'video'; }).length;
    if (videoCount !== nativeTracks.filter(function(track) { return track.type === 'VIDEO'; }).length) {
        return Object.create(null);
    }
    var audio = nativeTracks.filter(function(track) { return track.type === 'AUDIO'; })
        .sort(function(a, b) { return a.index - b.index; })
        .map(function(track) { return audioCodec(nativeCodec(track)); });
    if (audio.some(function(value) { return value === null; })) return Object.create(null);
    var sourceAudio = prefix.filter(function(track) {
        return track.type === 'audio' && audio.includes(audioCodec(track.codec));
    });
    if (sourceAudio.length !== audio.length || sourceAudio.some(function(track, index) {
        return audioCodec(track.codec) !== audio[index];
    })) return Object.create(null);

    text = prefix.filter(function(track) { return track.type === 'text' && !bitmap(track); });
    if (!text.every(function(track) { return MATROSKA_TEXT_CODECS.includes(codec(track.codec)); }) ||
        !matches(native, text)) return Object.create(null);
    return mapInOrder(native, text);
}

module.exports = mapTextTracks;
