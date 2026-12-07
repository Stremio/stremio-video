module.exports = function(url, cb, streamingServerURL) {
    var serverURL = streamingServerURL === undefined || streamingServerURL === null ?
        'http://127.0.0.1:11470' : streamingServerURL;
    if (typeof serverURL !== 'string' || !serverURL.trim()) {
        console.error('Cannot retrieve track metadata: invalid streaming server URL');
        cb(false);
        return;
    }
    fetch(serverURL.trim().replace(/\/$/, '') + '/tracks/' + encodeURIComponent(url)).then(function(resp) {
        return resp.json();
    }).then(function(tracks) {
        var audioTracks = tracks.filter(function(el) { return (el || {}).type === 'audio'; });
        var subsTracks = tracks.filter(function(el) { return (el || {}).type === 'text'; });
        cb({ audio: audioTracks, subs: subsTracks, all: tracks });
    }).catch(function(err) {
        // eslint-disable-next-line no-console
        console.error(err);
        cb(false);
    });
};
