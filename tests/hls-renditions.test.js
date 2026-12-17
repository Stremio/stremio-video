const assert = require('node:assert/strict');
const test = require('node:test');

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
